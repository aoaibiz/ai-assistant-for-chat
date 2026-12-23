// 診断(spec/cli.md の doctor)。段ごとの確かめを順に流す。値を出さず、理由の語と直し方だけ返す。
// 部品は芯のファイルを直に読まない。必要な物は ctx(store・clock・log・reasons・hmac・ports・parts・config)から取る。
import { readFileSync, statSync } from 'node:fs';
import { createPrivateKey } from 'node:crypto';
import { pendingRetries } from './delivery.mjs';

export const STAGE_COUNT = 10;
export const RESIDENT_FRESH_MS = 90000;
const OFFICIAL_API_BASE = 'https://api.line.me';
const FETCH_TIMEOUT_MS = 10000;
const USER_AGENT = 'aafc-doctor';
const DETAIL_MAX = 200;
const GREEN = 'green';
const YELLOW = 'yellow';
const RED = 'red';
// 段 3 までに決まる値。橋の宛先(bridge.url)は段 4 で受け取り役を置いてから書くので、段 4 から先を見る時だけ要る。
const BRIDGE_STAGE = 4;
const BRIDGE_NEXT = 'node host/bin/aafc.mjs init --bridge-url <受け取り役の URL>';
const SECRET_FILES = Object.freeze([
  'secrets',
  'secrets/bridge-shared-secret',
  'secrets/assertion-private-key.pem',
  'secrets/channel-access-token.json',
]);

const ok = (detail = null) => ({ level: GREEN, reason: null, detail });
const red = (reason, detail = null) => ({ level: RED, reason, detail });
const yellow = (reason, detail = null) => ({ level: YELLOW, reason, detail });

function plainWord(value, fallback = 'unknown') {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,30}$/.test(value) ? value : fallback;
}

function reasonOf(err) {
  return err && typeof err === 'object' && typeof err.reason === 'string' ? err.reason : null;
}

// 常駐が動いているかを、状態の記録と今の時刻だけで決める(spec/state-files.md の 2.10)。
export function residentState(status, nowMs) {
  if (status === null || typeof status !== 'object' || Array.isArray(status)) return { running: false, reason: 'status_missing' };
  if (status.stoppedAt) return { running: false, reason: 'stopped' };
  const updated = Date.parse(status.updatedAt);
  if (!Number.isFinite(updated)) return { running: false, reason: 'status_invalid' };
  if (nowMs - updated > RESIDENT_FRESH_MS) return { running: false, reason: 'status_stale' };
  return { running: true, reason: null };
}

function minNodeVersion() {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
    const m = /^[^0-9]*([0-9]+)\.([0-9]+)\.([0-9]+)/.exec(String(pkg?.engines?.node ?? ''));
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
  } catch {
    return null;
  }
}

