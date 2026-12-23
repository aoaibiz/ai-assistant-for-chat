import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readdir, readFile, realpath, rm, utimes, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createStore } from '../lib/core/store.mjs';
import { createClock } from '../lib/core/clock.mjs';
import { createLog } from '../lib/core/log.mjs';
import { createSchema } from '../lib/core/schema.mjs';
import * as reasons from '../lib/core/reasons.mjs';
import * as hmac from '../lib/core/hmac.mjs';
import { mergeConfig } from '../lib/core/config.mjs';
import { createContext, createContextEngine, providerEnv } from '../lib/parts/context.mjs';

const GROUP_A = 'C' + 'a'.repeat(32);
const GROUP_B = 'C' + 'b'.repeat(32);
const USER_A = 'U' + 'a'.repeat(32);
const ROOM_A = 'R' + 'c'.repeat(32);
const NOW = '2030-01-12T03:15:00.000Z';
const NAME = '週末の予定';
const CONV_A = { type: 'group', id: GROUP_A, name: NAME };
const CONV_B = { type: 'group', id: GROUP_B, name: '発注の連絡' };
const CONTRACT = 'context-provider/1';
const TRICKY = `記号 "引用" 'single' \\ / { } {{x}} <tag> & % $ \u0000 改行\n2 行目\r\nタブ\t 絵文字 🍎👨‍👩‍👧 終わり`;
const FAKE_SECRETS = {
  LINE_CHANNEL_SECRET: ['fake', 'channel', 'secret', 'A'.repeat(10)].join('_'),
  BRIDGE_SHARED_SECRET: ['fake', 'bridge', 'secret', 'B'.repeat(10)].join('_'),
  AAFC_ACCESS_TOKEN: ['fake', 'access', 'token', 'C'.repeat(10)].join('_'),
  MY_API_KEY: ['fake', 'api', 'key', 'D'.repeat(10)].join('_'),
  AWS_SECRET_ACCESS_KEY: ['fake', 'aws', 'key', 'E'.repeat(10)].join('_'),
  GITHUB_TOKEN: ['fake', 'git', 'token', 'F'.repeat(10)].join('_'),
};
// 鍵ではないが、起こした命令へ渡してはいけない変数(名前だけで確かめる)。
const FAKE_HOME = ['', 'home', 'someone'].join('/');
const THE_HOME = ['', 'the', 'home'].join('/');
const WIN_BIN = ['C:', 'bin'].join('\\');
const WIN_ROOT = ['C:', 'Windows'].join('\\');
const WIN_USER = ['C:', 'Users', 'x'].join('\\');
const NOT_PASSED = { AAFC_NOW: '2030-01-01T00:00:00Z', AAFC_TEST_MODE: '1', NODE_OPTIONS: '--no-warnings' };

const made = [];
after(async () => {
  for (const dir of made) await rm(dir, { recursive: true, force: true });
});

async function tmp(prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  made.push(dir);
  return dir;
}

function sink() {
  const chunks = [];
  return { write: (s) => chunks.push(String(s)), text: () => chunks.join('') };
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

const okResponse = (extra = {}) => ({
  contract: CONTRACT, status: 'ok', matchedBy: 'name-exact', source: 'fixture', fetchedAt: '2030-01-12T03:00:00.000Z', text: '履歴の本文', ...extra,
});
const unavailableResponse = (reasonCode, extra = {}) => ({
  contract: CONTRACT, status: 'unavailable', matchedBy: 'none', source: null, fetchedAt: null, text: '', reasonCode, ...extra,
});

// 子の process を作らない作り物の spawn。子は標準入力に受けた物を覚え、返りは reply で書く。
function fakeSpawn(onSpawn) {
  const calls = [];
  const impl = (file, args, options) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stdin = new PassThrough();
    child.stdinData = '';
    child.stdin.on('data', (d) => { child.stdinData += d; });
    child.killed = false;
    child.kill = (signal) => { child.killed = true; child.killSignal = signal; return true; };
    calls.push({ file, args, options, child });
    onSpawn?.(child, { file, args, options });
    return child;
  };
  impl.calls = calls;
  return impl;
}

function reply(child, payload, code = 0) {
  setImmediate(() => {
    child.stdout.once('end', () => child.emit('close', code, null));
    child.stdout.end(typeof payload === 'string' || Buffer.isBuffer(payload) ? payload : JSON.stringify(payload));
  });
}

const okFake = (extra = {}) => fakeSpawn((child) => reply(child, okResponse(extra)));

// 本物の子の process になる provider。body は request(頼み)と respond(返りを書く)を使える。
async function scriptProvider(dir, name, body, extraArgs = []) {
  const file = join(dir, `${name}.mjs`);
  const source = [
    "import { writeFileSync } from 'node:fs';",
    'const chunks = [];',
    'for await (const c of process.stdin) chunks.push(c);',
    "const raw = Buffer.concat(chunks).toString('utf8');",
    'const request = JSON.parse(raw);',
    'const respond = (o) => process.stdout.write(JSON.stringify(o));',
    'const capture = process.argv[2];',
    'if (capture) writeFileSync(capture, JSON.stringify({ raw, env: process.env, cwd: process.cwd(), argv: process.argv.slice(2), pid: process.pid }));',
    body,
  ].join('\n');
  await writeFile(file, source);
  return [process.execPath, file, ...extraArgs];
}

async function setup({ context = {}, spawnImpl = spawn, env, storeOptions } = {}) {
  const home = await tmp('aafc-ctx-');
  await writeFile(join(home, '.test-home'), '');
  const clockEnv = { AAFC_TEST_MODE: '1', AAFC_NOW: NOW };
  const store = createStore(home, storeOptions);
  const clock = createClock({ home, env: clockEnv });
  const schema = createSchema();
  const diagOut = sink();
  const log = createLog({ store, clock, schema, stderr: diagOut, home });
  const config = deepFreeze(mergeConfig({ context }));
  const ctx = {
    home, config, store, clock, log, reasons, schema, hmac, ports: { spawnImpl },
    env: env ?? { PATH: process.env.PATH ?? '', HOME: FAKE_HOME },
  };
  return { home, store, clock, clockEnv, schema, diagOut, ctx, part: createContext(ctx), engine: createContextEngine(ctx) };
}

