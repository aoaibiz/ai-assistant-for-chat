// 診断(parts/doctor.mjs と命令 doctor)の試験。外の相手は作り物の fetch と作り物の部品で差し替える。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../lib/cli.mjs';
import { createApp, useDefaultOverrides } from '../lib/parts/app.mjs';
import { CHECK_IDS, runDoctor } from '../lib/parts/doctor.mjs';
import { createStore } from '../lib/core/store.mjs';

const T0 = '2030-01-12T03:15:00.000Z';
const T0_MS = Date.parse(T0);
const OWNER = 'U' + 'a'.repeat(32);
const FAKE_TOKEN = ['fake', 'access', 'token', 'Z'.repeat(16)].join('_');
const FAKE_BRIDGE = ['fake', 'bridge', 'value', 'K'.repeat(12)].join('-');
const FAKE_CHANNEL = ['fake', 'channel', 'value', 'W'.repeat(12)].join('_');
const FAKE_JWT = ['eyJ' + 'h'.repeat(14), 'eyJ' + 'p'.repeat(14), 's'.repeat(24)].join('.');
const CLI_MD = readFileSync(new URL('../../spec/cli.md', import.meta.url), 'utf8');
const IS_WINDOWS = process.platform === 'win32';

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

function sink() {
  const chunks = [];
  return { write: (s) => chunks.push(String(s)), text: () => chunks.join('') };
}

function specTable() {
  const rows = [];
  for (const line of CLI_MD.split('\n')) {
    const m = /^\| (\d+) \| `([a-z-]+)` \|/.exec(line);
    if (m) rows.push({ stage: Number(m[1]), id: m[2], words: [...line.split('|').at(-2).matchAll(/`([a-z_]+)`/g)].map((x) => x[1]) });
  }
  return rows;
}

function dateHeader(offsetMs = 0) {
  return new Date(T0_MS + offsetMs).toUTCString();
}

function makeFetch(over = {}, log = []) {
  const table = {
    'GET https://api.line.me/v2/bot/info': () => new Response('{}', { status: 401, headers: { date: dateHeader() } }),
    'GET https://bridge.example.com/health': () => new Response('ok', { status: 200 }),
    'POST https://bridge.example.com/webhook': () => new Response('unauthorized', { status: 401 }),
    ...over,
  };
  const fn = async (url, init = {}) => {
    const key = `${init.method ?? 'GET'} ${url}`;
    log.push({ key, init });
    const h = table[key];
    if (!h) throw Object.assign(new Error(`no route ${key}`), { name: 'FetchError' });
    const v = await h(init);
    if (v instanceof Error) throw v;
    return v;
  };
  fn.log = log;
  return fn;
}

function reasonError(reason, detail = null, status = undefined) {
  return Object.assign(new Error(reason), { reason, detail, ...(status === undefined ? {} : { status }) });
}

function tokenFactory(over = {}, calls = []) {
  return () => ({
    async getAccessToken() {
      calls.push('getAccessToken');
      if (over.fail) throw over.fail;
      return FAKE_TOKEN;
    },
    async cacheState() {
      return { source: 'assertion', cached: false, expiresAt: null };
    },
  });
}

function lineFactory(over = {}, calls = []) {
  const call = async (name, fallback) => {
    calls.push(name);
    if (over[name] instanceof Error) throw over[name];
    return over[name] ?? fallback;
  };
  return () => ({
    botInfo: () => call('botInfo', { userId: OWNER, displayName: 'bot' }),
    getWebhookEndpoint: () => call('getWebhookEndpoint', { endpoint: 'https://bridge.example.com/webhook', active: true }),
    testWebhookEndpoint: () => call('testWebhookEndpoint', { success: true, statusCode: 200, reason: 'OK' }),
    quota: () => call('quota', { type: 'limited', value: 200 }),
  });
}

