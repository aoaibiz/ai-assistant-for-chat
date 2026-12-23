// 文脈の部品(spec/context-provider.md)。文脈プロバイダを起こして返りを確かめ、会話ごとに state/context/ へ置く。
import { spawn as nodeSpawn } from 'node:child_process';

const CONTRACT = 'context-provider/1';
const KIND = 'conversation-history';
const ID_PATTERN = /^[UCR][0-9a-f]{32}$/;
const TYPE_OF_HEAD = Object.freeze({ U: 'user', C: 'group', R: 'room' });
const REASONS = Object.freeze(['join', 'refresh', 'question']);
const DEFAULTS = Object.freeze({ command: null, timeoutMs: 20000, maxAgeHours: 24, excerptChars: 4000, maxBytes: 1048576 });
const NAME_MAX = 200;
const MAX_REQUEST_CHARS = 16777216;
// 返りの JSON の 1 字は、`\u` と 16 進 4 桁の形に書かれても 6 バイト。余白を含め、maxChars は maxBytes の 8 分の 1 にする。
const JSON_BYTES_PER_CHAR = 8;
const CONVERSATION_LOCK_WAIT_MS = 2000;
const HOUR_MS = 3600000;
const KILL_SIGNAL = 'SIGKILL';

// 起こした命令へ渡す環境の変数の名前(大文字で比べる)。鍵と token の名前は 1 つも入れない。
// answerer.onItem の起こし方(handoff の spawnEnv)と同じ名前の一覧。
export const ENV_NAMES = new Set([
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LANGUAGE', 'LC_ALL', 'LC_CTYPE', 'LC_MESSAGES', 'LC_COLLATE',
  'TZ', 'TMPDIR', 'TERM', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME', 'XDG_RUNTIME_DIR',
  'SYSTEMROOT', 'SYSTEMDRIVE', 'COMSPEC', 'PATHEXT', 'WINDIR', 'USERPROFILE', 'USERNAME', 'USERDOMAIN',
  'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)',
  'PROGRAMW6432', 'ALLUSERSPROFILE', 'PUBLIC', 'TEMP', 'TMP', 'OS', 'PROCESSOR_ARCHITECTURE',
  'NUMBER_OF_PROCESSORS', 'COMPUTERNAME',
]);

// 親の環境から、決まった名前だけを写す。AAFC_HOME は置き場の path に決める。
export function providerEnv(parentEnv, home) {
  const out = {};
  for (const [name, value] of Object.entries(parentEnv ?? {})) {
    if (typeof value === 'string' && ENV_NAMES.has(name.toUpperCase())) out[name] = value;
  }
  out.AAFC_HOME = home;
  return out;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isConversationId(id) {
  return typeof id === 'string' && ID_PATTERN.test(id);
}

// 末尾から n 字(字は Unicode の 1 字。対の片割れで切らない)。
function tailChars(text, n) {
  if (n <= 0) return '';
  if (text.length <= n) return text;
  return Array.from(text.slice(-2 * n)).slice(-n).join('');
}

function normalizeConversation(conversation) {
  if (!isPlainObject(conversation)) return null;
  const { id, type } = conversation;
  if (!isConversationId(id) || TYPE_OF_HEAD[id[0]] !== type) return null;
  const name = typeof conversation.name === 'string' && conversation.name.length > 0 && conversation.name.length <= NAME_MAX
    ? conversation.name
    : null;
  return { type, id, name };
}

function failureBody() {
  return { contract: CONTRACT, status: 'unavailable', matchedBy: 'none', reasonCode: 'error', text: '' };
}

function spawnDetail(err) {
  const code = err && typeof err.code === 'string' && /^[A-Z0-9_]{1,20}$/.test(err.code) ? err.code : 'ERROR';
  return `spawn ${code}`;
}

// 標準出力の bytes を、返りとして読む。返りは { ok: true, response } か { ok: false, outcome, detail }。
function readResponse(schema, bytes) {
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return { ok: false, outcome: 'context_invalid', detail: 'not_utf8' };
  }
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, outcome: 'context_invalid', detail: 'not_json' };
  }
  if (!isPlainObject(value)) return { ok: false, outcome: 'context_invalid', detail: 'not_object' };
  const checked = schema.validate('context-response', value);
  if (!checked.ok) {
    const first = checked.errors[0];
    return { ok: false, outcome: 'context_invalid', detail: `schema ${first.path === '' ? '(根)' : first.path} ${first.rule}` };
  }
  if (value.status === 'ok' && value.matchedBy === 'none') {
    return { ok: false, outcome: 'context_invalid', detail: 'ok_without_match' };
  }
  if (value.status === 'unavailable' && value.reasonCode === undefined) {
    return { ok: false, outcome: 'context_invalid', detail: 'reason_code_missing' };
  }
  return { ok: true, response: value };
}