async function eventRows(store) {
  const rows = [];
  for (const name of await store.list('state/log')) rows.push(...(await store.readJsonl(`state/log/${name}`)).rows);
  return rows;
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitDead(pid, ms = 3000) {
  const until = Date.now() + ms;
  while (alive(pid) && Date.now() < until) await new Promise((r) => setTimeout(r, 25));
  return !alive(pid);
}

const readJsonFile = async (path) => JSON.parse(await readFile(path, 'utf8'));

test('読み込んだ部品の場所と sha256 を出す(壊した写しを読んだかを照らすため)', (t) => {
  const path = fileURLToPath(new URL('../lib/parts/context.mjs', import.meta.url));
  t.diagnostic(`loaded ${path} sha256=${createHash('sha256').update(readFileSync(path)).digest('hex')}`);
  assert.ok(existsSync(path));
});

// ---- 口の形(spec/cli.md 付録 A.2) ----

test('部品の口: 名前と引数の数が、付録 A.2 の context の行と同じ', async () => {
  const md = readFileSync(new URL('../../spec/cli.md', import.meta.url), 'utf8');
  const block = md.slice(md.indexOf('**context**(`createContext(ctx)`)'), md.indexOf('**people**(`createPeople(ctx)`'));
  const rows = [...block.matchAll(/^\| `([A-Za-z]+)\(([^)]*)\)` \|/gm)].map((m) => ({ name: m[1], arity: m[2].split(',').filter((s) => s.trim() !== '').length }));
  assert.deepEqual(rows.map((r) => r.name), ['fetchFor', 'get', 'excerptFor', 'isStale']);
  const { part } = await setup();
  assert.deepEqual(Object.keys(part).sort(), rows.map((r) => r.name).sort());
  for (const row of rows) {
    assert.equal(typeof part[row.name], 'function');
    assert.equal(part[row.name].length, row.arity, row.name);
  }
  assert.ok(Object.isFrozen(part));
});

test('工場の関数と呼び出しの中で ctx.parts を読まない', async () => {
  const touched = [];
  const parts = new Proxy({}, { get: (_t, key) => { touched.push(String(key)); return undefined; }, has: (_t, key) => { touched.push(String(key)); return false; } });
  const s = await setup({ context: { command: ['x'] }, spawnImpl: okFake() });
  const part = createContext({ ...s.ctx, parts });
  await part.fetchFor(CONV_A, 'join');
  await part.get(GROUP_A);
  await part.excerptFor(GROUP_A);
  await part.isStale(GROUP_A);
  assert.deepEqual(touched, []);
});

// ---- 通る例 ----

test('通る例: 返りをそのまま置き、conversationId・reason・savedAt・outcome の 4 つだけを足す', async () => {
  const s = await setup({ context: { command: ['provider'] }, spawnImpl: okFake({ messages: [{ at: '2030-01-12T03:00:00Z', speaker: 'みどり', text: 'はい' }], extraField: { keep: [1, 2] } }) });
  const result = await s.part.fetchFor(CONV_A, 'join');
  assert.deepEqual(result, { status: 'ok', outcome: null, savedAt: NOW });
  const saved = await readJsonFile(join(s.home, 'state/context', `${GROUP_A}.json`));
  assert.deepEqual(saved, {
    ...okResponse({ messages: [{ at: '2030-01-12T03:00:00Z', speaker: 'みどり', text: 'はい' }], extraField: { keep: [1, 2] } }),
    conversationId: GROUP_A, reason: 'join', savedAt: NOW, outcome: null,
  });
  assert.deepEqual(await s.part.get(GROUP_A), saved);
  assert.equal(await s.part.excerptFor(GROUP_A), '履歴の本文');
  assert.deepEqual(await readdir(join(s.home, 'state/context')), [`${GROUP_A}.json`]);
});

test('頼み: 標準入力の JSON は決めた欄だけで、3 つの reason のどれでも schema に合う', async () => {
  const dir = await tmp('aafc-ctx-prov-');
  for (const reason of ['join', 'refresh', 'question']) {
    const capture = join(dir, `capture-${reason}.json`);
    const command = await scriptProvider(dir, `p-${reason}`, `respond(${JSON.stringify(okResponse())});`, [capture]);
    const s = await setup({ context: { command } });
    assert.equal((await s.part.fetchFor(CONV_A, reason)).status, 'ok');
    const got = await readJsonFile(capture);
    const request = JSON.parse(got.raw);
    assert.deepEqual(Object.keys(request).sort(), ['contract', 'conversation', 'kind', 'maxChars', 'reason', 'since']);
    assert.deepEqual(request, {
      contract: CONTRACT, kind: 'conversation-history', conversation: { type: 'group', id: GROUP_A, name: NAME },
      reason, since: null, maxChars: Math.floor(1048576 / 8),
    });
    assert.ok(s.schema.validate('context-request', request).ok);
    assert.equal(got.cwd, await realpath(s.home));
    assert.equal((await readJsonFile(join(s.home, 'state/context', `${GROUP_A}.json`))).reason, reason);
  }
});

test('起こし方: シェルを通さず、命令と引数を配列のまま・cwd は置き場・標準エラーは捨てる', async () => {
  const spawnImpl = okFake();
  const s = await setup({ context: { command: ['my-provider', '--flag', 'a b;c'] }, spawnImpl });
  await s.part.fetchFor(CONV_B, 'question');
  assert.equal(spawnImpl.calls.length, 1);
  const { file, args, options, child } = spawnImpl.calls[0];
  assert.equal(file, 'my-provider');
  assert.deepEqual(args, ['--flag', 'a b;c']);
  assert.equal(options.shell, false);
  assert.equal(options.cwd, s.home);
  assert.deepEqual(options.stdio, ['pipe', 'pipe', 'ignore']);
  assert.equal(JSON.parse(child.stdinData).conversation.name, CONV_B.name);
});

test('いろいろな会話の種類: user・group・room の ID と名前なし(null)も頼みに入る', async () => {
  const spawnImpl = okFake();
  const s = await setup({ context: { command: ['p'] }, spawnImpl });
  await s.part.fetchFor({ type: 'user', id: USER_A, name: null }, 'refresh');
  await s.part.fetchFor({ type: 'room', id: ROOM_A, name: '' }, 'refresh');
  const sent = spawnImpl.calls.map((c) => JSON.parse(c.child.stdinData).conversation);
  assert.deepEqual(sent, [{ type: 'user', id: USER_A, name: null }, { type: 'room', id: ROOM_A, name: null }]);
});

// ---- 断られる例: プロバイダが unavailable ----

for (const reasonCode of ['no_match', 'ambiguous', 'not_configured', 'error']) {
  test(`断られる例: プロバイダが unavailable(${reasonCode})を返したら、そのまま unavailable で置く`, async () => {
    const s = await setup({ context: { command: ['p'] }, spawnImpl: fakeSpawn((c) => reply(c, unavailableResponse(reasonCode))) });
    assert.deepEqual(await s.part.fetchFor(CONV_A, 'join'), { status: 'unavailable', outcome: 'context_unavailable', savedAt: NOW });
    const saved = await readJsonFile(join(s.home, 'state/context', `${GROUP_A}.json`));
    assert.equal(saved.status, 'unavailable');
    assert.equal(saved.reasonCode, reasonCode);
    assert.equal(saved.outcome, 'context_unavailable');
    assert.equal(await s.part.excerptFor(GROUP_A), null);
    assert.equal((await s.part.get(GROUP_A)).status, 'unavailable');
    const rows = await eventRows(s.store);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].outcome, 'context_unavailable');
    assert.equal(rows[0].error, 'context_unavailable');
    assert.equal(rows[0].detail, `reason=join provider ${reasonCode}`);
  });
}

// ---- 断られる例: 時間切れ・大きさ・形・起こせない ----

test('時間切れ(作り物の子): context_timeout・子を止める・保存は決めた形', async () => {
  const spawnImpl = fakeSpawn();
  const s = await setup({ context: { command: ['p'], timeoutMs: 60 }, spawnImpl });
  const started = Date.now();
  const result = await s.part.fetchFor(CONV_A, 'question');
  assert.ok(Date.now() - started < 3000);
  assert.deepEqual(result, { status: 'unavailable', outcome: 'context_timeout', savedAt: NOW });
  assert.equal(spawnImpl.calls[0].child.killed, true);
  assert.deepEqual(await readJsonFile(join(s.home, 'state/context', `${GROUP_A}.json`)), {
    contract: CONTRACT, status: 'unavailable', matchedBy: 'none', reasonCode: 'error', text: '',
    conversationId: GROUP_A, reason: 'question', savedAt: NOW, outcome: 'context_timeout',
  });
  assert.equal((await eventRows(s.store))[0].outcome, 'context_timeout');
});