async function newHome(t) {
  const root = await mkdtemp(join(tmpdir(), 'aafc-doctor-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const home = join(root, 'home');
  const emptyParts = join(root, 'no-parts');
  await mkdir(emptyParts);
  const env = { AAFC_HOME: home, AAFC_TEST_MODE: '1', AAFC_NOW: T0 };
  assert.equal(await main(['init', '--test'], { env, stdout: sink(), stderr: sink() }), 0);
  const cfg = JSON.parse(await readFile(join(home, 'config.json'), 'utf8'));
  cfg.bridge.url = 'wss://bridge.example.com/bridge';
  cfg.line.channelId = '1234567890';
  cfg.line.assertionKid = 'kid-2030';
  await writeFile(join(home, 'config.json'), JSON.stringify(cfg, null, 2));
  await writeFile(join(home, 'secrets', 'bridge-shared-secret'), `${FAKE_BRIDGE}\n`, { mode: 0o600 });
  await mkdir(join(home, 'state'), { recursive: true });
  const status = {
    schema: 'aafc-status/1',
    pid: 4242,
    startedAt: new Date(T0_MS - 600000).toISOString(),
    updatedAt: new Date(T0_MS - 5000).toISOString(),
    stoppedAt: null,
    bridge: { state: 'connected', since: new Date(T0_MS - 590000).toISOString(), lastAuthOkAt: new Date(T0_MS - 590000).toISOString(), lastError: null },
  };
  await writeFile(join(home, 'state', 'status.json'), JSON.stringify(status));
  await writeFile(join(home, 'state', 'access.json'), JSON.stringify({ schema: 'aafc-access/1', rev: 1, owner: OWNER, users: [OWNER], groups: [], rooms: [], candidates: [] }));
  const row = { id: 'q-20300112-031000-aaaaaa', kind: 'answer', conversationId: OWNER, status: 'delivered', via: 'reply', at: T0, reason: null, mergedInto: null, recipients: null, usedPeople: [], mentionCount: 0 };
  const row2 = { ...row, id: 'q-20300112-031100-bbbbbb', mentionCount: 1 };
  await writeFile(join(home, 'state', 'deliveries.jsonl'), `${JSON.stringify(row)}\n${JSON.stringify(row2)}\n`);
  return { root, home, env, emptyParts, async setStatus(patch) {
    const cur = JSON.parse(await readFile(join(home, 'state', 'status.json'), 'utf8'));
    await writeFile(join(home, 'state', 'status.json'), JSON.stringify({ ...cur, ...patch }));
  }, async setConfig(fn) {
    const cur = JSON.parse(await readFile(join(home, 'config.json'), 'utf8'));
    fn(cur);
    await writeFile(join(home, 'config.json'), JSON.stringify(cur, null, 2));
  } };
}

async function doctor(h, argv = [], o = {}) {
  const restore = useDefaultOverrides({
    partsDir: h.emptyParts,
    ports: { fetchImpl: o.fetch ?? makeFetch() },
    factories: { token: o.token ?? tokenFactory(), lineClient: o.line ?? lineFactory() },
  });
  try {
    const stdout = sink();
    const stderr = sink();
    const code = await main(['doctor', ...argv], { env: { ...h.env, ...(o.env ?? {}) }, stdout, stderr });
    const out = stdout.text();
    const err = stderr.text();
    let json = null;
    if (argv.includes('--json')) json = JSON.parse(out.trim().split('\n').at(-1));
    return { code, out, err, json };
  } finally {
    restore();
  }
}

const find = (json, id) => json.checks.find((c) => c.id === id);

async function fingerprint(dir) {
  const out = [];
  async function walk(d, rel) {
    for (const name of (await readdir(d)).sort()) {
      const abs = join(d, name);
      const st = await stat(abs);
      const r = rel ? `${rel}/${name}` : name;
      if (st.isDirectory()) {
        out.push(`d ${r} ${(st.mode & 0o777).toString(8)}`);
        await walk(abs, r);
      } else {
        out.push(`f ${r} ${(st.mode & 0o777).toString(8)} ${createHash('sha256').update(await readFile(abs)).digest('hex')}`);
      }
    }
  }
  await walk(dir, '');
  return out.join('\n');
}

test('全部 緑: 終了コード 0・23 本・id と段は契約の表と同じ順', async (t) => {
  const h = await newHome(t);
  const r = await doctor(h, ['--json']);
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.command, 'doctor');
  assert.equal(r.json.stage, 10);
  assert.deepEqual(r.json.counts, { green: 23, yellow: 0, red: 0 });
  const table = specTable();
  assert.equal(table.length, 23);
  assert.deepEqual(r.json.checks.map((c) => [c.stage, c.id]), table.map((x) => [x.stage, x.id]));
  assert.deepEqual(CHECK_IDS, table.map((x) => x.id));
  for (const c of r.json.checks) {
    assert.deepEqual(Object.keys(c), ['id', 'stage', 'level', 'reason', 'detail', 'next']);
    assert.equal(c.level, 'green');
    assert.equal(c.reason, null);
    assert.equal(c.next, null);
  }
});

test('人向けの出力: 1 つの確かめに 1 行・最後に数え。赤と黄の下に 次: の行', async (t) => {
  const h = await newHome(t);
  const green = await doctor(h);
  assert.equal(green.code, 0);
  const lines = green.out.trimEnd().split('\n');
  assert.equal(lines.length, 24);
  assert.equal(lines[0], '[緑] node-version');
  assert.equal(lines.at(-1), '緑 23・黄 0・赤 0');
  assert.equal(green.err, '');

  await h.setConfig((c) => { c.line.apiBase = 'https://line-proxy.example.com'; });
  const fetch = makeFetch({ 'GET https://line-proxy.example.com/v2/bot/info': () => new Response('{}', { status: 401, headers: { date: dateHeader() } }) });
  const yellow = await doctor(h, [], { fetch });
  assert.equal(yellow.code, 0, '黄だけなら 0');
  assert.match(yellow.out, /\[黄\] api-base api_base_custom\n(?! {2}次:)/, '次の命令が無い語は 次: の行を出さない');
  assert.match(yellow.out, /緑 22・黄 1・赤 0/);

  await rm(join(h.home, 'state', 'status.json'));
  const red = await doctor(h);
  assert.equal(red.code, 10);
  assert.match(red.out, /\[赤\] resident not_running\n {2}次: .+\n/);
  assert.match(red.err, /診断に赤が在ります:/);
});

test('赤の --json は reason null・exit 10・最初の赤の next・doctor の鍵', async (t) => {
  const h = await newHome(t);
  await rm(join(h.home, 'secrets', 'assertion-private-key.pem'));
  await rm(join(h.home, 'state', 'status.json'));
  const r = await doctor(h, ['--json']);
  assert.equal(r.code, 10);
  const j = r.json;
  assert.equal(j.ok, false);
  assert.equal(j.reason, null);
  assert.equal(j.exit, 10);
  assert.equal(j.detail, null);
  const firstRed = j.checks.find((c) => c.level === 'red');
  assert.equal(firstRed.id, 'secrets');
  assert.equal(j.next, firstRed.next);
  assert.equal(firstRed.reason, 'secret_missing');
  assert.equal(j.counts.red, j.checks.filter((c) => c.level === 'red').length);
  assert.ok(j.stage === 10 && Array.isArray(j.checks));
});

test('--stage N は 1 から N までだけを確かめ、先の段の外へは出ない', async (t) => {
  const h = await newHome(t);
  const log = [];
  const calls = [];
  const one = await doctor(h, ['--stage', '1', '--json'], { fetch: makeFetch({}, log), token: tokenFactory({}, calls) });
  assert.deepEqual(one.json.checks.map((c) => c.id), ['node-version', 'network', 'clock']);
  assert.equal(one.json.stage, 1);
  assert.deepEqual(log.map((l) => l.key), ['GET https://api.line.me/v2/bot/info'], 'network と clock は 1 回の問い合わせを共有');
  assert.deepEqual(calls, []);

  const logs4 = [];
  const four = await doctor(h, ['--stage=4', '--json'], { fetch: makeFetch({}, logs4) });
  assert.deepEqual([...new Set(four.json.checks.map((c) => c.stage))], [1, 2, 3, 4]);
  assert.equal(four.json.checks.length, 11);
  assert.deepEqual(logs4.map((l) => l.key), ['GET https://api.line.me/v2/bot/info', 'GET https://bridge.example.com/health', 'POST https://bridge.example.com/webhook']);

  const table = specTable();
  for (let n = 1; n <= 10; n += 1) {
    const r = await doctor(h, ['--stage', String(n), '--json']);
    assert.deepEqual(r.json.checks.map((c) => c.id), table.filter((x) => x.stage <= n).map((x) => x.id), `stage ${n}`);
  }
});

test('--stage の値が違えば usage_invalid(2)', async (t) => {
  const h = await newHome(t);
  for (const bad of ['0', '11', 'x', '2.5', '-1']) {
    const r = await doctor(h, ['--stage', bad, '--json']);
    assert.equal(r.code, 2, bad);
    assert.equal(r.json.reason, 'usage_invalid', bad);
  }
  const extra = await doctor(h, ['stray', '--json']);
  assert.equal(extra.code, 2);
});

test('node-version: 下限(22.4.0)未満は赤 node_too_old', async (t) => {
  const h = await newHome(t);
  const app = createApp(h.home, { env: h.env, partsDir: h.emptyParts, stderr: sink(), ports: { fetchImpl: makeFetch() } });
  const ctx = await app.assemble({ lenient: true });
  for (const [v, level] of [['22.4.0', 'green'], ['22.23.4', 'green'], ['24.0.0', 'green'], ['22.3.9', 'red'], ['20.11.0', 'red'], ['abc', 'red']]) {
    ctx.nodeVersion = v;
    const r = await runDoctor(ctx, { stage: 1 });
    const c = r.checks.find((x) => x.id === 'node-version');
    assert.equal(c.level, level, v);
    if (level === 'red') assert.equal(c.reason, 'node_too_old');
  }
});

test('network と clock: つながらなければ赤 network_unreachable。時計が 120 秒を超えてずれたら赤 clock_skew', async (t) => {
  const h = await newHome(t);
  const down = await doctor(h, ['--stage', '1', '--json'], { fetch: makeFetch({ 'GET https://api.line.me/v2/bot/info': () => new TypeError('fetch failed') }) });
  assert.equal(down.code, 10);
  assert.equal(find(down.json, 'network').reason, 'network_unreachable');
  assert.equal(find(down.json, 'clock').level, 'red');

  const late = (ms) => makeFetch({ 'GET https://api.line.me/v2/bot/info': () => new Response('{}', { status: 401, headers: { date: dateHeader(ms) } }) });
  const ok = await doctor(h, ['--stage', '1', '--json'], { fetch: late(100000) });
  assert.equal(find(ok.json, 'clock').level, 'green');
  const skew = await doctor(h, ['--stage', '1', '--json'], { fetch: late(-300000) });
  assert.equal(skew.code, 10);
  assert.equal(find(skew.json, 'network').level, 'green');
  assert.equal(find(skew.json, 'clock').reason, 'clock_skew');
  const noDate = await doctor(h, ['--stage', '1', '--json'], { fetch: makeFetch({ 'GET https://api.line.me/v2/bot/info': () => new Response('{}', { status: 500 }) }) });
  assert.equal(find(noDate.json, 'network').level, 'green', '5xx でも つながっている');
});

test('home と secrets: 置き場が無い・config が無い・鍵が無い・鍵が壊れている', async (t) => {
  const h = await newHome(t);
  await rm(join(h.home, 'config.json'));
  let r = await doctor(h, ['--stage', '2', '--json']);
  assert.equal(find(r.json, 'home').reason, 'home_missing');

  const gone = { ...h, env: { ...h.env, AAFC_HOME: join(h.root, 'missing-home') } };
  r = await doctor(gone, ['--stage', '2', '--json']);
  assert.equal(r.code, 10);
  assert.equal(find(r.json, 'home').reason, 'home_missing');
  assert.equal(find(r.json, 'secrets').reason, 'secret_missing');
  assert.equal(find(r.json, 'secret-permissions').level, 'green', '調べる物が無ければ広い権限も無い');
  assert.equal(r.err.includes(h.root), false);

  const h2 = await newHome(t);
  await writeFile(join(h2.home, 'secrets', 'assertion-private-key.pem'), 'not a key\n', { mode: 0o600 });
  r = await doctor(h2, ['--stage', '2', '--json']);
  assert.equal(find(r.json, 'secrets').reason, 'secret_missing');
  assert.equal(find(r.json, 'secrets').detail, 'secrets/assertion-private-key.pem invalid');
  await writeFile(join(h2.home, 'secrets', 'bridge-shared-secret'), '\n', { mode: 0o600 });
  r = await doctor(h2, ['--stage', '2', '--json']);
  assert.equal(find(r.json, 'secrets').reason, 'secret_missing');
});

test('secret-permissions: 広い権限は赤 secret_permissions_open(POSIX)', async (t) => {
  const h = await newHome(t);
  const why = await cannotSetModes(h.home);
  if (why) return t.skip(why);
  let r = await doctor(h, ['--stage', '2', '--json']);
  assert.equal(find(r.json, 'secret-permissions').level, 'green');
  await chmod(join(h.home, 'secrets', 'bridge-shared-secret'), 0o644);
  r = await doctor(h, ['--stage', '2', '--json']);
  assert.equal(r.code, 10);
  assert.equal(find(r.json, 'secret-permissions').reason, 'secret_permissions_open');
  assert.match(find(r.json, 'secret-permissions').detail, /^secrets\/bridge-shared-secret mode=644$/);
  await chmod(join(h.home, 'secrets', 'bridge-shared-secret'), 0o600);
  await chmod(join(h.home, 'secrets'), 0o755);
  r = await doctor(h, ['--stage', '2', '--json']);
  assert.equal(find(r.json, 'secret-permissions').reason, 'secret_permissions_open');
  assert.match(find(r.json, 'secret-permissions').detail, /^secrets mode=755$/);
  await chmod(join(h.home, 'secrets'), 0o700);
});

test('Windows の置き場: 権限は OS の既定と出して緑', async (t) => {
  const h = await newHome(t);
  await chmod(join(h.home, 'secrets', 'bridge-shared-secret'), IS_WINDOWS ? 0o666 : 0o644);
  const app = createApp(h.home, { env: h.env, partsDir: h.emptyParts, stderr: sink(), ports: { fetchImpl: makeFetch() } });
  const ctx = await app.assemble({ lenient: true });
  ctx.store = createStore(h.home, { platform: 'win32' });
  const r = await runDoctor(ctx, { stage: 2 });
  const c = r.checks.find((x) => x.id === 'secret-permissions');
  assert.equal(c.level, 'green');
  assert.equal(c.detail, '権限は OS の既定');
});

test('config: 形が違う・要る値が無い時は赤 config_invalid。公式でない apiBase は黄', async (t) => {
  const h = await newHome(t);
  await h.setConfig((c) => { c.line.assertionKid = null; });
  let r = await doctor(h, ['--stage', '3', '--json']);
  assert.equal(find(r.json, 'config').reason, 'config_invalid');
  assert.equal(find(r.json, 'config').detail, 'line.assertionKid required');
  await writeFile(join(h.home, 'config.json'), '{ "schema": "aafc-config/1", "handoff": { "waitLimitMs": "x" } }');
  r = await doctor(h, ['--stage', '3', '--json']);
  assert.equal(r.code, 10);
  assert.equal(find(r.json, 'config').reason, 'config_invalid');
  assert.equal(find(r.json, 'api-base').level, 'green');
  await writeFile(join(h.home, 'config.json'), '{ not json');
  r = await doctor(h, ['--stage', '3', '--json']);
  assert.equal(find(r.json, 'config').reason, 'config_invalid');
  assert.equal(find(r.json, 'config').detail, 'config.json unreadable');
});

test('worker-health と worker-signature: 200 と ok の本文・署名なしは 401 でなければ赤', async (t) => {
  const h = await newHome(t);
  const log = [];
  let r = await doctor(h, ['--stage', '4', '--json'], { fetch: makeFetch({}, log) });
  assert.equal(r.code, 0);
  const sig = log.find((l) => l.key === 'POST https://bridge.example.com/webhook');
  assert.equal(Object.keys(sig.init.headers).some((k) => /signature|authorization/i.test(k)), false, '署名も鍵も付けない');
  assert.ok(sig.init.headers['user-agent']);
  assert.ok(log.every((l) => l.init.signal), '時間切れの signal を付ける');

  r = await doctor(h, ['--stage', '4', '--json'], { fetch: makeFetch({ 'GET https://bridge.example.com/health': () => new Response('down', { status: 200 }) }) });
  assert.equal(find(r.json, 'worker-health').reason, 'worker_unreachable');
  assert.equal(find(r.json, 'worker-health').detail, 'health_body_unexpected');
  r = await doctor(h, ['--stage', '4', '--json'], { fetch: makeFetch({ 'GET https://bridge.example.com/health': () => new Response('ok', { status: 503 }) }) });
  assert.equal(find(r.json, 'worker-health').detail, 'status=503');
  r = await doctor(h, ['--stage', '4', '--json'], { fetch: makeFetch({ 'POST https://bridge.example.com/webhook': () => new Response('{}', { status: 200 }) }) });
  assert.equal(find(r.json, 'worker-signature').reason, 'worker_unreachable');
  assert.match(find(r.json, 'worker-signature').detail, /unsigned_request_accepted/);
  r = await doctor(h, ['--stage', '4', '--json'], { fetch: makeFetch({ 'POST https://bridge.example.com/webhook': () => new Response('x', { status: 403 }) }) });
  assert.equal(find(r.json, 'worker-signature').level, 'red');
  r = await doctor(h, ['--stage', '4', '--json'], { fetch: makeFetch({ 'GET https://bridge.example.com/health': () => new TypeError('fetch failed') }) });
  assert.equal(find(r.json, 'worker-health').reason, 'worker_unreachable');
  assert.equal(find(r.json, 'worker-signature').level, 'green');

  await h.setConfig((c) => { c.bridge.url = 'ws://bridge.example.com:8787/bridge'; });
  const plain = [];
  await doctor(h, ['--stage', '4', '--json'], { fetch: makeFetch({ 'GET http://bridge.example.com:8787/health': () => new Response('ok'), 'POST http://bridge.example.com:8787/webhook': () => new Response('', { status: 401 }) }, plain) });
  assert.deepEqual(plain.map((l) => l.key), ['GET https://api.line.me/v2/bot/info', 'GET http://bridge.example.com:8787/health', 'POST http://bridge.example.com:8787/webhook']);
});

test('key-separation: チャネルシークレットが環境・置き場・設定に在れば赤 key_separation_broken', async (t) => {
  const h = await newHome(t);
  let r = await doctor(h, ['--stage', '4', '--json']);
  assert.equal(find(r.json, 'key-separation').level, 'green');
  r = await doctor(h, ['--stage', '4', '--json'], { env: { LINE_CHANNEL_SECRET: FAKE_CHANNEL } });
  assert.equal(find(r.json, 'key-separation').reason, 'key_separation_broken');
  assert.equal(find(r.json, 'key-separation').detail, 'env LINE_CHANNEL_SECRET');
  assert.equal(r.out.includes(FAKE_CHANNEL), false);

  await writeFile(join(h.home, 'secrets', 'line-channel-secret'), `${FAKE_CHANNEL}\n`, { mode: 0o600 });
  r = await doctor(h, ['--stage', '4', '--json']);
  assert.equal(find(r.json, 'key-separation').reason, 'key_separation_broken');
  assert.equal(r.out.includes(FAKE_CHANNEL), false);
  await rm(join(h.home, 'secrets', 'line-channel-secret'));

  await h.setConfig((c) => { c.line.channelSecret = FAKE_CHANNEL; });
  r = await doctor(h, ['--stage', '4', '--json']);
  assert.equal(find(r.json, 'key-separation').detail, 'config.json');
  assert.equal(r.out.includes(FAKE_CHANNEL), false);
});

test('resident と bridge-auth: 状態の記録が無い・古い・止まっている・橋が繋がっていない', async (t) => {
  const h = await newHome(t);
  let r = await doctor(h, ['--stage', '5', '--json']);
  assert.equal(r.code, 0);

  await h.setStatus({ updatedAt: new Date(T0_MS - 91000).toISOString() });
  r = await doctor(h, ['--stage', '5', '--json']);
  assert.equal(find(r.json, 'resident').reason, 'not_running');
  assert.equal(find(r.json, 'resident').detail, 'status_stale');
  assert.equal(find(r.json, 'bridge-auth').reason, 'bridge_unreachable');
  assert.equal(find(r.json, 'bridge-auth').detail, 'not_running');

  await h.setStatus({ updatedAt: new Date(T0_MS - 89000).toISOString() });
  r = await doctor(h, ['--stage', '5', '--json']);
  assert.equal(find(r.json, 'resident').level, 'green');

  await h.setStatus({ stoppedAt: new Date(T0_MS - 1000).toISOString() });
  r = await doctor(h, ['--stage', '5', '--json']);
  assert.equal(find(r.json, 'resident').detail, 'stopped');

  await h.setStatus({ stoppedAt: null, bridge: { state: 'authenticating', since: T0, lastAuthOkAt: null, lastError: 'bridge_auth_failed' } });
  r = await doctor(h, ['--stage', '5', '--json']);
  assert.equal(find(r.json, 'resident').level, 'green');
  assert.equal(find(r.json, 'bridge-auth').reason, 'bridge_auth_failed');

  await h.setStatus({ bridge: { state: 'waiting', since: T0, lastAuthOkAt: null, lastError: 'bridge_unreachable' } });
  r = await doctor(h, ['--stage', '5', '--json']);
  assert.equal(find(r.json, 'bridge-auth').reason, 'bridge_unreachable');

  await rm(join(h.home, 'state', 'status.json'));
  r = await doctor(h, ['--stage', '5', '--json']);
  assert.equal(find(r.json, 'resident').detail, 'status_missing');
  await writeFile(join(h.home, 'state', 'status.json'), '{ broken');
  r = await doctor(h, ['--stage', '5', '--json']);
  assert.equal(find(r.json, 'resident').reason, 'not_running');
});

test('段 6: token が取れなければ後ろの確かめは 自分の語と token_check_failed の detail。quota は黄', async (t) => {
  const h = await newHome(t);
  const calls = [];
  const r = await doctor(h, ['--stage', '6', '--json'], { token: tokenFactory({ fail: reasonError('token_issue_failed', 'kid_unknown') }), line: lineFactory({}, calls) });
  assert.equal(r.code, 10);
  assert.equal(find(r.json, 'token').reason, 'token_issue_failed');
  const own = { 'bot-info': 'line_api_error', 'webhook-endpoint': 'webhook_url_mismatch', 'webhook-test': 'webhook_test_failed' };
  for (const [id, word] of Object.entries(own)) {
    assert.equal(find(r.json, id).reason, word, id);
    assert.equal(find(r.json, id).detail, 'token_check_failed', id);
  }
  assert.equal(find(r.json, 'quota').level, 'yellow');
  assert.equal(find(r.json, 'quota').reason, 'push_quota_unknown');
  assert.deepEqual(calls, [], '落ちた token で LINE の API を呼ばない');
});

test('段 6: 各 API の失敗は自分の語。URL の食い違い・検証の失敗・上限の読めなさ', async (t) => {
  const h = await newHome(t);
  let r = await doctor(h, ['--stage', '6', '--json'], { line: lineFactory({ botInfo: reasonError('line_api_error', 'http', 401) }) });
  assert.equal(find(r.json, 'bot-info').reason, 'line_api_error');
  assert.match(find(r.json, 'bot-info').detail, /status=401/);
  assert.equal(find(r.json, 'token').level, 'green');

  r = await doctor(h, ['--stage', '6', '--json'], { line: lineFactory({ getWebhookEndpoint: { endpoint: 'https://other.example.com/webhook', active: true } }) });
  assert.equal(find(r.json, 'webhook-endpoint').reason, 'webhook_url_mismatch');
  assert.equal(r.out.includes('other.example.com'), false, '食い違いの URL は出さない');
  r = await doctor(h, ['--stage', '6', '--json'], { line: lineFactory({ getWebhookEndpoint: { endpoint: 'https://bridge.example.com/webhook', active: false } }) });
  assert.equal(r.code, 10, 'LINE の側で利用が切なら赤');
  assert.equal(find(r.json, 'webhook-endpoint').level, 'red');
  assert.equal(find(r.json, 'webhook-endpoint').reason, 'webhook_inactive');
  assert.equal(find(r.json, 'webhook-endpoint').detail, 'active=false');
  assert.equal(find(r.json, 'webhook-endpoint').next, 'node host/bin/aafc.mjs doctor --stage 6');
  r = await doctor(h, ['--stage', '6', '--json'], { line: lineFactory({ getWebhookEndpoint: { endpoint: 'https://bridge.example.com/webhook', active: true } }) });
  assert.equal(find(r.json, 'webhook-endpoint').level, 'green');

  r = await doctor(h, ['--stage', '6', '--json'], { line: lineFactory({ testWebhookEndpoint: { success: false, statusCode: 404, reason: 'COULD_NOT_CONNECT' } }) });
  assert.equal(find(r.json, 'webhook-test').reason, 'webhook_test_failed');
  assert.equal(find(r.json, 'webhook-test').detail, 'statusCode=404 reason=COULD_NOT_CONNECT');

  r = await doctor(h, ['--stage', '6', '--json'], { line: lineFactory({ quota: reasonError('line_api_error') }) });
  assert.equal(r.code, 0, '上限が読めないのは黄');
  assert.equal(find(r.json, 'quota').level, 'yellow');
  assert.equal(find(r.json, 'quota').reason, 'push_quota_unknown');
});

test('owner と段 8・9: 持ち主・配達の記録(最後の行が正)', async (t) => {
  const h = await newHome(t);
  await writeFile(join(h.home, 'state', 'access.json'), JSON.stringify({ schema: 'aafc-access/1', rev: 2, owner: null, users: [], groups: [], rooms: [], candidates: [] }));
  await writeFile(join(h.home, 'state', 'deliveries.jsonl'), `${JSON.stringify({ id: 'q-20300112-031000-aaaaaa', status: 'waiting', via: null, mentionCount: 0 })}\nbroken line\n`);
  let r = await doctor(h, ['--json']);
  assert.equal(find(r.json, 'owner').reason, 'owner_missing');
  assert.equal(find(r.json, 'first-reply').reason, 'stage_incomplete');
  assert.equal(find(r.json, 'mention-reply').reason, 'stage_incomplete');

  const rows = [
    { id: 'q-20300112-031000-aaaaaa', status: 'waiting', via: null, mentionCount: 0 },
    { id: 'q-20300112-031000-aaaaaa', status: 'delivered', via: 'reply', mentionCount: 0 },
  ];
  await writeFile(join(h.home, 'state', 'deliveries.jsonl'), `${rows.map((x) => JSON.stringify(x)).join('\n')}\n`);
  r = await doctor(h, ['--json']);
  assert.equal(find(r.json, 'first-reply').level, 'green');
  assert.equal(find(r.json, 'mention-reply').level, 'red');
  rows.push({ id: 'q-20300112-031000-aaaaaa', status: 'delivered', via: 'push', mentionCount: 2 });
  await writeFile(join(h.home, 'state', 'deliveries.jsonl'), `${rows.map((x) => JSON.stringify(x)).join('\n')}\n`);
  r = await doctor(h, ['--json']);
  assert.equal(find(r.json, 'first-reply').level, 'red', '最後の行が正: reply でなくなった');
  assert.equal(find(r.json, 'mention-reply').level, 'green');
});

test('delivery-retry: 届け直し中の答えが在れば黄(delivery_retrying・数と最古の時刻)。確定した答えは数えない・無ければ緑', async (t) => {
  const h = await newHome(t);
  let r = await doctor(h, ['--json']);
  assert.equal(find(r.json, 'delivery-retry').level, 'green');
  const row = (id, status, at, reason = null) => ({ id, kind: 'answer', conversationId: null, status, via: null, at, reason, mergedInto: null, recipients: null, usedPeople: [], mentionCount: 0, retryKey: null });
  const rows = [
    row('q-20300112-031500-aaaaaa', 'retrying', '2030-01-12T03:00:00.000Z', 'store_error'),
    row('q-20300112-031501-bbbbbb', 'retrying', '2030-01-12T02:00:00.000Z', 'internal_error'),
    row('q-20300112-031501-bbbbbb', 'delivered', '2030-01-12T02:30:00.000Z'),
  ];
  await writeFile(join(h.home, 'state', 'deliveries.jsonl'), `${rows.map((x) => JSON.stringify(x)).join('\n')}\n`);
  r = await doctor(h, ['--json']);
  const item = find(r.json, 'delivery-retry');
  assert.equal(item.level, 'yellow');
  assert.equal(item.reason, 'delivery_retrying');
  assert.equal(item.detail, 'count=1 oldest=2030-01-12T03:00:00.000Z');
  assert.equal(item.next, 'node host/bin/aafc.mjs status');
});

test('resident-steady: 始まりが最後の止まりより後で、橋が connected', async (t) => {
  const h = await newHome(t);
  let r = await doctor(h, ['--json']);
  assert.equal(find(r.json, 'resident-steady').level, 'green');
  await h.setStatus({ stoppedAt: new Date(T0_MS - 300000).toISOString() });
  r = await doctor(h, ['--json']);
  assert.equal(find(r.json, 'resident-steady').detail, 'stopped_after_start');
  await h.setStatus({ stoppedAt: new Date(T0_MS - 700000).toISOString(), bridge: { state: 'waiting', since: T0, lastAuthOkAt: null, lastError: null } });
  r = await doctor(h, ['--json']);
  assert.equal(find(r.json, 'resident-steady').reason, 'not_running');
  assert.equal(find(r.json, 'resident-steady').detail, 'bridge=waiting');
});

test('値を出さない: 理由の detail に token・橋の鍵・JWT が在っても、標準出力・標準エラー・JSON のどこにも出ない', async (t) => {
  const h = await newHome(t);
  const evil = `${FAKE_TOKEN} ${FAKE_BRIDGE} Bearer ${FAKE_TOKEN} ${FAKE_JWT} ${h.home}/secrets`;
  const token = tokenFactory({ fail: reasonError('token_issue_failed', evil) });
  const line = lineFactory({ botInfo: reasonError('line_api_error', evil, 400), quota: reasonError('line_api_error', evil) });
  const pem = await readFile(join(h.home, 'secrets', 'assertion-private-key.pem'), 'utf8');
  const pemBody = pem.split('\n').filter((l) => l && !l.startsWith('-----'));
  const bridgeSecret = (await readFile(join(h.home, 'secrets', 'bridge-shared-secret'), 'utf8')).trim();
  assert.equal(bridgeSecret, FAKE_BRIDGE);
  for (const argv of [[], ['--json']]) {
    const r = await doctor(h, argv, { token, line, env: { LINE_CHANNEL_ACCESS_TOKEN: FAKE_TOKEN } });
    const all = r.out + r.err;
    for (const v of [FAKE_TOKEN, FAKE_BRIDGE, FAKE_JWT, h.home, 'PRIVATE KEY', ...pemBody]) assert.equal(all.includes(v), false, `${argv.join(' ')} に ${v.slice(0, 8)} が出た`);
    if (argv.includes('--json')) assert.ok(all.includes('[伏せた値]'), '伏せた印が在る');
  }
  const json = (await doctor(h, ['--json'], { token, line })).json;
  assert.ok(find(json, 'token').detail.length <= 200);
});

test('値を出さない(部品の層): runDoctor の返りに、登録した値と JWT が残らない。投げた物の message も出ない', async (t) => {
  const h = await newHome(t);
  const evil = `${FAKE_TOKEN}|${FAKE_BRIDGE}|${FAKE_JWT}`;
  const app = createApp(h.home, {
    env: h.env,
    partsDir: h.emptyParts,
    stderr: sink(),
    ports: { fetchImpl: makeFetch() },
    factories: {
      token: tokenFactory({ fail: reasonError('token_issue_failed', evil) }),
      lineClient: lineFactory({ quota: Object.assign(new TypeError(`msg ${FAKE_TOKEN}`), { name: 'TypeError' }) }),
    },
  });
  const ctx = await app.assemble({ lenient: true });
  ctx.log.addSecret(FAKE_TOKEN);
  const r = await runDoctor(ctx, { stage: 10 });
  const text = JSON.stringify(r);
  for (const v of [FAKE_TOKEN, FAKE_BRIDGE, FAKE_JWT]) assert.equal(text.includes(v), false);
  assert.match(find({ checks: r.checks }, 'token').detail, /\[伏せた値\]/);
  assert.ok(r.checks.every((c) => c.detail === null || c.detail.length <= 200));

  ctx.store = { ...ctx.store, checkSecretMode: async () => { throw new Error(`oops ${FAKE_TOKEN}`); } };
  const r2 = await runDoctor(ctx, { stage: 2 });
  const c = r2.checks.find((x) => x.id === 'secret-permissions');
  assert.equal(c.level, 'red');
  assert.equal(c.reason, 'secret_permissions_open');
  assert.equal(c.detail, 'unexpected Error');
  assert.equal(JSON.stringify(r2).includes(FAKE_TOKEN), false);
});

test('診断は読むだけ: 置き場の中は 1 byte も変わらず、錠も作らない', async (t) => {
  const h = await newHome(t);
  const before = await fingerprint(h.home);
  await doctor(h, ['--json']);
  await doctor(h, ['--stage', '3']);
  assert.equal(await fingerprint(h.home), before);
});

test('赤と黄の語は契約の表の中だけ。どの next も reasons.json の値', async (t) => {
  const h = await newHome(t);
  await rm(join(h.home, 'state', 'status.json'));
  await rm(join(h.home, 'state', 'access.json'));
  await writeFile(join(h.home, 'state', 'deliveries.jsonl'), '');
  const r = await doctor(h, ['--json'], { token: tokenFactory({ fail: reasonError('token_issue_failed') }), line: lineFactory({ quota: reasonError('line_api_error') }) });
  const table = new Map(specTable().map((x) => [x.id, x.words]));
  const reasons = JSON.parse(readFileSync(new URL('../../spec/reasons.json', import.meta.url), 'utf8'));
  const words = new Map((reasons.reasons ?? reasons).map((w) => [w.word, w]));
  for (const c of r.json.checks) {
    if (c.level === 'green') continue;
    assert.ok(table.get(c.id).includes(c.reason), `${c.id} の語 ${c.reason}`);
    assert.equal(c.next, words.get(c.reason).next, c.id);
  }
});

test('段 3 の config は橋の宛先なしで緑。段 4 は橋の宛先なしで赤(次は init --bridge-url)・書いた後で緑。段を省くと今までどおり要る', async (t) => {
  const h = await newHome(t);
  await h.setConfig((c) => { c.bridge.url = null; });
  const s3 = await doctor(h, ['--stage', '3', '--json']);
  assert.equal(s3.code, 0, '段 3 は段 3 までの値だけで緑');
  assert.equal(find(s3.json, 'config').level, 'green');
  assert.equal(s3.json.checks.length, 8);

  const s4 = await doctor(h, ['--stage', '4', '--json']);
  assert.equal(s4.code, 10);
  const c4 = find(s4.json, 'config');
  assert.equal(c4.level, 'red');
  assert.equal(c4.reason, 'config_invalid');
  assert.equal(c4.detail, 'bridge.url required');
  assert.equal(c4.next, 'node host/bin/aafc.mjs init --bridge-url <受け取り役の URL>');
  assert.equal(find(s4.json, 'worker-health').level, 'red');
  const human = await doctor(h, ['--stage', '4']);
  assert.match(human.out, /\[赤\] config config_invalid\n {2}次: node host\/bin\/aafc\.mjs init --bridge-url <受け取り役の URL>\n/);

  const all = await doctor(h, ['--json']);
  assert.equal(all.code, 10, '段を省いた診断は今までどおり橋の宛先を要る');
  assert.equal(find(all.json, 'config').detail, 'bridge.url required');

  // ほかの値も欠ける時は、今までどおりの並びと reasons.json の次
  await h.setConfig((c) => { c.line.assertionKid = null; });
  const both = await doctor(h, ['--stage', '4', '--json']);
  assert.equal(find(both.json, 'config').detail, 'bridge.url line.assertionKid required');
  assert.equal(find(both.json, 'config').next, 'node host/bin/aafc.mjs doctor --stage 3');
  const both3 = await doctor(h, ['--stage', '3', '--json']);
  assert.equal(find(both3.json, 'config').detail, 'line.assertionKid required');
  await h.setConfig((c) => { c.line.assertionKid = 'kid-2030'; });

  // 置く道具が出した URL を、入れる紙の段 4 の命令のとおりに書く
  const out = sink();
  assert.equal(await main(['init', '--bridge-url', 'https://bridge.example.com'], { env: h.env, stdout: out, stderr: sink() }), 0);
  assert.match(out.text(), /橋の宛先: wss:\/\/bridge\.example\.com\/bridge\(書いた\)\n/);
  const after = await doctor(h, ['--stage', '4', '--json']);
  assert.equal(after.code, 0);
  for (const id of ['config', 'worker-health', 'worker-signature', 'key-separation']) assert.equal(find(after.json, id).level, 'green', id);
});

test('AAFC_LINE_API_BASE: 置き場が無い段 1 から、網と時計の確かめがその頭を読む。無ければ公式の頭。形が違えば api_base_missing', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'aafc-doctor-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const home = join(root, 'not-yet');
  const h = { home, env: { AAFC_HOME: home }, emptyParts: root };
  const nowDate = () => new Date().toUTCString();
  const simBase = ['http:', '', `${['127', '0', '0', '1'].join('.')}:9`].join('/');
  const log = [];
  const fetch = makeFetch({
    [`GET ${simBase}/v2/bot/info`]: () => new Response('{}', { status: 401, headers: { date: nowDate() } }),
  }, log);
  const sim = await doctor(h, ['--stage', '1', '--json'], { fetch, env: { AAFC_LINE_API_BASE: simBase } });
  assert.equal(find(sim.json, 'network').level, 'green');
  assert.equal(find(sim.json, 'clock').level, 'green');
  assert.deepEqual(log.map((l) => l.key), [`GET ${simBase}/v2/bot/info`]);

  const log2 = [];
  const official = await doctor(h, ['--stage', '1', '--json'], {
    fetch: makeFetch({ 'GET https://api.line.me/v2/bot/info': () => new Response('{}', { status: 401, headers: { date: nowDate() } }) }, log2),
  });
  assert.equal(find(official.json, 'network').level, 'green');
  assert.deepEqual(log2.map((l) => l.key), ['GET https://api.line.me/v2/bot/info'], '環境の変数が無ければ公式の頭');

  const bad = await doctor(h, ['--stage', '1', '--json'], { fetch: makeFetch({}, []), env: { AAFC_LINE_API_BASE: `${simBase}/path` } });
  assert.equal(find(bad.json, 'network').level, 'red');
  assert.equal(find(bad.json, 'network').detail, 'api_base_missing');
});

