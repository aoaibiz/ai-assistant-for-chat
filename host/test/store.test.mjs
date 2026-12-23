import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, mkdir, readdir, readFile, rename, rm, stat, utimes, writeFile, open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createStore, latestById } from '../lib/core/store.mjs';

const STORE_URL = new URL('../lib/core/store.mjs', import.meta.url).href;

const made = [];
after(async () => {
  for (const dir of made) await rm(dir, { recursive: true, force: true });
});

async function makeHome() {
  const home = await mkdtemp(join(tmpdir(), 'aafc-store-'));
  made.push(home);
  await writeFile(join(home, '.test-home'), '');
  return home;
}

// その OS で権限の形を作れるかを、試験の中で実際に確かめる。作れない時は理由の文を返す(作れる時は null)。
async function cannotSetModes(dir) {
  const probe = join(dir, '.mode-probe');
  await writeFile(probe, '');
  try {
    await chmod(probe, 0o640);
    const got = (await stat(probe)).mode & 0o777;
    return got === 0o640 ? null : `この OS では file の権限を 640 にできない(chmod の後の mode は ${got.toString(8)})`;
  } finally {
    await rm(probe, { force: true });
  }
}

const TRICKY = `記号 "引用" 'single' \\ / { } {{x}} <tag> & % $ \u0000 改行\n2 行目\r\nタブ\t 絵文字 🍎👨‍👩‍👧 終わり`;

test('書いて読む: 記号・改行・長い文がそのまま戻る', async () => {
  const store = createStore(await makeHome());
  const long = 'あ'.repeat(200000) + TRICKY;
  const value = { schema: 'aafc-question/1', text: long, nested: { list: [TRICKY, 1, null, true] } };
  await store.writeJson('state/questions/q-20300112-031500-1a2b3c.json', value);
  assert.deepEqual(await store.readJson('state/questions/q-20300112-031500-1a2b3c.json'), value);
  assert.equal(await store.readJson('state/questions/none.json'), null);
});

test('原子的な書き込み: 書く途中で止まっても元のファイルが残り、一時の名前も残らない', async () => {
  const home = await makeHome();
  const good = createStore(home);
  await good.writeJson('state/access.json', { schema: 'aafc-access/1', rev: 1 });
  const crashing = createStore(home, {
    fs: {
      open: async (path, flags, mode) => {
        const handle = await open(path, flags, mode);
        return {
          writeFile: async (data) => {
            await handle.writeFile(String(data).slice(0, 5));
            throw Object.assign(new Error('disk'), { code: 'EIO' });
          },
          sync: () => handle.sync(),
          close: () => handle.close(),
        };
      },
    },
  });
  await assert.rejects(crashing.writeJson('state/access.json', { schema: 'aafc-access/1', rev: 2 }), (e) => e.reason === 'store_error');
  assert.deepEqual(await good.readJson('state/access.json'), { schema: 'aafc-access/1', rev: 1 });
  const names = await readdir(join(home, 'state'));
  assert.deepEqual(names, ['access.json']);
});

test('rename が一時的に断られたらやり直す・使い切ったら store_error で一時の名前を残さない', async () => {
  const home = await makeHome();
  let calls = 0;
  const flaky = createStore(home, {
    limits: { renameDelayMs: 1 },
    fs: {
      rename: async (a, b) => {
        calls += 1;
        if (calls <= 3) throw Object.assign(new Error('busy'), { code: 'EPERM' });
        return rename(a, b);
      },
    },
  });
  await flaky.writeJson('state/a.json', { schema: 'x', v: 1 });
  assert.equal(calls, 4);
  assert.deepEqual(await flaky.readJson('state/a.json'), { schema: 'x', v: 1 });

  const broken = createStore(home, {
    limits: { renameDelayMs: 1, renameRetries: 2 },
    fs: { rename: async () => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }); } },
  });
  await assert.rejects(broken.writeJson('state/b.json', { v: 1 }), (e) => e.reason === 'store_error' && e.detail === 'EBUSY state/b.json');
  assert.deepEqual((await readdir(join(home, 'state'))).sort(), ['a.json']);
});

test('読む側: 途中の読みに当たったら読み直す', async () => {
  const home = await makeHome();
  const plain = createStore(home);
  await plain.writeJson('state/c.json', { ok: true });
  let reads = 0;
  const torn = createStore(home, {
    limits: { readDelayMs: 1 },
    fs: {
      readFile: async (p, enc) => {
        reads += 1;
        if (reads <= 2) return '{"ok":';
        return readFile(p, enc);
      },
    },
  });
  assert.deepEqual(await torn.readJson('state/c.json'), { ok: true });
  assert.equal(reads, 3);
  const always = createStore(home, { limits: { readDelayMs: 1 }, fs: { readFile: async () => '{"ok":' } });
  await assert.rejects(always.readJson('state/c.json'), (e) => e.reason === 'store_error' && e.detail === 'json_invalid state/c.json');
});