// 命令を起こして頼みを渡し、返りを読む。時間切れと大きさの上限を越えた時は止める。
function runProvider({ spawnImpl, schema, command, request, env, cwd, timeoutMs, maxBytes }) {
  return new Promise((resolve) => {
    let done = false;
    let child = null;
    let timer = null;
    let size = 0;
    const chunks = [];
    const settle = (result) => {
      if (done) return;
      done = true;
      if (timer !== null) clearTimeout(timer);
      resolve(result);
    };
    const stop = () => {
      try {
        child?.kill(KILL_SIGNAL);
      } catch {
        // 既に終わっている命令は止められない。
      }
    };
    try {
      child = spawnImpl(command[0], command.slice(1), {
        cwd,
        env,
        stdio: ['pipe', 'pipe', 'ignore'],
        shell: false,
        windowsHide: true,
      });
      timer = setTimeout(() => {
        stop();
        settle({ ok: false, outcome: 'context_timeout', detail: `timeout ${timeoutMs}ms` });
      }, timeoutMs);
      child.once('error', (err) => {
        stop();
        settle({ ok: false, outcome: 'context_unavailable', detail: spawnDetail(err) });
      });
      child.stdout.on('error', () => {});
      child.stdout.on('data', (buf) => {
        size += buf.length;
        if (size > maxBytes) {
          stop();
          settle({ ok: false, outcome: 'context_invalid', detail: 'stdout_over_limit' });
          return;
        }
        chunks.push(buf);
      });
      child.once('close', (code, signal) => {
        if (done) return;
        if (code !== 0) {
          settle({ ok: false, outcome: 'context_unavailable', detail: code === null ? `signal ${signal ?? 'unknown'}` : `exit ${code}` });
          return;
        }
        settle(readResponse(schema, Buffer.concat(chunks)));
      });
      child.stdin.on('error', () => {});
      child.stdin.end(JSON.stringify(request));
    } catch (err) {
      stop();
      settle({ ok: false, outcome: 'context_unavailable', detail: spawnDetail(err) });
    }
  });
}

