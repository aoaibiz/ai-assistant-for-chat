// 置き場の読み書き。原子的な書き込みとやり直し・追記・錠・権限・相対 path(spec/state-files.md §3)。
import * as nodeFs from 'node:fs/promises';
import { existsSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { randomHex } from './hmac.mjs';
import { ReasonError } from './reasons.mjs';

export const STORE_LIMITS = Object.freeze({
  renameRetries: 8,
  renameDelayMs: 25,
  readRetries: 5,
  readDelayMs: 20,
  lockStaleMs: 30000,
  lockHeartbeatMs: 10000,
  lockTimeoutMs: 10000,
  lockPollMs: 25,
});

const SEGMENT = /^[A-Za-z0-9._-]{1,128}$/;
const LOCK_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,150}$/;
const RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const IS_WINDOWS = process.platform === 'win32';

function storeError(err, rel) {
  const code = err && typeof err.code === 'string' ? err.code : 'EIO';
  return new ReasonError('store_error', `${code} ${rel}`);
}

export function createStore(home, options = {}) {
  if (typeof home !== 'string' || home.length === 0 || !isAbsolute(home)) {
    throw new TypeError('置き場は絶対 path で渡します');
  }
  const fs = { ...nodeFs, ...(options.fs ?? {}) };
  const limits = { ...STORE_LIMITS, ...(options.limits ?? {}) };
  const allowCreateHome = options.allowCreateHome === true;
  const windows = options.platform ? options.platform === 'win32' : IS_WINDOWS;

  function checkRel(rel) {
    if (typeof rel !== 'string') throw new ReasonError('store_error', 'path_not_string');
    if (rel === '') return [];
    if (rel.includes('\\') || rel.startsWith('/') || /^[A-Za-z]:/.test(rel) || isAbsolute(rel)) {
      throw new ReasonError('store_error', 'path_outside_home');
    }
    const parts = rel.split('/');
    for (const part of parts) {
      if (part === '' || part === '.' || part === '..' || !SEGMENT.test(part)) {
        throw new ReasonError('store_error', 'path_outside_home');
      }
    }
    return parts;
  }

  function resolve(rel) {
    const parts = checkRel(rel);
    return parts.length === 0 ? home : join(home, ...parts);
  }

  function rel(abs) {
    const r = relative(home, abs);
    if (r.startsWith('..') || isAbsolute(r)) return '(置き場の外)';
    return r.split(sep).join('/');
  }

  function assertHome() {
    if (allowCreateHome) return;
    let ok = false;
    try {
      ok = statSync(home).isDirectory();
    } catch {
      ok = false;
    }
    if (!ok) throw new ReasonError('home_missing');
  }

  async function ensureDirAbs(absDir, secret) {
    try {
      await fs.mkdir(absDir, { recursive: true, mode: secret ? 0o700 : 0o777 });
      if (secret && !windows) await fs.chmod(absDir, 0o700);
    } catch (err) {
      throw storeError(err, rel(absDir));
    }
  }

  async function ensureDir(relDir, { secret = false } = {}) {
    assertHome();
    await ensureDirAbs(resolve(relDir), secret);
  }

  // 大文字小文字だけ違う名前を断る。Windows と macOS の置き場は名前の大文字小文字を区別しないので、
  // OS の「在る」の答えには頼らず、dir の一覧の名前を自分で比べる。同じ綴りの名前が在れば書き直し。
  async function guardCaseTwin(abs) {
    let names = [];
    try {
      names = await fs.readdir(dirname(abs));
    } catch {
      return;
    }
    const mine = basename(abs);
    if (names.includes(mine)) return;
    const lower = mine.toLowerCase();
    if (names.some((name) => name.toLowerCase() === lower)) {
      throw new ReasonError('store_error', `case_twin ${rel(abs)}`);
    }
  }

  async function renameWithRetry(from, to) {
    for (let attempt = 0; ; attempt += 1) {
      try {
        await fs.rename(from, to);
        return;
      } catch (err) {
        if (!RETRY_CODES.has(err?.code) || attempt >= limits.renameRetries) throw err;
        await delay(limits.renameDelayMs * (attempt + 1));
      }
    }
  }

  async function syncDir(absDir) {
    if (windows) return;
    let handle;
    try {
      handle = await fs.open(absDir, 'r');
      await handle.sync();
    } catch {
      // dir の fsync が使えない環境では、ファイルの fsync までで止める。
    } finally {
      await handle?.close().catch(() => {});
    }
  }

  // keepMode: 置き換える前の file の権限(mode)を、一時の file に写してから置き換える(Windows を除く)。
  async function writeAtomic(relPath, data, { secret = false, keepMode = false } = {}) {
    assertHome();
    const abs = resolve(relPath);
    if (abs === home) throw new ReasonError('store_error', 'path_is_home');
    const dir = dirname(abs);
    await ensureDirAbs(dir, secret);
    await guardCaseTwin(abs);
    const tmp = join(dir, `.${basename(abs)}.tmp-${process.pid}-${randomHex(4)}`);
    let handle;
    try {
      handle = await fs.open(tmp, 'wx', secret ? 0o600 : 0o666);
      await handle.writeFile(data);
      await handle.sync();
      await handle.close();
      handle = null;
      if (secret && !windows) await fs.chmod(tmp, 0o600);
      if (keepMode && !secret && !windows) {
        const before = await fs.stat(abs).catch(() => null);
        if (before) await fs.chmod(tmp, before.mode & 0o777);
      }
      await renameWithRetry(tmp, abs);
    } catch (err) {
      await handle?.close().catch(() => {});
      await fs.rm(tmp, { force: true }).catch(() => {});
      if (err instanceof ReasonError) throw err;
      throw storeError(err, relPath);
    }
    await syncDir(dir);
  }

  async function writeJson(relPath, value, opts = {}) {
    const text = `${JSON.stringify(value, null, 2)}\n`;
    await writeAtomic(relPath, text, opts);
  }

  async function writeText(relPath, text, opts = {}) {
    if (typeof text !== 'string') throw new TypeError('書く物は文字列です');
    await writeAtomic(relPath, text, opts);
  }

  async function readRaw(relPath) {
    const abs = resolve(relPath);
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await fs.readFile(abs, 'utf8');
      } catch (err) {
        if (err?.code === 'ENOENT') return null;
        if (!RETRY_CODES.has(err?.code) || attempt >= limits.readRetries) throw storeError(err, relPath);
        await delay(limits.readDelayMs);
      }
    }
  }

  async function readText(relPath) {
    return readRaw(relPath);
  }

  // 途中の読みに当たったら読み直す。使い切ったら store_error(中身は出さない)。
  async function readJson(relPath) {
    for (let attempt = 0; ; attempt += 1) {
      const text = await readRaw(relPath);
      if (text === null) return null;
      try {
        return JSON.parse(text);
      } catch {
        if (attempt >= limits.readRetries) throw new ReasonError('store_error', `json_invalid ${relPath}`);
        await delay(limits.readDelayMs);
      }
    }
  }

  function exists(relPath) {
    return existsSync(resolve(relPath));
  }

  async function list(relDir) {
    try {
      const names = await fs.readdir(resolve(relDir));
      return names.filter((name) => !name.startsWith('.')).sort();
    } catch (err) {
      if (err?.code === 'ENOENT') return [];
      throw storeError(err, relDir);
    }
  }

  async function move(fromRel, toRel) {
    assertHome();
    const from = resolve(fromRel);
    const to = resolve(toRel);
    await ensureDirAbs(dirname(to), false);
    await guardCaseTwin(to);
    try {
      await renameWithRetry(from, to);
    } catch (err) {
      throw storeError(err, fromRel);
    }
  }

  async function remove(relPath) {
    assertHome();
    const abs = resolve(relPath);
    if (abs === home) throw new ReasonError('store_error', 'path_is_home');
    try {
      await fs.rm(abs, { force: true });
    } catch (err) {
      throw storeError(err, relPath);
    }
  }

  // ---- 錠 ----
  function lockRel(name) {
    if (typeof name !== 'string' || !LOCK_NAME.test(name)) throw new ReasonError('store_error', 'lock_name');
    return `state/locks/${name}.lock`;
  }

  async function lockAgeMs(absDir) {
    for (const target of [join(absDir, 'owner.json'), absDir]) {
      try {
        const st = await fs.stat(target);
        return Date.now() - st.mtimeMs;
      } catch (err) {
        if (err?.code !== 'ENOENT') return null;
      }
    }
    return null;
  }

  async function breakLock(absDir, staleMs) {
    const aside = `${absDir}.stale-${randomHex(6)}`;
    try {
      await fs.rename(absDir, aside);
    } catch {
      return;
    }
    // 脇へ寄せた後に札の時刻を読み直す。古さを見た後に別の書き手が新しく取った錠なら戻す。
    // 札が無い錠は、取る途中の書き手が札を書けずにやり直すので、戻さず消す。
    let fresh = false;
    try {
      const st = await fs.stat(join(aside, 'owner.json'));
      fresh = Date.now() - st.mtimeMs <= staleMs;
    } catch {
      fresh = false;
    }
    if (fresh) {
      try {
        await fs.rename(aside, absDir);
        return;
      } catch {
        // 戻せない時(その間に別の錠が出来た)は外したまま。持ち主は refresh と release で lost を知る。
      }
    }
    await fs.rm(aside, { recursive: true, force: true }).catch(() => {});
  }

  async function acquireLock(name, opts = {}) {
    assertHome();
    const relDir = lockRel(name);
    const absDir = resolve(relDir);
    const timeoutMs = opts.timeoutMs ?? limits.lockTimeoutMs;
    const staleMs = opts.staleMs ?? limits.lockStaleMs;
    const heartbeatMs = opts.heartbeatMs ?? limits.lockHeartbeatMs;
    const pollMs = opts.pollMs ?? limits.lockPollMs;
    await ensureDirAbs(dirname(absDir), false);
    const token = randomHex(16);
    const ownerFile = join(absDir, 'owner.json');
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      try {
        await fs.mkdir(absDir);
        await fs.writeFile(ownerFile, `${JSON.stringify({ pid: process.pid, token, at: new Date().toISOString() })}\n`);
        break;
      } catch (err) {
        if (err?.code === 'ENOENT' && Date.now() < deadline) {
          // 取った直後に錠の dir を別の書き手に寄せられた(札を書けなかった)。取り直す。
          await ensureDirAbs(dirname(absDir), false);
          continue;
        }
        if (err?.code !== 'EEXIST') throw storeError(err, relDir);
        const age = await lockAgeMs(absDir);
        if (age !== null && age > staleMs) {
          await breakLock(absDir, staleMs);
          continue;
        }
        if (Date.now() >= deadline) throw new ReasonError('store_busy', `lock ${name}`);
        await delay(pollMs);
      }
    }
    let released = false;
    const handle = {
      name,
      lost: false,
      async refresh() {
        if (released) return false;
        try {
          const owner = JSON.parse(await fs.readFile(ownerFile, 'utf8'));
          if (owner.token !== token) {
            handle.lost = true;
            return false;
          }
          const t = new Date();
          await fs.utimes(ownerFile, t, t);
          return true;
        } catch {
          handle.lost = true;
          return false;
        }
      },
      async release() {
        if (released) return false;
        released = true;
        clearInterval(timer);
        let mine = false;
        try {
          const owner = JSON.parse(await fs.readFile(ownerFile, 'utf8'));
          mine = owner.token === token;
        } catch {
          mine = false;
        }
        if (!mine) {
          handle.lost = true;
          return false;
        }
        const aside = `${absDir}.released-${randomHex(6)}`;
        try {
          await fs.rename(absDir, aside);
        } catch (err) {
          throw storeError(err, relDir);
        }
        await fs.rm(aside, { recursive: true, force: true }).catch(() => {});
        return true;
      },
    };
    const timer = setInterval(() => {
      handle.refresh().catch(() => {});
    }, heartbeatMs);
    timer.unref?.();
    return handle;
  }

  async function withLock(name, fn, opts = {}) {
    const handle = await acquireLock(name, opts);
    try {
      return await fn();
    } finally {
      await handle.release();
    }
  }

  // ---- 追記 ----
  function appendLockName(relPath) {
    return `append-${relPath.replace(/[^A-Za-z0-9]+/g, '-')}`.slice(0, 150);
  }

  async function appendLine(relPath, line) {
    if (typeof line !== 'string' || /[\r\n]/.test(line)) throw new TypeError('追記の 1 行に改行は入れられません');
    assertHome();
    const abs = resolve(relPath);
    await ensureDirAbs(dirname(abs), false);
    await withLock(appendLockName(relPath), async () => {
      await guardCaseTwin(abs);
      let handle;
      try {
        handle = await fs.open(abs, 'a+');
        const { size } = await handle.stat();
        let prefix = '';
        if (size > 0) {
          const last = Buffer.alloc(1);
          await handle.read(last, 0, 1, size - 1);
          if (last[0] !== 0x0a) prefix = '\n';
        }
        await handle.appendFile(`${prefix}${line}\n`, 'utf8');
        await handle.sync();
      } catch (err) {
        throw storeError(err, relPath);
      } finally {
        await handle?.close().catch(() => {});
      }
    });
  }

  async function appendJsonl(relPath, row) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw new TypeError('追記する行は物です');
    await appendLine(relPath, JSON.stringify(row));
  }

  // 形の壊れた行は読み飛ばし、数を返す。
  async function readJsonl(relPath) {
    const text = await readRaw(relPath);
    if (text === null) return { rows: [], skipped: 0 };
    const rows = [];
    let skipped = 0;
    for (const line of text.split('\n')) {
      if (line.trim() === '') continue;
      try {
        const value = JSON.parse(line);
        if (value && typeof value === 'object' && !Array.isArray(value)) rows.push(value);
        else skipped += 1;
      } catch {
        skipped += 1;
      }
    }
    return { rows, skipped };
  }

  // ---- 権限 ----
  async function checkSecretMode(relPath) {
    if (windows) return { ok: true, mode: null, osDefault: true };
    try {
      const st = await fs.stat(resolve(relPath));
      const mode = st.mode & 0o777;
      return { ok: (mode & 0o077) === 0, mode, osDefault: false };
    } catch (err) {
      if (err?.code === 'ENOENT') return { ok: false, mode: null, osDefault: false, missing: true };
      throw storeError(err, relPath);
    }
  }

  return Object.freeze({
    home,
    limits: Object.freeze(limits),
    resolve,
    rel,
    exists,
    ensureDir,
    readJson,
    readText,
    writeJson,
    writeText,
    list,
    move,
    remove,
    appendLine,
    appendJsonl,
    readJsonl,
    acquireLock,
    withLock,
    checkSecretMode,
  });
}

// 同じ id の行が複数 在れば最後の行が正(並びは最初に出た順)。
export function latestById(rows, key = 'id') {
  const map = new Map();
  for (const row of rows) {
    const id = row?.[key];
    if (typeof id !== 'string' || id.length === 0) continue;
    map.set(id, row);
  }
  return [...map.values()];
}