test('時間切れ(本物の子): 返らない命令を止め、子の process が残らない', async () => {
  const dir = await tmp('aafc-ctx-prov-');
  const capture = join(dir, 'capture.json');
  const command = await scriptProvider(dir, 'hang', 'setTimeout(() => respond({}), 20000);', [capture]);
  const s = await setup({ context: { command, timeoutMs: 400 } });
  const result = await s.part.fetchFor(CONV_A, 'question');
  assert.equal(result.outcome, 'context_timeout');
  const { pid } = await readJsonFile(capture);
  assert.ok(await waitDead(pid), '子の process が止まっていない');
}, { timeout: 15000 });

test('大きさの上限: 上限ちょうどは通り、1 バイト越えたら context_invalid で子を止める', async () => {
  const dir = await tmp('aafc-ctx-prov-');
  const limit = 3000;
  const shape = (text) => JSON.stringify(okResponse({ text }));
  const pad = limit - Buffer.byteLength(shape(''));
  const body = (n) => `respond(${JSON.stringify(okResponse({ text: 'x'.repeat(n) }))});`;
  const exact = await scriptProvider(dir, 'exact', body(pad));
  const over = await scriptProvider(dir, 'over', body(pad + 1));
  assert.equal(Buffer.byteLength(shape('x'.repeat(pad))), limit);
  assert.equal((await (await setup({ context: { command: exact, maxBytes: limit } })).part.fetchFor(CONV_A, 'join')).status, 'ok');
  const s = await setup({ context: { command: over, maxBytes: limit } });
  assert.deepEqual(await s.part.fetchFor(CONV_A, 'join'), { status: 'unavailable', outcome: 'context_invalid', savedAt: NOW });
  assert.equal((await readJsonFile(join(s.home, 'state/context', `${GROUP_A}.json`))).reasonCode, 'error');
});

test('大きさの上限: 出し続ける命令を、上限を越えた所で止める', async () => {
  const dir = await tmp('aafc-ctx-prov-');
  const capture = join(dir, 'capture.json');
  const command = await scriptProvider(dir, 'flood', "const big = 'y'.repeat(65536); const timer = setInterval(() => process.stdout.write(big), 1); setTimeout(() => clearInterval(timer), 20000);", [capture]);
  const s = await setup({ context: { command, maxBytes: 200000, timeoutMs: 10000 } });
  const started = Date.now();
  assert.equal((await s.part.fetchFor(CONV_A, 'join')).outcome, 'context_invalid');
  assert.ok(Date.now() - started < 8000);
  assert.ok(await waitDead((await readJsonFile(capture)).pid));
}, { timeout: 20000 });

const BAD_BODIES = {
  'JSON でない文': 'process.stdout.write("履歴はありません");',
  '空の出力': '',
  '配列': 'respond([]);',
  '数': 'process.stdout.write("42");',
  '前後に余計な字': `process.stdout.write("ok " + JSON.stringify(${JSON.stringify(okResponse())}));`,
  '途中で切れた JSON': `process.stdout.write(JSON.stringify(${JSON.stringify(okResponse())}).slice(0, 40));`,
  'UTF-8 でない bytes': 'process.stdout.write(Buffer.from([0x7b, 0x22, 0xff, 0xfe, 0x22, 0x7d]));',
  'contract が違う': `respond({ ...${JSON.stringify(okResponse())}, contract: 'context-provider/2' });`,
  'contract が無い': `respond({ ...${JSON.stringify(okResponse())}, contract: undefined });`,
  'status が無い': `respond({ ...${JSON.stringify(okResponse())}, status: undefined });`,
  'matchedBy が無い': `respond({ ...${JSON.stringify(okResponse())}, matchedBy: undefined });`,
  'text が無い': `respond({ ...${JSON.stringify(okResponse())}, text: undefined });`,
  'text が数': `respond({ ...${JSON.stringify(okResponse())}, text: 5 });`,
  'status が列挙の外': `respond({ ...${JSON.stringify(okResponse())}, status: 'fine' });`,
  'matchedBy が列挙の外': `respond({ ...${JSON.stringify(okResponse())}, matchedBy: 'fuzzy' });`,
  'reasonCode が列挙の外': `respond(${JSON.stringify(unavailableResponse('nope'))});`,
  'unavailable なのに reasonCode が無い': `respond({ ...${JSON.stringify(unavailableResponse('no_match'))}, reasonCode: undefined });`,
  'ok なのに matchedBy が none': `respond({ ...${JSON.stringify(okResponse())}, matchedBy: 'none' });`,
  'messages の欄が欠けている': `respond({ ...${JSON.stringify(okResponse())}, messages: [{ at: null, text: 'x' }] });`,
  'fetchedAt の形が違う': `respond({ ...${JSON.stringify(okResponse())}, fetchedAt: '昨日' });`,
};
for (const [label, body] of Object.entries(BAD_BODIES)) {
  test(`断られる例: 返りが「${label}」なら context_invalid`, async () => {
    const dir = await tmp('aafc-ctx-prov-');
    const command = await scriptProvider(dir, 'bad', body);
    const s = await setup({ context: { command } });
    assert.deepEqual(await s.part.fetchFor(CONV_A, 'join'), { status: 'unavailable', outcome: 'context_invalid', savedAt: NOW });
    const saved = await readJsonFile(join(s.home, 'state/context', `${GROUP_A}.json`));
    const { savedAt, ...rest } = saved;
    assert.equal(savedAt, NOW);
    assert.deepEqual(rest, {
      contract: CONTRACT, status: 'unavailable', matchedBy: 'none', reasonCode: 'error', text: '',
      conversationId: GROUP_A, reason: 'join', outcome: 'context_invalid',
    });
    assert.equal(await s.part.excerptFor(GROUP_A), null);
    assert.equal((await eventRows(s.store))[0].outcome, 'context_invalid');
  });
}

test('起こせない: 命令が無い(ENOENT)・同期で投げる・終了コードが 0 でない・信号で死ぬ は context_unavailable', async () => {
  const dir = await tmp('aafc-ctx-prov-');
  const exit3 = await scriptProvider(dir, 'exit3', 'process.exit(3);');
  const exitAfterOk = await scriptProvider(dir, 'exit-after-ok', `respond(${JSON.stringify(okResponse())}); process.exitCode = 1;`);
  const selfKill = await scriptProvider(dir, 'kill', "process.kill(process.pid, 'SIGKILL');");
  const cases = [
    ['無い命令', { command: [join(dir, 'no-such-command')] }, spawn],
    ['投げる spawn', { command: ['p'] }, () => { throw Object.assign(new Error('boom'), { code: 'EINVAL' }); }],
    ['終了コード 3', { command: exit3 }, spawn],
    ['返りを書いた後に終了コード 1', { command: exitAfterOk }, spawn],
    ['信号', { command: selfKill }, spawn],
  ];
  for (const [label, context, spawnImpl] of cases) {
    const s = await setup({ context, spawnImpl });
    assert.deepEqual(await s.part.fetchFor(CONV_A, 'join'), { status: 'unavailable', outcome: 'context_unavailable', savedAt: NOW }, label);
    const saved = await readJsonFile(join(s.home, 'state/context', `${GROUP_A}.json`));
    assert.equal(saved.reasonCode, 'error', label);
    assert.equal(saved.text, '', label);
    assert.equal((await eventRows(s.store))[0].outcome, 'context_unavailable', label);
  }
});