// 部品の本体。createContext が口の 4 本だけを返し、命令 context は fetchStrict と inspect も使う。
export function createContextEngine(ctx) {
  const { home, store, clock, log, schema } = ctx;
  const spawnImpl = ctx.ports?.spawnImpl ?? nodeSpawn;
  const settings = () => ({ ...DEFAULTS, ...(ctx.config?.context ?? {}) });
  const recordPath = (id) => `state/context/${id}.json`;
  const inflight = new Map();

  function diag(message, fields = {}) {
    try {
      log?.diag?.('warn', message, fields);
    } catch {
      // 診断の失敗は、文脈の動きを止めない。
    }
  }

  function commandOf(cfg) {
    const c = cfg.command;
    if (c === null || c === undefined) return { kind: 'none' };
    if (!Array.isArray(c) || c.length === 0 || c.some((arg) => typeof arg !== 'string' || arg.length === 0)) {
      return { kind: 'invalid' };
    }
    return { kind: 'ok', command: c };
  }

  async function recordFailure(conv, reason, outcome, detail) {
    try {
      await log.event({
        type: 'context',
        sourceType: conv.type,
        conversationId: conv.id,
        userId: null,
        webhookEventId: null,
        isRedelivery: null,
        outcome,
        error: outcome,
        detail: `reason=${reason} ${detail}`,
      });
    } catch (err) {
      diag('context event not recorded', { reason: err?.reason ?? 'unknown' });
    }
  }

  // 会話の記録が在る時だけ、その context 欄を書き直す(会話の記録を作るのは access)。
  async function touchConversation(conv, status, at) {
    const rel = `state/conversations/${conv.id}.json`;
    if (!store.exists(rel)) return false;
    try {
      await store.withLock(`conversation-${conv.id}`, async () => {
        const rec = await store.readJson(rel);
        if (!isPlainObject(rec)) return;
        await store.writeJson(rel, { ...rec, context: { status, at } });
      }, { timeoutMs: CONVERSATION_LOCK_WAIT_MS });
      return true;
    } catch (err) {
      diag('conversation record not updated', { reason: err?.reason ?? 'unknown' });
      return false;
    }
  }

  // 取れた時は返りを保存する。取れなかった時は、最後に取れた文脈(status が ok の記録)を消さずに残し、
  // 失敗は lastFailure の欄(いつ・呼んだ理由・理由の語)と出来事の記録に書く。取れた記録が無い時だけ、失敗の形を保存する。
  async function save(conv, reason, body, outcome, detail) {
    const at = clock.iso();
    let record = null;
    let kept = false;
    await store.withLock(`context-${conv.id}`, async () => {
      if (outcome !== null) {
        // 錠の中で読み直す(読んでから書くまでに、別の取り直しが入っても、良い記録を消さない)。
        // 形の壊れた記録(JSON でない)は残せる良い記録ではないので、失敗の形で置き換える。ほかの読みの失敗は投げる。
        const current = await store.readJson(recordPath(conv.id)).catch((err) => {
          if (typeof err?.detail === 'string' && err.detail.startsWith('json_invalid')) return null;
          throw err;
        });
        if (isPlainObject(current) && current.contract === CONTRACT && current.status === 'ok' && current.conversationId === conv.id
          && typeof current.text === 'string'
          && typeof current.savedAt === 'string') {
          record = { ...current, lastFailure: { at, reason, outcome } };
          kept = true;
        }
      }
      // 足す 4 つの欄は返りの欄より後に置く(返りが同じ名前を持っていても、こちらが勝つ)。
      if (record === null) record = { ...body, conversationId: conv.id, reason, savedAt: at, outcome };
      await store.writeJson(recordPath(conv.id), record);
    });
    if (outcome !== null) await recordFailure(conv, reason, outcome, detail);
    const conversationUpdated = await touchConversation(conv, record.status, record.savedAt);
    const savedAt = record.savedAt;
    return {
      status: kept ? 'unavailable' : record.status,
      outcome,
      savedAt,
      matchedBy: record.matchedBy,
      reasonCode: record.reasonCode ?? null,
      detail: detail ?? null,
      called: true,
      saved: true,
      kept,
      conversationUpdated,
      record,
    };
  }

  function notCalled(status, detail) {
    return {
      status, outcome: null, savedAt: null, matchedBy: null, reasonCode: null, detail,
      called: false, saved: false, conversationUpdated: false, record: null,
    };
  }

  // 呼んで、返りを保存する。置き場の失敗(store_busy・store_error)は投げる。取れない時は結果の欄で返す。
  async function fetchStrict(conversation, reason) {
    const cfg = settings();
    const picked = commandOf(cfg);
    if (picked.kind === 'none') return notCalled('none', 'context.command not set');
    const conv = normalizeConversation(conversation);
    if (conv === null || !REASONS.includes(reason)) {
      diag('context not called', { detail: 'argument_invalid' });
      return { ...notCalled('unavailable', 'argument_invalid'), outcome: 'context_unavailable' };
    }
    if (picked.kind === 'invalid') {
      return save(conv, reason, failureBody(), 'context_unavailable', 'command_invalid');
    }
    const request = {
      contract: CONTRACT,
      kind: KIND,
      conversation: { type: conv.type, id: conv.id, name: conv.name },
      reason,
      since: null,
      maxChars: Math.min(MAX_REQUEST_CHARS, Math.floor(cfg.maxBytes / JSON_BYTES_PER_CHAR)),
    };
    const checked = schema.validate('context-request', request);
    if (!checked.ok) {
      diag('context not called', { detail: 'request_invalid' });
      return { ...notCalled('unavailable', 'request_invalid'), outcome: 'context_unavailable' };
    }
    const result = await runProvider({
      spawnImpl,
      schema,
      command: picked.command,
      request,
      env: providerEnv(ctx.env ?? process.env, home),
      cwd: home,
      timeoutMs: cfg.timeoutMs,
      maxBytes: cfg.maxBytes,
    });
    if (!result.ok) return save(conv, reason, failureBody(), result.outcome, result.detail);
    const body = result.response;
    if (body.status === 'ok') return save(conv, reason, body, null, null);
    return save(conv, reason, body, 'context_unavailable', `provider ${body.reasonCode}`);
  }

  // 同じ会話の呼び出しが重なったら、先の 1 回の結果を分け合う(プロバイダを重ねて起こさない)。
  function fetchShared(conversation, reason) {
    const id = isPlainObject(conversation) && isConversationId(conversation.id) ? conversation.id : null;
    if (id !== null && inflight.has(id)) return inflight.get(id);
    const run = fetchStrict(conversation, reason);
    if (id === null) return run;
    const tracked = run.finally(() => {
      if (inflight.get(id) === tracked) inflight.delete(id);
    });
    inflight.set(id, tracked);
    return tracked;
  }

  // 保存した記録を読む。返りは { state: 'none'|'invalid'|'ok', record }。置き場の失敗は投げる。
  async function inspect(conversationId) {
    if (!isConversationId(conversationId)) return { state: 'none', record: null };
    const rec = await store.readJson(recordPath(conversationId));
    if (rec === null) return { state: 'none', record: null };
    const shaped = isPlainObject(rec)
      && rec.contract === CONTRACT
      && rec.conversationId === conversationId
      && (rec.status === 'ok' || rec.status === 'unavailable')
      && typeof rec.text === 'string'
      && typeof rec.savedAt === 'string';
    return shaped ? { state: 'ok', record: rec } : { state: 'invalid', record: null };
  }

  async function fetchFor(conversation, reason) {
    try {
      const r = await fetchShared(conversation, reason);
      return { status: r.status, outcome: r.outcome, savedAt: r.savedAt };
    } catch (err) {
      diag('context not saved', { reason: err?.reason ?? 'unknown' });
      return { status: 'unavailable', outcome: 'context_unavailable', savedAt: null };
    }
  }

  async function get(conversationId) {
    try {
      return (await inspect(conversationId)).record;
    } catch (err) {
      diag('context not readable', { reason: err?.reason ?? 'unknown' });
      return null;
    }
  }

  async function excerptFor(conversationId) {
    const rec = await get(conversationId);
    if (rec === null || rec.status !== 'ok' || rec.text === '') return null;
    const { excerptChars } = settings();
    return excerptChars > 0 ? tailChars(rec.text, excerptChars) : null;
  }

  // 取り直しを試みるか。鮮度は最後に取れた時刻(savedAt)で見る。取れた記録が無い・最後の取り直しが失敗した後は、
  // 次の質問で取り直す。古いと判定した文脈も、取り直せない間は抜粋に使い続ける(excerptFor は古さで捨てない)。
  async function isStale(conversationId) {
    const rec = await get(conversationId);
    if (rec === null || rec.status !== 'ok') return true;
    const savedMs = Date.parse(rec.savedAt);
    if (!Number.isFinite(savedMs)) return true;
    const failedMs = Date.parse(rec.lastFailure?.at ?? '');
    if (Number.isFinite(failedMs) && failedMs >= savedMs) return true;
    return clock.nowMs() - savedMs > settings().maxAgeHours * HOUR_MS;
  }

  return Object.freeze({ fetchFor, get, excerptFor, isStale, fetchStrict: fetchShared, inspect });
}

export function createContext(ctx) {
  const engine = createContextEngine(ctx);
  return Object.freeze({
    fetchFor: engine.fetchFor,
    get: engine.get,
    excerptFor: engine.excerptFor,
    isStale: engine.isStale,
  });
}