function parseVersion(text) {
  const m = /^v?([0-9]+)\.([0-9]+)\.([0-9]+)/.exec(String(text));
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function versionAtLeast(have, need) {
  for (let i = 0; i < 3; i += 1) {
    if (have[i] !== need[i]) return have[i] > need[i];
  }
  return true;
}

// bridge.url(wss か ws)から、受け取り役の origin を作る。
function workerOrigin(config) {
  const raw = config?.bridge?.url;
  if (typeof raw !== 'string' || raw.length === 0) return null;
  try {
    const u = new URL(raw);
    if (u.protocol === 'wss:') return `https:${'//'}${u.host}`;
    if (u.protocol === 'ws:') return `http:${'//'}${u.host}`;
    return null;
  } catch {
    return null;
  }
}

function sameUrl(a, b) {
  try {
    return new URL(a).href === new URL(b).href;
  } catch {
    return false;
  }
}

// 番号ごとの結果の最後の行(送る前の試しの行と届け直しの行は数えない)。
function latestRows(rows) {
  const map = new Map();
  for (const row of rows) {
    if (row?.status === 'sending' || row?.status === 'retrying') continue;
    if (typeof row?.id === 'string' && row.id.length > 0) map.set(row.id, row);
  }
  return [...map.values()];
}

function makeEnv(ctx, stage = STAGE_COUNT) {
  const memo = new Map();
  const E = {
    ctx,
    stage,
    config: ctx.config ?? {},
    store: ctx.store,
    log: ctx.log,
    clock: ctx.clock,
    parts: ctx.parts ?? {},
    tokenFailed: false,
    once(key, fn) {
      if (!memo.has(key)) memo.set(key, Promise.resolve().then(fn));
      return memo.get(key);
    },
    safe(text) {
      if (text === null || text === undefined) return null;
      const redacted = typeof ctx.log?.redact === 'function' ? ctx.log.redact(String(text)) : String(text);
      const flat = redacted.replace(/[\r\n\t]+/g, ' ').trim();
      if (flat.length === 0) return null;
      return flat.length > DETAIL_MAX ? flat.slice(0, DETAIL_MAX) : flat;
    },
    async fetchOnce(url, init = {}) {
      const f = ctx.ports?.fetchImpl ?? globalThis.fetch;
      const res = await f(url, {
        redirect: 'manual',
        ...init,
        headers: { 'user-agent': USER_AGENT, ...(init.headers ?? {}) },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      let text = '';
      try {
        text = String(await res.text()).slice(0, 200);
      } catch {
        text = '';
      }
      return { status: res.status, text, date: res.headers?.get?.('date') ?? null };
    },
    probe() {
      return E.once('probe', async () => {
        const base = E.config?.line?.apiBase;
        if (typeof base !== 'string' || base.length === 0) return { reached: false, error: 'api_base_missing' };
        try {
          const got = await E.fetchOnce(`${base}/v2/bot/info`, { method: 'GET' });
          return { reached: true, status: got.status, date: got.date };
        } catch (err) {
          return { reached: false, error: plainWord(err?.name, 'fetch_failed') };
        }
      });
    },
    status() {
      return E.once('status', async () => {
        try {
          return { status: await E.store.readJson('state/status.json'), unreadable: false };
        } catch {
          return { status: null, unreadable: true };
        }
      });
    },
    deliveries() {
      return E.once('deliveries', async () => latestRows(await E.deliveryRows()));
    },
    deliveryRows() {
      return E.once('deliveryRows', async () => (await E.store.readJsonl('state/deliveries.jsonl')).rows);
    },
    next(word) {
      if (typeof ctx.reasons?.describe !== 'function') return null;
      try {
        const base = ctx.reasons.describe(word).next;
        return typeof base === 'string' ? base : null;
      } catch {
        return null;
      }
    },
  };
  return E;
}

// ---- 段 1 ----

async function checkNodeVersion(E) {
  const need = minNodeVersion();
  if (need === null) return red('node_too_old', 'engines_unreadable');
  const have = parseVersion(E.ctx.nodeVersion ?? process.versions.node);
  if (have === null) return red('node_too_old', 'version_unreadable');
  if (!versionAtLeast(have, need)) return red('node_too_old', `have=${have.join('.')} need=${need.join('.')}`);
  return ok(`version=${have.join('.')}`);
}

async function checkNetwork(E) {
  const p = await E.probe();
  if (!p.reached) return red('network_unreachable', p.error);
  return ok(`status=${p.status}`);
}

async function checkClock(E) {
  const p = await E.probe();
  if (!p.reached) return red('clock_skew', 'not_measured');
  const theirs = p.date ? Date.parse(p.date) : Number.NaN;
  if (!Number.isFinite(theirs)) return red('clock_skew', 'date_header_missing');
  const limit = Number.isFinite(E.ctx.hmac?.BRIDGE_AUTH_SKEW_MS) ? E.ctx.hmac.BRIDGE_AUTH_SKEW_MS : 120000;
  const skew = Math.abs(E.clock.nowMs() - theirs);
  if (skew > limit) return red('clock_skew', `skew_seconds=${Math.round(skew / 1000)}`);
  return ok(`skew_seconds=${Math.round(skew / 1000)}`);
}

// ---- 段 2 ----

async function checkHome(E) {
  let isDir = false;
  try {
    isDir = statSync(E.ctx.home).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) return red('home_missing', 'home');
  if (!E.store.exists('config.json')) return red('home_missing', 'config.json');
  return ok();
}

async function checkSecrets(E) {
  const missing = [];
  let bridge = null;
  try {
    bridge = await E.store.readText('secrets/bridge-shared-secret');
  } catch {
    return red('secret_missing', 'secrets/bridge-shared-secret unreadable');
  }
  if (typeof bridge !== 'string' || bridge.trim().length === 0) missing.push('secrets/bridge-shared-secret');
  let pem = null;
  try {
    pem = await E.store.readText('secrets/assertion-private-key.pem');
  } catch {
    return red('secret_missing', 'secrets/assertion-private-key.pem unreadable');
  }
  if (typeof pem !== 'string' || pem.trim().length === 0) missing.push('secrets/assertion-private-key.pem');
  else {
    try {
      createPrivateKey(pem);
    } catch {
      return red('secret_missing', 'secrets/assertion-private-key.pem invalid');
    }
  }
  if (missing.length > 0) return red('secret_missing', missing.join(' '));
  return ok();
}

async function checkSecretPermissions(E) {
  const open = [];
  let seen = 0;
  let osDefault = false;
  for (const rel of SECRET_FILES) {
    const r = await E.store.checkSecretMode(rel);
    if (r.osDefault) {
      osDefault = true;
      continue;
    }
    if (r.missing) continue;
    seen += 1;
    if (!r.ok) open.push(`${rel} mode=${(r.mode ?? 0).toString(8)}`);
  }
  if (osDefault) return ok('権限は OS の既定');
  if (open.length > 0) return red('secret_permissions_open', open.join(' '));
  if (seen === 0) return ok('no_files');
  return ok();
}

// ---- 段 3 ----

async function checkConfig(E) {
  let raw;
  try {
    raw = await E.store.readJson('config.json');
  } catch {
    return red('config_invalid', 'config.json unreadable');
  }
  if (raw === null) return red('config_invalid', 'config.json missing');
  const checked = E.ctx.schema.validate('config', raw);
  if (!checked.ok) {
    const first = checked.errors[0];
    return red('config_invalid', `${first.path === '' ? '(root)' : first.path} ${first.rule}`);
  }
  const need = [];
  if (E.stage >= BRIDGE_STAGE && !E.config?.bridge?.url) need.push('bridge.url');
  if (!E.config?.line?.channelId) need.push('line.channelId');
  if (!E.config?.line?.assertionKid) need.push('line.assertionKid');
  if (need.length === 1 && need[0] === 'bridge.url') return { ...red('config_invalid', 'bridge.url required'), next: BRIDGE_NEXT };
  if (need.length > 0) return red('config_invalid', `${need.join(' ')} required`);
  return ok();
}

async function checkApiBase(E) {
  if (E.config?.line?.apiBase !== OFFICIAL_API_BASE) return yellow('api_base_custom', 'line.apiBase');
  return ok();
}

// ---- 段 4 ----

async function checkWorkerHealth(E) {
  const origin = workerOrigin(E.config);
  if (origin === null) return red('worker_unreachable', 'bridge.url required');
  let got;
  try {
    got = await E.fetchOnce(`${origin}/health`, { method: 'GET' });
  } catch (err) {
    return red('worker_unreachable', plainWord(err?.name, 'fetch_failed'));
  }
  if (got.status !== 200) return red('worker_unreachable', `status=${got.status}`);
  if (got.text.trim() !== 'ok') return red('worker_unreachable', 'health_body_unexpected');
  return ok();
}

async function checkWorkerSignature(E) {
  const origin = workerOrigin(E.config);
  if (origin === null) return red('worker_unreachable', 'bridge.url required');
  let got;
  try {
    got = await E.fetchOnce(`${origin}/webhook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ destination: '', events: [] }),
    });
  } catch (err) {
    return red('worker_unreachable', plainWord(err?.name, 'fetch_failed'));
  }
  if (got.status === 401) return ok('status=401');
  if (got.status >= 200 && got.status < 300) return red('worker_unreachable', `unsigned_request_accepted status=${got.status}`);
  return red('worker_unreachable', `status=${got.status}`);
}

async function checkKeySeparation(E) {
  const found = [];
  const envSecret = E.ctx.env?.LINE_CHANNEL_SECRET;
  if (typeof envSecret === 'string' && envSecret.length > 0) found.push('env LINE_CHANNEL_SECRET');
  let names = [];
  try {
    names = await E.store.list('secrets');
  } catch {
    names = [];
  }
  for (const name of names) {
    if (/channel[-_]?secret/i.test(name)) found.push(`secrets/${plainWord(name, 'file')}`);
  }
  try {
    const raw = await E.store.readJson('config.json');
    const walk = (value) => {
      if (value === null || typeof value !== 'object') return false;
      return Object.entries(value).some(([k, v]) => /channel[-_]?secret/i.test(k) || walk(v));
    };
    if (walk(raw)) found.push('config.json');
  } catch {
    // 設定の読めない事は段 3 が言う。
  }
  if (found.length > 0) return red('key_separation_broken', found.join(' '));
  return ok();
}

// ---- 段 5 ----

async function checkResident(E) {
  const { status, unreadable } = await E.status();
  if (unreadable) return red('not_running', 'status_unreadable');
  const r = residentState(status, E.clock.nowMs());
  if (!r.running) return red('not_running', r.reason);
  return ok();
}

async function checkBridgeAuth(E) {
  const { status, unreadable } = await E.status();
  if (unreadable) return red('bridge_unreachable', 'not_running');
  const r = residentState(status, E.clock.nowMs());
  if (!r.running) return red('bridge_unreachable', 'not_running');
  const bridge = status.bridge ?? {};
  if (bridge.state === 'connected') return ok();
  const state = plainWord(bridge.state);
  const last = typeof bridge.lastError === 'string' ? bridge.lastError : null;
  if (last === 'bridge_auth_failed' || last === 'clock_skew') return red('bridge_auth_failed', `state=${state} last=${plainWord(last)}`);
  return red('bridge_unreachable', `state=${state}`);
}

// ---- 段 6 ----

function lineFailure(E, err, word, label) {
  const own = reasonOf(err);
  const parts = [label, own === null ? plainWord(err?.name, 'error') : own];
  if (Number.isInteger(err?.status)) parts.push(`status=${err.status}`);
  const detail = own !== null ? E.safe(err.detail) : null;
  if (detail) parts.push(detail);
  return { word, detail: E.safe(parts.join(' ')) };
}

async function checkToken(E) {
  const token = E.parts.token;
  if (typeof token?.getAccessToken !== 'function') {
    E.tokenFailed = true;
    return red('token_issue_failed', 'part_missing token');
  }
  try {
    await token.getAccessToken();
  } catch (err) {
    E.tokenFailed = true;
    const f = lineFailure(E, err, 'token_issue_failed', 'getAccessToken');
    return red('token_issue_failed', f.detail);
  }
  let note = null;
  try {
    const cache = typeof token.cacheState === 'function' ? await token.cacheState() : null;
    if (cache && typeof cache.source === 'string') note = `source=${plainWord(cache.source)}`;
  } catch {
    note = null;
  }
  return ok(note);
}

async function viaLine(E, word, label, call, shape) {
  const client = E.parts.lineClient;
  if (typeof client?.[label] !== 'function') return red(word, 'part_missing lineClient');
  try {
    return shape(await call(client));
  } catch (err) {
    const f = lineFailure(E, err, word, label);
    return red(word, f.detail);
  }
}

async function checkBotInfo(E) {
  if (E.tokenFailed) return red('line_api_error', 'token_check_failed');
  return viaLine(E, 'line_api_error', 'botInfo', (c) => c.botInfo(), () => ok());
}

async function checkWebhookEndpoint(E) {
  if (E.tokenFailed) return red('webhook_url_mismatch', 'token_check_failed');
  const origin = workerOrigin(E.config);
  if (origin === null) return red('webhook_url_mismatch', 'bridge.url required');
  const expected = `${origin}/webhook`;
  return viaLine(E, 'webhook_url_mismatch', 'getWebhookEndpoint', (c) => c.getWebhookEndpoint(), (got) => {
    if (typeof got?.endpoint !== 'string' || !sameUrl(got.endpoint, expected)) return red('webhook_url_mismatch', 'endpoint_differs');
    // URL が合っていても、LINE の側で Webhook の利用が切なら届かない。
    if (got.active !== true) return red('webhook_inactive', 'active=false');
    return ok('active=true');
  });
}

async function checkWebhookTest(E) {
  if (E.tokenFailed) return red('webhook_test_failed', 'token_check_failed');
  return viaLine(E, 'webhook_test_failed', 'testWebhookEndpoint', (c) => c.testWebhookEndpoint(), (got) => {
    if (got?.success === true) return ok(Number.isInteger(got.statusCode) ? `statusCode=${got.statusCode}` : null);
    const parts = [];
    if (Number.isInteger(got?.statusCode)) parts.push(`statusCode=${got.statusCode}`);
    if (typeof got?.reason === 'string' && /^[A-Z_]{1,40}$/.test(got.reason)) parts.push(`reason=${got.reason}`);
    return red('webhook_test_failed', parts.join(' ') || 'not_success');
  });
}

async function checkQuota(E) {
  if (E.tokenFailed) return yellow('push_quota_unknown', 'token_check_failed');
  const r = await viaLine(E, 'push_quota_unknown', 'quota', (c) => c.quota(), (got) => ok(`type=${plainWord(got?.type)}`));
  return r.level === RED ? yellow('push_quota_unknown', r.detail) : r;
}

// ---- 段 7〜10 ----

async function checkOwner(E) {
  let access;
  try {
    access = await E.store.readJson('state/access.json');
  } catch {
    return red('owner_missing', 'access_unreadable');
  }
  if (typeof access?.owner !== 'string' || access.owner.length === 0) return red('owner_missing', 'owner not registered');
  return ok();
}

async function checkFirstReply(E) {
  let rows;
  try {
    rows = await E.deliveries();
  } catch {
    return red('stage_incomplete', 'deliveries_unreadable');
  }
  const n = rows.filter((row) => row.status === 'delivered' && row.via === 'reply').length;
  if (n === 0) return red('stage_incomplete', 'no delivered reply');
  return ok(`rows=${n}`);
}

async function checkMentionReply(E) {
  let rows;
  try {
    rows = await E.deliveries();
  } catch {
    return red('stage_incomplete', 'deliveries_unreadable');
  }
  const n = rows.filter((row) => row.status === 'delivered' && Number.isInteger(row.mentionCount) && row.mentionCount >= 1).length;
  if (n === 0) return red('stage_incomplete', 'no delivered reply with mention');
  return ok(`rows=${n}`);
}

async function checkResidentSteady(E) {
  const { status, unreadable } = await E.status();
  if (unreadable) return red('not_running', 'status_unreadable');
  if (status === null || typeof status !== 'object') return red('not_running', 'status_missing');
  const updated = Date.parse(status.updatedAt);
  const started = Date.parse(status.startedAt);
  const stopped = status.stoppedAt ? Date.parse(status.stoppedAt) : Number.NEGATIVE_INFINITY;
  if (!Number.isFinite(updated) || !Number.isFinite(started) || Number.isNaN(stopped)) return red('not_running', 'status_invalid');
  if (E.clock.nowMs() - updated > RESIDENT_FRESH_MS) return red('not_running', 'status_stale');
  if (!(started > stopped)) return red('not_running', 'stopped_after_start');
  if (status.bridge?.state !== 'connected') return red('not_running', `bridge=${plainWord(status.bridge?.state)}`);
  return ok();
}

// 届け直し中の答えが在れば黄(数と最古の時刻)。
async function checkDeliveryRetry(E) {
  const { count, oldestAt } = pendingRetries(await E.deliveryRows());
  if (count === 0) return ok();
  return yellow('delivery_retrying', `count=${count} oldest=${oldestAt ?? '-'}`);
}

// id は契約(適合試験と入口の紙が読む)。順は spec/cli.md の表と同じ。
const CHECKS = Object.freeze([
  { id: 'node-version', stage: 1, word: 'node_too_old', run: checkNodeVersion },
  { id: 'network', stage: 1, word: 'network_unreachable', run: checkNetwork },
  { id: 'clock', stage: 1, word: 'clock_skew', run: checkClock },
  { id: 'home', stage: 2, word: 'home_missing', run: checkHome },
  { id: 'secrets', stage: 2, word: 'secret_missing', run: checkSecrets },
  { id: 'secret-permissions', stage: 2, word: 'secret_permissions_open', run: checkSecretPermissions },
  { id: 'config', stage: 3, word: 'config_invalid', run: checkConfig },
  { id: 'api-base', stage: 3, word: 'api_base_custom', level: YELLOW, run: checkApiBase },
  { id: 'worker-health', stage: 4, word: 'worker_unreachable', run: checkWorkerHealth },
  { id: 'worker-signature', stage: 4, word: 'worker_unreachable', run: checkWorkerSignature },
  { id: 'key-separation', stage: 4, word: 'key_separation_broken', run: checkKeySeparation },
  { id: 'resident', stage: 5, word: 'not_running', run: checkResident },
  { id: 'bridge-auth', stage: 5, word: 'bridge_auth_failed', run: checkBridgeAuth },
  { id: 'token', stage: 6, word: 'token_issue_failed', run: checkToken },
  { id: 'bot-info', stage: 6, word: 'line_api_error', run: checkBotInfo },
  { id: 'webhook-endpoint', stage: 6, word: 'webhook_url_mismatch', run: checkWebhookEndpoint },
  { id: 'webhook-test', stage: 6, word: 'webhook_test_failed', run: checkWebhookTest },
  { id: 'quota', stage: 6, word: 'push_quota_unknown', level: YELLOW, run: checkQuota },
  { id: 'owner', stage: 7, word: 'owner_missing', run: checkOwner },
  { id: 'first-reply', stage: 8, word: 'stage_incomplete', run: checkFirstReply },
  { id: 'mention-reply', stage: 9, word: 'stage_incomplete', run: checkMentionReply },
  { id: 'resident-steady', stage: 10, word: 'not_running', run: checkResidentSteady },
  { id: 'delivery-retry', stage: 10, word: 'delivery_retrying', level: YELLOW, run: checkDeliveryRetry },
]);

export const CHECK_IDS = Object.freeze(CHECKS.map((c) => c.id));

// 段 1 から stage までの確かめを順に流す。返りは { checks, counts }(spec/cli.md の doctor)。
export async function runDoctor(ctx, { stage = STAGE_COUNT } = {}) {
  if (!Number.isInteger(stage) || stage < 1 || stage > STAGE_COUNT) throw new TypeError('stage は 1 から 10 の整数です');
  const E = makeEnv(ctx, stage);
  const checks = [];
  for (const def of CHECKS) {
    if (def.stage > stage) continue;
    let result;
    try {
      result = await def.run(E);
    } catch (err) {
      result = { level: def.level ?? RED, reason: def.word, detail: `unexpected ${plainWord(err?.name, 'error')}` };
    }
    const next = result.reason ? (typeof result.next === 'string' ? result.next : E.next(result.reason)) : null;
    checks.push({
      id: def.id,
      stage: def.stage,
      level: result.level,
      reason: result.reason ?? null,
      detail: E.safe(result.detail),
      next: result.level === GREEN ? null : next,
    });
  }
  const counts = { green: 0, yellow: 0, red: 0 };
  for (const c of checks) counts[c.level] += 1;
  return { checks, counts };
}