test('命令の配列が不正(空・文字でない・空の字)は、起こさずに context_unavailable', async () => {
  for (const command of [[], [1], ['x', ''], 'node text-file.mjs', {}]) {
    const spawnImpl = fakeSpawn();
    const s = await setup({ context: { command }, spawnImpl });
    assert.equal((await s.part.fetchFor(CONV_A, 'join')).outcome, 'context_unavailable');
    assert.equal(spawnImpl.calls.length, 0);
  }
});

test('設定が無い(context.command が null)時は呼ばず、置かず、記録もしない', async () => {
  const spawnImpl = fakeSpawn();
  const s = await setup({ context: {}, spawnImpl });
  assert.deepEqual(await s.part.fetchFor(CONV_A, 'join'), { status: 'none', outcome: null, savedAt: null });
  assert.equal(spawnImpl.calls.length, 0);
  assert.equal(existsSync(join(s.home, 'state')), false);
  assert.equal(await s.part.get(GROUP_A), null);
  assert.equal(await s.part.excerptFor(GROUP_A), null);
  assert.equal(await s.part.isStale(GROUP_A), true);
});

test('呼び出しの形が違う(会話の ID・種類・reason・null)は、起こさず・置かず・投げない', async () => {
  const spawnImpl = okFake();
  const s = await setup({ context: { command: ['p'] }, spawnImpl });
  const bad = [
    [{ type: 'group', id: '../etc/passwd', name: 'x' }, 'join'],
    [{ type: 'group', id: GROUP_A + '/x', name: 'x' }, 'join'],
    [{ type: 'group', id: 'c' + 'a'.repeat(32), name: 'x' }, 'join'],
    [{ type: 'group', id: 'C' + 'A'.repeat(32), name: 'x' }, 'join'],
    [{ type: 'user', id: GROUP_A, name: 'x' }, 'join'],
    [{ type: 'channel', id: GROUP_A, name: 'x' }, 'join'],
    [CONV_A, 'later'],
    [CONV_A, undefined],
    [null, 'join'],
    ['C', 'join'],
  ];
  for (const [conversation, reason] of bad) {
    assert.deepEqual(await s.part.fetchFor(conversation, reason), { status: 'unavailable', outcome: 'context_unavailable', savedAt: null });
  }
  assert.equal(spawnImpl.calls.length, 0);
  assert.equal(existsSync(join(s.home, 'state/context')), false);
  assert.equal(existsSync(join(s.home, 'etc')), false);
});

// ---- ほかの会話の文脈が出ない ----

test('ほかの会話の文脈が出ない: A の返りは B の get・excerptFor・保存ファイルに 1 字も出ない', async () => {
  const markerA = 'みどりさんの秘密の予定-' + 'A1'.repeat(8);
  const markerB = '佐藤さんの発注の連絡-' + 'Q7'.repeat(8);
  const spawnImpl = fakeSpawn((child) => {
    setImmediate(() => reply(child, okResponse({ text: child.stdinData.includes(GROUP_A) ? markerA : markerB })));
  });
  const s = await setup({ context: { command: ['p'] }, spawnImpl });
  const [ra, rb] = await Promise.all([s.part.fetchFor(CONV_A, 'join'), s.part.fetchFor(CONV_B, 'join')]);
  assert.equal(ra.status, 'ok');
  assert.equal(rb.status, 'ok');
  assert.equal(await s.part.excerptFor(GROUP_A), markerA);
  assert.equal(await s.part.excerptFor(GROUP_B), markerB);
  assert.ok(!JSON.stringify(await s.part.get(GROUP_B)).includes(markerA));
  assert.ok(!JSON.stringify(await s.part.get(GROUP_A)).includes(markerB));
  assert.ok(!(await readFile(join(s.home, 'state/context', `${GROUP_B}.json`), 'utf8')).includes(markerA));
  // 取っていない会話には、何も出ない。
  const third = 'C' + 'd'.repeat(32);
  assert.equal(await s.part.get(third), null);
  assert.equal(await s.part.excerptFor(third), null);
  assert.equal(await s.part.isStale(third), true);
});

test('ほかの会話の文脈が出ない: A の記録が B の名前のファイルに紛れても、B には返らない', async () => {
  const s = await setup({ context: { command: ['p'] }, spawnImpl: okFake({ text: 'A だけの履歴' }) });
  await s.part.fetchFor(CONV_A, 'join');
  const text = await readFile(join(s.home, 'state/context', `${GROUP_A}.json`), 'utf8');
  await writeFile(join(s.home, 'state/context', `${GROUP_B}.json`), text);
  assert.equal(await s.part.get(GROUP_B), null);
  assert.equal(await s.part.excerptFor(GROUP_B), null);
  assert.equal(await s.part.isStale(GROUP_B), true);
  assert.equal((await s.engine.inspect(GROUP_B)).state, 'invalid');
  assert.equal(await s.part.excerptFor(GROUP_A), 'A だけの履歴');
});

test('ほかの会話の文脈が出ない: プロバイダが別の会話の ID を返りに入れても、保存は呼んだ会話の ID', async () => {
  const s = await setup({ context: { command: ['p'] }, spawnImpl: okFake({ conversationId: GROUP_B, reason: 'join', savedAt: '2030-01-01T00:00:00Z', outcome: 'context_timeout', text: '履歴 A' }) });
  assert.equal((await s.part.fetchFor(CONV_A, 'question')).status, 'ok');
  const saved = await s.part.get(GROUP_A);
  assert.equal(saved.conversationId, GROUP_A);
  assert.equal(saved.reason, 'question');
  assert.equal(saved.savedAt, NOW);
  assert.equal(saved.outcome, null);
  assert.equal(await s.part.get(GROUP_B), null);
  assert.equal(await s.part.excerptFor(GROUP_B), null);
});

test('読み出しの引数が会話の ID の形でなければ null(path に使わない)', async () => {
  const s = await setup({ context: { command: ['p'] }, spawnImpl: okFake() });
  await s.part.fetchFor(CONV_A, 'join');
  for (const bad of ['../state/context/' + GROUP_A, `${GROUP_A}/..`, '', null, undefined, 42, {}, [GROUP_A], GROUP_A.toLowerCase().replace('c', 'x')]) {
    assert.equal(await s.part.get(bad), null);
    assert.equal(await s.part.excerptFor(bad), null);
    assert.equal(await s.part.isStale(bad), true);
  }
});

// ---- 環境と値 ----