test('同時の書き込み 20 本: 錠の中の読み直しで数が欠けない(同じ process)', async () => {
  const store = createStore(await makeHome());
  await store.writeJson('state/counter.json', { n: 0 });
  await Promise.all(
    Array.from({ length: 20 }, () =>
      store.withLock('counter', async () => {
        const cur = await store.readJson('state/counter.json');
        await new Promise((r) => setTimeout(r, 2));
        await store.writeJson('state/counter.json', { n: cur.n + 1 });
      }),
    ),
  );
  assert.deepEqual(await store.readJson('state/counter.json'), { n: 20 });
});

test('同時の書き込み 20 本: 4 つの process が 5 回ずつ', async () => {
  const home = await makeHome();
  const store = createStore(home);
  await store.writeJson('state/counter.json', { n: 0 });
  const script = `
    const [home, url, times] = process.argv.slice(1);
    const { createStore } = await import(url);
    const store = createStore(home);
    for (let i = 0; i < Number(times); i += 1) {
      await store.withLock('counter', async () => {
        const cur = await store.readJson('state/counter.json');
        await new Promise((r) => setTimeout(r, 3));
        await store.writeJson('state/counter.json', { n: cur.n + 1 });
      });
    }
  `;
  const codes = await Promise.all(
    Array.from({ length: 4 }, () =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['--input-type=module', '-e', script, home, STORE_URL, '5'], { stdio: 'ignore' });
        child.on('error', reject);
        child.on('exit', (code) => resolve(code));
      }),
    ),
  );
  assert.deepEqual(codes, [0, 0, 0, 0]);
  assert.deepEqual(await store.readJson('state/counter.json'), { n: 20 });
});

test('止まった書き手の錠は古さで外れる・生きている錠は外れない', async () => {
  const home = await makeHome();
  const store = createStore(home);
  const dead = join(home, 'state', 'locks', 'access.lock');
  await mkdir(dead, { recursive: true });
  await writeFile(join(dead, 'owner.json'), JSON.stringify({ pid: 999999, token: 'gone', at: '2030-01-12T03:15:00.000Z' }));
  const old = new Date(Date.now() - 120000);
  await utimes(join(dead, 'owner.json'), old, old);
  const started = Date.now();
  const got = await store.withLock('access', async () => 'ok', { timeoutMs: 2000 });
  assert.equal(got, 'ok');
  assert.ok(Date.now() - started < 1500);

  const holder = await store.acquireLock('busy', { heartbeatMs: 30, staleMs: 300 });
  await new Promise((r) => setTimeout(r, 450));
  await assert.rejects(store.acquireLock('busy', { timeoutMs: 250, staleMs: 300, pollMs: 10 }), (e) => e.reason === 'store_busy');
  assert.equal(await holder.release(), true);
  const after = await store.acquireLock('busy', { timeoutMs: 500 });
  await after.release();
});

test('古い錠を外す途中で別の書き手が新しく取った錠は、外さずに戻す', async () => {
  const home = await makeHome();
  const lockDir = join(home, 'state', 'locks', 'race.lock');
  await mkdir(lockDir, { recursive: true });
  await writeFile(join(lockDir, 'owner.json'), JSON.stringify({ pid: 999999, token: 'old', at: '2030-01-12T03:15:00.000Z' }));
  const old = new Date(Date.now() - 120000);
  await utimes(join(lockDir, 'owner.json'), old, old);
  let swapped = false;
  const store = createStore(home, {
    fs: {
      rename: async (from, to) => {
        if (!swapped && from.endsWith('race.lock') && to.includes('.stale-')) {
          swapped = true;
          // 古さを見た後・外す前に、別の書き手が古い錠を外して新しく取った
          await rm(lockDir, { recursive: true });
          await mkdir(lockDir);
          await writeFile(join(lockDir, 'owner.json'), JSON.stringify({ pid: 1, token: 'fresh', at: '2030-01-12T03:15:00.000Z' }));
        }
        return rename(from, to);
      },
    },
  });
  await assert.rejects(store.acquireLock('race', { timeoutMs: 300, pollMs: 10 }), (e) => e.reason === 'store_busy');
  assert.equal(swapped, true);
  assert.equal(JSON.parse(await readFile(join(lockDir, 'owner.json'), 'utf8')).token, 'fresh');
  assert.deepEqual((await readdir(join(home, 'state', 'locks'))).sort(), ['race.lock']);
});