test('AAFC_LINE_API_BASE: 設定が在っても先に効き、段 3 は黄 api_base_custom。命令の部品の LINE の口もその頭を使う', async (t) => {
  const h = await newHome(t);
  const simBase = ['http:', '', `${['127', '0', '0', '1'].join('.')}:9`].join('/');
  const fetch = makeFetch({ [`GET ${simBase}/v2/bot/info`]: () => new Response('{}', { status: 401, headers: { date: dateHeader() } }) });
  const r = await doctor(h, ['--stage', '3', '--json'], { fetch, env: { AAFC_LINE_API_BASE: simBase } });
  assert.equal(r.code, 0);
  assert.equal(find(r.json, 'network').level, 'green');
  assert.equal(find(r.json, 'api-base').reason, 'api_base_custom');
  const app = createApp(h.home, { env: { ...h.env, AAFC_LINE_API_BASE: simBase }, stderr: sink(), partsDir: h.emptyParts });
  const ctx = await app.assemble({ lenient: true });
  assert.equal(ctx.config.line.apiBase, simBase);
  const strict = createApp(h.home, { env: { ...h.env, AAFC_LINE_API_BASE: ['ftp:', '', 'x'].join('/') }, stderr: sink(), partsDir: h.emptyParts });
  await assert.rejects(() => strict.assemble(), (err) => err.reason === 'config_invalid' && err.detail === 'AAFC_LINE_API_BASE pattern');
});