test('環境: 親の環境に鍵と token が在っても、起こした命令には渡らない(本物の子で確かめる)', async () => {
  const dir = await tmp('aafc-ctx-prov-');
  const capture = join(dir, 'capture.json');
  const command = await scriptProvider(dir, 'env', `respond(${JSON.stringify(okResponse())});`, [capture]);
  const s = await setup({ context: { command }, env: { PATH: process.env.PATH ?? '', HOME: FAKE_HOME, LANG: 'ja_JP.UTF-8', ...FAKE_SECRETS, ...NOT_PASSED } });
  assert.equal((await s.part.fetchFor(CONV_A, 'join')).status, 'ok');
  const { env } = await readJsonFile(capture);
  for (const name of [...Object.keys(FAKE_SECRETS), ...Object.keys(NOT_PASSED)]) assert.equal(Object.hasOwn(env, name), false, `${name} が渡っている`);
  const values = Object.values(env).join('\n');
  for (const value of Object.values(FAKE_SECRETS)) assert.ok(!values.includes(value));
  assert.equal(env.AAFC_HOME, s.home);
  assert.equal(env.PATH, process.env.PATH);
  assert.equal(env.HOME, FAKE_HOME);
  assert.equal(env.LANG, 'ja_JP.UTF-8');
});

test('環境: ctx.env が無ければ今の process の環境を使い、そこの鍵も渡さない', async () => {
  const dir = await tmp('aafc-ctx-prov-');
  const capture = join(dir, 'capture.json');
  const command = await scriptProvider(dir, 'env', `respond(${JSON.stringify(okResponse())});`, [capture]);
  const s = await setup({ context: { command } });
  const ctx = { ...s.ctx };
  delete ctx.env;
  const before = process.env.LINE_CHANNEL_SECRET;
  process.env.LINE_CHANNEL_SECRET = FAKE_SECRETS.LINE_CHANNEL_SECRET;
  try {
    assert.equal((await createContext(ctx).fetchFor(CONV_A, 'join')).status, 'ok');
  } finally {
    if (before === undefined) delete process.env.LINE_CHANNEL_SECRET;
    else process.env.LINE_CHANNEL_SECRET = before;
  }
  const { env } = await readJsonFile(capture);
  assert.equal(Object.hasOwn(env, 'LINE_CHANNEL_SECRET'), false);
  assert.equal(env.AAFC_HOME, s.home);
  // Windows の環境の名前は大文字と小文字を区別しない(Path と書かれる事がある)。
  const pathNames = Object.keys(env).filter((name) => name.toUpperCase() === 'PATH');
  assert.equal(pathNames.length, 1);
  assert.equal(env[pathNames[0]], process.env.PATH);
});

test('providerEnv: 決めた名前だけを写し(Windows の大文字小文字違いも)、AAFC_HOME は置き場に決める', () => {
  const out = providerEnv({
    Path: WIN_BIN, SystemRoot: WIN_ROOT, USERPROFILE: WIN_USER, pathext: '.EXE', AAFC_HOME: ['', 'elsewhere'].join('/'),
    LINE_CHANNEL_SECRET: 'x'.repeat(12), TOKEN: 'y'.repeat(12), PASSWORD: 'z'.repeat(12), SECRET_KEY: 'k'.repeat(12), EMPTY: undefined,
  }, THE_HOME);
  assert.deepEqual(out, { Path: WIN_BIN, SystemRoot: WIN_ROOT, USERPROFILE: WIN_USER, pathext: '.EXE', AAFC_HOME: THE_HOME });
  assert.deepEqual(providerEnv(null, '/h'), { AAFC_HOME: '/h' });
});

test('値を出さない: 作り物の鍵を環境と伏せる値に入れて失敗を重ねても、記録・保存・診断に出ない', async () => {
  const dir = await tmp('aafc-ctx-prov-');
  const echo = await scriptProvider(dir, 'echo', `respond(${JSON.stringify(unavailableResponse('error'))});`);
  const hang = await scriptProvider(dir, 'hang', 'setTimeout(() => {}, 20000);');
  for (const [command, timeoutMs] of [[echo, 5000], [hang, 300], [['no-such-command-xyz'], 5000]]) {
    const s = await setup({ context: { command, timeoutMs }, env: { PATH: process.env.PATH ?? '', ...FAKE_SECRETS } });
    for (const value of Object.values(FAKE_SECRETS)) s.ctx.log.addSecret(value);
    await s.part.fetchFor(CONV_A, 'join');
    await s.part.fetchFor(CONV_B, 'refresh');
    const all = [];
    for (const sub of ['state/context', 'state/log']) {
      for (const name of await readdir(join(s.home, sub))) all.push(await readFile(join(s.home, sub, name), 'utf8'));
    }
    all.push(s.diagOut.text());
    const joined = all.join('\n');
    for (const value of Object.values(FAKE_SECRETS)) assert.ok(!joined.includes(value), '作り物の値が出ている');
    assert.ok(!joined.includes(s.home), '絶対 path が出ている');
  }
});

test('シェルの記号の入った会話の名前でも、別の命令は走らない(名前は標準入力の JSON の中だけ)', async () => {
  const dir = await tmp('aafc-ctx-prov-');
  const names = [
    '; touch PWNED #', '$(touch PWNED)', '`touch PWNED`', 'a && touch PWNED', 'x | touch PWNED', 'x\ntouch PWNED\n',
    "'; touch PWNED; '", '" ; touch PWNED ; "', '$' + '{HOME}', '*', '-rf /', '--help', '> PWNED', '%PATH%', '^&touch PWNED',
  ];
  for (const name of names) {
    const capture = join(dir, 'capture.json');
    const command = await scriptProvider(dir, 'shellname', `respond({ ...${JSON.stringify(okResponse())}, text: request.conversation.name });`, [capture]);
    const s = await setup({ context: { command } });
    await mkdir(join(s.home, 'x'), { recursive: true });
    assert.equal((await s.part.fetchFor({ type: 'group', id: GROUP_A, name }, 'question')).status, 'ok');
    assert.equal(await s.part.excerptFor(GROUP_A), name);
    const got = await readJsonFile(capture);
    assert.equal(JSON.parse(got.raw).conversation.name, name);
    assert.deepEqual(got.argv, [capture]);
    for (const where of [s.home, join(s.home, 'x'), dir, process.cwd()]) assert.equal(existsSync(join(where, 'PWNED')), false, `${name}`);
  }
});

// ---- 古さ(AAFC_NOW) ----

test('古さ: 無い・取った直後・24 時間ちょうど・それより古い・設定の時間で変わる', async () => {
  const spawnImpl = okFake();
  const s = await setup({ context: { command: ['p'] }, spawnImpl });
  assert.equal(await s.part.isStale(GROUP_A), true);
  await s.part.fetchFor(CONV_A, 'join');
  assert.equal(await s.part.isStale(GROUP_A), false);
  const at = (iso) => { s.clockEnv.AAFC_NOW = iso; };
  at('2030-01-13T03:14:59.000Z');
  assert.equal(await s.part.isStale(GROUP_A), false);
  at('2030-01-13T03:15:00.000Z');
  assert.equal(await s.part.isStale(GROUP_A), false, '24 時間ちょうどは古いに入れない');
  at('2030-01-13T03:15:01.000Z');
  assert.equal(await s.part.isStale(GROUP_A), true);
  at(NOW);
  assert.equal(await s.part.isStale(GROUP_A), false);

  const short = await setup({ context: { command: ['p'], maxAgeHours: 0.5 }, spawnImpl: okFake() });
  await short.part.fetchFor(CONV_A, 'join');
  short.clockEnv.AAFC_NOW = '2030-01-12T03:44:59.000Z';
  assert.equal(await short.part.isStale(GROUP_A), false);
  short.clockEnv.AAFC_NOW = '2030-01-12T03:45:01.000Z';
  assert.equal(await short.part.isStale(GROUP_A), true);

  const zero = await setup({ context: { command: ['p'], maxAgeHours: 0 }, spawnImpl: okFake() });
  await zero.part.fetchFor(CONV_A, 'join');
  assert.equal(await zero.part.isStale(GROUP_A), false);
  zero.clockEnv.AAFC_NOW = '2030-01-12T03:15:01.000Z';
  assert.equal(await zero.part.isStale(GROUP_A), true);
});