test('錠を外せるのは持ち主だけ', async () => {
  const home = await makeHome();
  const store = createStore(home);
  const first = await store.acquireLock('pair', { heartbeatMs: 100000 });
  const ownerPath = join(home, 'state', 'locks', 'pair.lock', 'owner.json');
  await writeFile(ownerPath, JSON.stringify({ pid: 1, token: 'someone-else', at: '2030-01-12T03:15:00.000Z' }));
  assert.equal(await first.release(), false);
  assert.equal(first.lost, true);
  assert.ok((await stat(join(home, 'state', 'locks', 'pair.lock'))).isDirectory());
});

test('追記: 20 本を同時に足しても行が壊れない・最後の行が正・途中で切れた行を直して続ける', async () => {
  const home = await makeHome();
  const store = createStore(home);
  await Promise.all(Array.from({ length: 20 }, (_, i) => store.appendJsonl('state/deliveries.jsonl', { id: `q-${i % 5}`, status: i, text: TRICKY })));
  const { rows, skipped } = await store.readJsonl('state/deliveries.jsonl');
  assert.equal(rows.length, 20);
  assert.equal(skipped, 0);
  assert.equal(latestById(rows).length, 5);
  await writeFile(join(home, 'state', 'piggyback.jsonl'), '{"id":"a","status":"waiting"}\n{"id":"a","sta');
  await store.appendJsonl('state/piggyback.jsonl', { id: 'a', status: 'sent' });
  const again = await store.readJsonl('state/piggyback.jsonl');
  assert.equal(again.skipped, 1);
  assert.deepEqual(latestById(again.rows), [{ id: 'a', status: 'sent' }]);
  await assert.rejects(store.appendLine('state/seen-events/2030-01-12.txt', 'a\nb'), TypeError);
});

test('鍵の権限: 持ち主だけ(POSIX)', async (t) => {
  const home = await makeHome();
  const why = await cannotSetModes(home);
  if (why) return t.skip(why);
  const store = createStore(home);
  await store.writeText('secrets/bridge-shared-secret', 'k'.repeat(44), { secret: true });
  assert.equal((await stat(join(home, 'secrets', 'bridge-shared-secret'))).mode & 0o777, 0o600);
  assert.equal((await stat(join(home, 'secrets'))).mode & 0o777, 0o700);
  assert.deepEqual(await store.checkSecretMode('secrets/bridge-shared-secret'), { ok: true, mode: 0o600, osDefault: false });
  await writeFile(join(home, 'open-file'), 'x', { mode: 0o644 });
  assert.equal((await store.checkSecretMode('open-file')).ok, false);
  const win = createStore(home, { platform: 'win32' });
  assert.deepEqual(await win.checkSecretMode('secrets/bridge-shared-secret'), { ok: true, mode: null, osDefault: true });
});

test('相対 path: 置き場の外と形の違う path を断り、出力は / 区切りの相対', async () => {
  const home = await makeHome();
  const store = createStore(home);
  // 絶対 path と drive の形は、字を分けて組み立てる。
  const rooted = ['', 'srv', 'x.json'].join('/');
  const drive = ['C', 'x.json'].join(':/');
  for (const bad of ['../x.json', rooted, 'state/../x.json', 'state\\x.json', drive, 'state//x.json', 'state/./x.json', 'state/sp ace.json']) {
    await assert.rejects(store.writeJson(bad, {}), (e) => e.reason === 'store_error' && e.detail === 'path_outside_home' && !String(e.message + e.detail).includes(home));
  }
  assert.equal(store.rel(join(home, 'state', 'questions', 'q.json')), 'state/questions/q.json');
  assert.equal(store.rel(tmpdir()), '(置き場の外)');
});

test('大文字小文字だけ違う名前を作らない', async () => {
  const store = createStore(await makeHome());
  await store.writeJson(`state/people/U${'a'.repeat(32)}.json`, { v: 1 });
  await assert.rejects(store.writeJson(`state/people/u${'a'.repeat(32)}.json`, { v: 2 }), (e) => e.reason === 'store_error' && e.detail.startsWith('case_twin'));
  await store.writeJson(`state/people/U${'a'.repeat(32)}.json`, { v: 3 });
});

test('置き場が無ければ home_missing・失敗の文に中身と絶対 path を出さない', async () => {
  const home = join(await makeHome(), 'missing');
  const store = createStore(home);
  await assert.rejects(store.writeJson('config.json', {}), (e) => e.reason === 'home_missing');
  const creating = createStore(home, { allowCreateHome: true });
  await creating.writeJson('config.json', { schema: 'aafc-config/1' });
  const secretText = 'secret-value-' + 'Z'.repeat(20);
  await writeFile(join(home, 'state-bad.json'), `{"k":"${secretText}"`);
  const failing = createStore(home, { limits: { readDelayMs: 1 } });
  await assert.rejects(failing.readJson('state-bad.json'), (e) => {
    const all = `${e.message} ${e.detail} ${e.stack}`;
    return e.reason === 'store_error' && !all.includes(secretText) && !all.includes(home);
  });
  assert.throws(() => createStore('relative/home'), TypeError);
});