test('古さ: 取れた保存が無い・最後の取り直しが失敗した後は古い(次の質問で取り直す)。取れた保存は最後に取れた時刻から数え、時計が戻っても古くしない。形の壊れた時刻は古い', async () => {
  let ok = false;
  const s = await setup({ context: { command: ['p'] }, spawnImpl: fakeSpawn((c) => reply(c, ok ? okResponse() : unavailableResponse('no_match'))) });
  await s.part.fetchFor(CONV_A, 'join');
  assert.equal(await s.part.isStale(GROUP_A), true, '取れた保存が無ければ、次の質問で取り直す');
  ok = true;
  await s.part.fetchFor(CONV_A, 'question');
  assert.equal(await s.part.isStale(GROUP_A), false);
  s.clockEnv.AAFC_NOW = '2030-01-14T00:00:00.000Z';
  assert.equal(await s.part.isStale(GROUP_A), true);
  s.clockEnv.AAFC_NOW = '2030-01-10T00:00:00.000Z';
  assert.equal(await s.part.isStale(GROUP_A), false);
  s.clockEnv.AAFC_NOW = NOW;
  ok = false;
  await s.part.fetchFor(CONV_A, 'question');
  assert.equal(await s.part.isStale(GROUP_A), true, '取り直しが失敗した後は古い');
  assert.equal(await s.part.excerptFor(GROUP_A), '履歴の本文', '古くても前に取れた文脈を使い続ける');
  const path = join(s.home, 'state/context', `${GROUP_A}.json`);
  const rec = await readJsonFile(path);
  await writeFile(path, JSON.stringify({ ...rec, lastFailure: undefined, savedAt: 'いつか' }));
  assert.equal(await s.part.isStale(GROUP_A), true);
});

test('質問が来た時の流れ: 手元が新しければ呼ばず、古くなったら 1 回だけ呼ぶ', async () => {
  const spawnImpl = okFake();
  const s = await setup({ context: { command: ['p'] }, spawnImpl });
  const onQuestion = async () => {
    if (await s.part.isStale(GROUP_A)) await s.part.fetchFor(CONV_A, 'question');
    return s.part.excerptFor(GROUP_A);
  };
  assert.equal(await onQuestion(), '履歴の本文');
  assert.equal(await onQuestion(), '履歴の本文');
  assert.equal(spawnImpl.calls.length, 1);
  s.clockEnv.AAFC_NOW = '2030-01-14T00:00:00.000Z';
  assert.equal(await onQuestion(), '履歴の本文');
  assert.equal(spawnImpl.calls.length, 2);
  assert.equal(JSON.parse(spawnImpl.calls[1].child.stdinData).reason, 'question');
});

// ---- 失敗しても呼んだ側は進む ----

test('失敗しても呼んだ側は進む: どの失敗でも fetchFor は投げず、質問は文脈なし(null)で進む', async () => {
  const dir = await tmp('aafc-ctx-prov-');
  const garbage = await scriptProvider(dir, 'garbage', 'process.stdout.write("not json");');
  const exit1 = await scriptProvider(dir, 'exit1', 'process.exit(1);');
  const hang = await scriptProvider(dir, 'hang', 'setTimeout(() => {}, 20000);');
  const cases = [
    ['時間切れ', { command: hang, timeoutMs: 200 }, spawn],
    ['形の違い', { command: garbage }, spawn],
    ['終了コード', { command: exit1 }, spawn],
    ['命令なし', { command: [join(dir, 'missing')] }, spawn],
    ['投げる spawn', { command: ['p'] }, () => { throw new Error('boom'); }],
    ['プロバイダの unavailable', { command: ['p'] }, fakeSpawn((c) => reply(c, unavailableResponse('ambiguous')))],
    ['設定なし', {}, spawn],
  ];
  for (const [label, context, spawnImpl] of cases) {
    const s = await setup({ context, spawnImpl });
    // 呼ぶ側の質問の組み立て(handoff の動きの作り物)。
    const submit = async () => {
      if (await s.part.isStale(GROUP_A)) await s.part.fetchFor(CONV_A, 'question');
      return { questionId: 'q-20300112-031500-1a2b3c', contextExcerpt: await s.part.excerptFor(GROUP_A) };
    };
    const question = await submit();
    assert.deepEqual(question, { questionId: 'q-20300112-031500-1a2b3c', contextExcerpt: null }, label);
  }
});

test('置き場の失敗(錠が取れない)でも fetchFor は投げず unavailable を返し、命令用の口は store_busy で投げる', async () => {
  const s = await setup({ context: { command: ['p'] }, spawnImpl: okFake(), storeOptions: { limits: { lockTimeoutMs: 250 } } });
  const holder = createStore(s.home);
  const lock = await holder.acquireLock(`context-${GROUP_A}`);
  try {
    assert.deepEqual(await s.part.fetchFor(CONV_A, 'join'), { status: 'unavailable', outcome: 'context_unavailable', savedAt: null });
    await assert.rejects(s.engine.fetchStrict(CONV_A, 'join'), (e) => e.reason === 'store_busy');
    assert.match(s.diagOut.text(), /context not saved/);
  } finally {
    await lock.release();
  }
  assert.equal((await s.part.fetchFor(CONV_A, 'join')).status, 'ok');
});

// ---- 保存の形 ----

test('記号・改行・長い文・波かっこ・絵文字・制御文字の入った本文が、そのまま保存され、読み戻せる', async () => {
  const long = TRICKY.repeat(2000);
  const s = await setup({ context: { command: ['p'], maxBytes: 16777216, excerptChars: 5000000 }, spawnImpl: okFake({ text: long, messages: [{ at: null, speaker: TRICKY, text: TRICKY }] }) });
  assert.equal((await s.part.fetchFor({ type: 'group', id: GROUP_A, name: TRICKY.slice(0, 40) }, 'join')).status, 'ok');
  const saved = await s.part.get(GROUP_A);
  assert.equal(saved.text, long);
  assert.equal(saved.messages[0].speaker, TRICKY);
  assert.equal(await s.part.excerptFor(GROUP_A), long);
  assert.deepEqual(await readdir(join(s.home, 'state/context')), [`${GROUP_A}.json`]);
});

test('抜粋は本文の末尾 excerptChars 字(対の字を割らない)・0 なら null・空の本文は null', async () => {
  const text = 'あ'.repeat(10) + '🍎'.repeat(5) + 'い';
  const s = await setup({ context: { command: ['p'], excerptChars: 3 }, spawnImpl: okFake({ text }) });
  await s.part.fetchFor(CONV_A, 'join');
  assert.equal(await s.part.excerptFor(GROUP_A), '🍎🍎い');
  for (const n of [1, 2, 3, 6, 7, 16, 100]) {
    const t = await setup({ context: { command: ['p'], excerptChars: n }, spawnImpl: okFake({ text }) });
    await t.part.fetchFor(CONV_A, 'join');
    const expected = Array.from(text).slice(-n).join('');
    assert.equal(await t.part.excerptFor(GROUP_A), expected, `n=${n}`);
    assert.ok(!/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(await t.part.excerptFor(GROUP_A)));
  }
  const zero = await setup({ context: { command: ['p'], excerptChars: 0 }, spawnImpl: okFake({ text }) });
  await zero.part.fetchFor(CONV_A, 'join');
  assert.equal(await zero.part.excerptFor(GROUP_A), null);
  const empty = await setup({ context: { command: ['p'] }, spawnImpl: okFake({ text: '' }) });
  assert.equal((await empty.part.fetchFor(CONV_A, 'join')).status, 'ok');
  assert.equal(await empty.part.excerptFor(GROUP_A), null);
});

test('出来事の記録: 取れなかった時だけ 1 行・理由の語・本文を入れない(成功は書かない)', async () => {
  const marker = '本文に混ざった目印-' + 'Z9'.repeat(6);
  const words = new Set(JSON.parse(readFileSync(new URL('../../spec/reasons.json', import.meta.url), 'utf8')).reasons.map((r) => r.word));
  const dir = await tmp('aafc-ctx-prov-');
  const bad = await scriptProvider(dir, 'bad', `process.stdout.write(${JSON.stringify(marker)});`);
  const s = await setup({ context: { command: bad } });
  await s.part.fetchFor(CONV_A, 'join');
  const ok = await setup({ context: { command: ['p'] }, spawnImpl: okFake({ text: marker }) });
  await ok.part.fetchFor(CONV_A, 'join');
  assert.deepEqual(await eventRows(ok.store), []);
  const rows = await eventRows(s.store);
  assert.equal(rows.length, 1);
  const row = rows[0];
  assert.deepEqual(Object.keys(row).sort(), ['at', 'conversationId', 'detail', 'error', 'isRedelivery', 'outcome', 'sourceType', 'type', 'userId', 'webhookEventId']);
  assert.equal(row.conversationId, GROUP_A);
  assert.equal(row.sourceType, 'group');
  assert.ok(words.has(row.outcome) && words.has(row.error));
  assert.equal(row.outcome, 'context_invalid');
  assert.ok(!JSON.stringify(rows).includes(marker));
  assert.ok(s.schema.validate('event-record', row).ok);
});

// ---- 取れた文脈を失敗で消さない ----

test('取れた保存の後に失敗が続いても、保存を消さず抜粋は入り続け、失敗は lastFailure と出来事の記録に別に残る', async () => {
  let mode = 'ok';
  const dir = await tmp('aafc-ctx-prov-');
  const garbage = await scriptProvider(dir, 'garbage-keep', 'process.stdout.write("not json");');
  const spawnImpl = (file, args, options) => {
    if (mode === 'garbage') return spawn(garbage[0], garbage.slice(1), options);
    return fakeSpawn((c) => reply(c, mode === 'ok' ? okResponse() : unavailableResponse('no_match')))(file, args, options);
  };
  const s = await setup({ context: { command: ['p'] }, spawnImpl });
  await s.part.fetchFor(CONV_A, 'join');
  const good = await s.part.get(GROUP_A);
  assert.equal(good.status, 'ok');
  const steps = [
    ['unavailable', '2030-01-12T04:00:00.000Z', 'context_unavailable'],
    ['garbage', '2030-01-12T05:00:00.000Z', 'context_invalid'],
    ['unavailable', '2030-01-14T06:00:00.000Z', 'context_unavailable'],
  ];
  for (const [m, at, word] of steps) {
    mode = m;
    s.clockEnv.AAFC_NOW = at;
    const r = await s.part.fetchFor(CONV_A, 'question');
    assert.equal(r.outcome, word);
    assert.equal(r.savedAt, good.savedAt, '保存の時刻は最後に取れた時刻のまま');
    const rec = await s.part.get(GROUP_A);
    assert.equal(rec.status, 'ok', m);
    assert.equal(rec.text, good.text);
    assert.equal(rec.savedAt, good.savedAt);
    assert.equal(rec.outcome, null);
    assert.deepEqual(rec.lastFailure, { at, reason: 'question', outcome: word });
    assert.equal(await s.part.excerptFor(GROUP_A), '履歴の本文', '抜粋は入り続ける');
    assert.equal(await s.part.isStale(GROUP_A), true, '次の質問で取り直す');
  }
  const rows = await eventRows(s.store);
  assert.deepEqual(rows.map((r) => r.outcome), ['context_unavailable', 'context_invalid', 'context_unavailable']);
  // 取れたら lastFailure は消え、古くない
  mode = 'ok';
  await s.part.fetchFor(CONV_A, 'question');
  const back = await s.part.get(GROUP_A);
  assert.equal(back.lastFailure, undefined);
  assert.equal(back.savedAt, '2030-01-14T06:00:00.000Z');
  assert.equal(await s.part.isStale(GROUP_A), false);
});

test('取れた保存が一度も無い時は、失敗の形を保存し、質問は文脈なし(null)で進む', async () => {
  const s = await setup({ context: { command: ['p'] }, spawnImpl: fakeSpawn((c) => reply(c, unavailableResponse('no_match'))) });
  const r = await s.part.fetchFor(CONV_A, 'question');
  assert.equal(r.outcome, 'context_unavailable');
  const rec = await s.part.get(GROUP_A);
  assert.equal(rec.status, 'unavailable');
  assert.equal(rec.lastFailure, undefined);
  assert.equal(await s.part.excerptFor(GROUP_A), null);
  assert.equal((await eventRows(s.store)).length, 1);
});

test('命令用の口: 前に取れた文脈を残した失敗は、refresh の結果が理由の語を返し、手元の記録は残した本文と lastFailure を持つ', async () => {
  let ok = true;
  const s = await setup({ context: { command: ['p'] }, spawnImpl: fakeSpawn((c) => reply(c, ok ? okResponse() : unavailableResponse('ambiguous'))) });
  await s.part.fetchFor(CONV_A, 'join');
  ok = false;
  s.clockEnv.AAFC_NOW = '2030-01-12T04:00:00.000Z';
  const r = await s.engine.fetchStrict(CONV_A, 'refresh');
  assert.equal(r.outcome, 'context_unavailable');
  assert.equal(r.kept, true);
  const shown = await s.engine.inspect(GROUP_A);
  assert.equal(shown.state, 'ok');
  assert.equal(shown.record.text, '履歴の本文');
  assert.deepEqual(shown.record.lastFailure, { at: '2030-01-12T04:00:00.000Z', reason: 'refresh', outcome: 'context_unavailable' });
});

// ---- 会話の記録の context ----

test('会話の記録が在れば context 欄だけを書き直す(ほかの欄は残す)。無ければ作らない', async () => {
  const s = await setup({ context: { command: ['p'] }, spawnImpl: okFake() });
  const base = {
    schema: 'aafc-conversation/1', id: GROUP_A, type: 'group', status: 'active', joinedAt: NOW, registeredAt: NOW, registeredBy: 'join-owner-present',
    speechStyle: 'formal', name: { value: NAME, fetchedAt: NOW }, context: { status: 'none', at: null }, keep: { me: [1, 2] },
  };
  await s.store.writeJson(`state/conversations/${GROUP_A}.json`, base);
  await s.part.fetchFor(CONV_A, 'join');
  assert.deepEqual(await s.store.readJson(`state/conversations/${GROUP_A}.json`), { ...base, context: { status: 'ok', at: NOW } });
  await s.part.fetchFor(CONV_B, 'join');
  assert.equal(existsSync(join(s.home, `state/conversations/${GROUP_B}.json`)), false);

  const u = await setup({ context: { command: ['p'] }, spawnImpl: fakeSpawn((c) => reply(c, unavailableResponse('no_match'))) });
  await u.store.writeJson(`state/conversations/${GROUP_A}.json`, base);
  await u.part.fetchFor(CONV_A, 'refresh');
  assert.deepEqual((await u.store.readJson(`state/conversations/${GROUP_A}.json`)).context, { status: 'unavailable', at: NOW });
});

test('会話の記録の錠を別の書き手が持っていても、文脈の保存は済み、書けなかった事を診断に出す', async () => {
  const s = await setup({ context: { command: ['p'] }, spawnImpl: okFake() });
  const base = { schema: 'aafc-conversation/1', id: GROUP_A, type: 'group', status: 'active', context: { status: 'none', at: null } };
  await s.store.writeJson(`state/conversations/${GROUP_A}.json`, base);
  const lock = await createStore(s.home).acquireLock(`conversation-${GROUP_A}`);
  try {
    const result = await s.engine.fetchStrict(CONV_A, 'join');
    assert.equal(result.status, 'ok');
    assert.equal(result.saved, true);
    assert.equal(result.conversationUpdated, false);
  } finally {
    await lock.release();
  }
  assert.match(s.diagOut.text(), /conversation record not updated/);
  assert.equal((await s.part.get(GROUP_A)).status, 'ok');
  assert.deepEqual((await s.store.readJson(`state/conversations/${GROUP_A}.json`)).context, { status: 'none', at: null });
}, { timeout: 20000 });

// ---- 同時の書き込み・止まった書き手 ----

test('同じ会話の呼び出しが重なったら、プロバイダは 1 回だけ起こし、全員が同じ結果を受ける', async () => {
  const spawnImpl = fakeSpawn((child) => setTimeout(() => reply(child, okResponse({ text: '1 回だけ' })), 40));
  const s = await setup({ context: { command: ['p'] }, spawnImpl });
  const results = await Promise.all(Array.from({ length: 12 }, (_, i) => s.part.fetchFor(CONV_A, ['join', 'refresh', 'question'][i % 3])));
  assert.equal(spawnImpl.calls.length, 1);
  assert.equal(new Set(results.map((r) => JSON.stringify(r))).size, 1);
  assert.equal(results[0].status, 'ok');
  assert.equal(await s.part.excerptFor(GROUP_A), '1 回だけ');
  await s.part.fetchFor(CONV_A, 'refresh');
  assert.equal(spawnImpl.calls.length, 2, '終わった後の呼び出しは、また起こす');
});

test('別々の部品(別の process の代わり)が同じ会話へ同時に書いても、ファイルは壊れず一時の物と錠が残らない', async () => {
  const first = await setup({ context: { command: ['p'] }, spawnImpl: okFake() });
  const parts = [];
  for (let i = 0; i < 10; i += 1) {
    const ctx = { ...first.ctx, store: createStore(first.home), ports: { spawnImpl: fakeSpawn((child) => setTimeout(() => reply(child, okResponse({ text: `版 ${i}`, i })), 5 * (i % 3))) } };
    parts.push(createContext(ctx));
  }
  const results = await Promise.all(parts.map((p) => p.fetchFor(CONV_A, 'refresh')));
  assert.ok(results.every((r) => r.status === 'ok'));
  const saved = await readJsonFile(join(first.home, 'state/context', `${GROUP_A}.json`));
  assert.match(saved.text, /^版 [0-9]$/);
  assert.equal(saved.conversationId, GROUP_A);
  assert.deepEqual(await readdir(join(first.home, 'state/context')), [`${GROUP_A}.json`]);
  assert.deepEqual(await readdir(join(first.home, 'state/locks')), []);
});

test('別々の会話の同時の呼び出しは、それぞれ自分の会話のファイルに自分の返りだけを書く', async () => {
  const ids = Array.from({ length: 6 }, (_, i) => 'C' + String(i + 1).repeat(32));
  const spawnImpl = fakeSpawn((child) => setTimeout(() => {
    const request = JSON.parse(child.stdinData);
    reply(child, okResponse({ text: `履歴 ${request.conversation.id}` }));
  }, 20));
  const s = await setup({ context: { command: ['p'] }, spawnImpl });
  await Promise.all(ids.map((id) => s.part.fetchFor({ type: 'group', id, name: id.slice(0, 5) }, 'join')));
  assert.equal(spawnImpl.calls.length, 6);
  for (const id of ids) assert.equal(await s.part.excerptFor(id), `履歴 ${id}`);
});

test('止まった書き手: 古い錠・書きかけの一時ファイル・途中で切れた保存ファイルがあっても、取り直せる', async () => {
  const s = await setup({ context: { command: ['p'] }, spawnImpl: okFake({ text: '直った履歴' }) });
  const dir = join(s.home, 'state/context');
  await mkdir(dir, { recursive: true });
  // 書き手が止まって残った錠(最後の書き直しが古い)。
  const lockDir = join(s.home, 'state/locks', `context-${GROUP_A}.lock`);
  await mkdir(lockDir, { recursive: true });
  const owner = join(lockDir, 'owner.json');
  await writeFile(owner, JSON.stringify({ pid: 999999, token: 'gone', at: '2030-01-01T00:00:00Z' }));
  const old = new Date(Date.now() - 120000);
  await utimes(owner, old, old);
  await utimes(lockDir, old, old);
  // 書きかけの一時ファイルと、途中で切れた保存ファイル。
  await writeFile(join(dir, `.${GROUP_A}.json.tmp-999-dead`), '{"contract":');
  await writeFile(join(dir, `${GROUP_A}.json`), '{"contract": "context-provider/1", "status": "ok", "te');
  assert.equal(await s.part.get(GROUP_A), null);
  assert.equal(await s.part.excerptFor(GROUP_A), null);
  assert.equal(await s.part.isStale(GROUP_A), true);
  const result = await s.part.fetchFor(CONV_A, 'refresh');
  assert.equal(result.status, 'ok');
  assert.equal(await s.part.excerptFor(GROUP_A), '直った履歴');
  assert.equal(await s.part.isStale(GROUP_A), false);
  assert.deepEqual(await readdir(join(s.home, 'state/locks')), []);
});

test('読み書きの途中で止まった(書く途中の失敗)時も、前の保存ファイルは壊れない', async () => {
  const s = await setup({ context: { command: ['p'] }, spawnImpl: okFake({ text: '前の履歴' }) });
  await s.part.fetchFor(CONV_A, 'join');
  const crashing = createStore(s.home, { fs: { rename: async () => { throw Object.assign(new Error('disk'), { code: 'EIO' }); } } });
  const part = createContext({ ...s.ctx, store: crashing, ports: { spawnImpl: okFake({ text: '新しい履歴' }) } });
  assert.deepEqual(await part.fetchFor(CONV_A, 'refresh'), { status: 'unavailable', outcome: 'context_unavailable', savedAt: null });
  assert.equal(await s.part.excerptFor(GROUP_A), '前の履歴');
  assert.deepEqual(await readdir(join(s.home, 'state/context')), [`${GROUP_A}.json`]);
});
