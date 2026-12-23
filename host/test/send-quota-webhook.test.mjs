// 命令 send・quota・webhook: 契約 spec/cli.md の引数・--json の鍵・人向けの出力・終了コード・理由の語(模擬の LINE が相手)。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp as makeTemp, writeFile, mkdir, readFile, readdir, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { spawn } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { generateKeyPairSync } from 'node:crypto';
import { main } from '../lib/cli.mjs';
import { createStore } from '../lib/core/store.mjs';
import { createSchema } from '../lib/core/schema.mjs';
import { loadConfig } from '../lib/core/config.mjs';
import { createClock } from '../lib/core/clock.mjs';
import { createLog } from '../lib/core/log.mjs';
import * as reasons from '../lib/core/reasons.mjs';
import * as hmac from '../lib/core/hmac.mjs';
import { createLineSim } from '../../conformance/sim/line-sim.mjs';
import { createDelivery } from '../lib/parts/delivery.mjs';
import { createLedger } from '../lib/parts/ledger.mjs';
import { createPiggyback } from '../lib/parts/piggyback.mjs';
import { createLineClient } from '../lib/parts/line-client.mjs';
import { createToken, ENV_NAME } from '../lib/parts/token.mjs';
import { webhookUrlFromBridge } from '../lib/commands/webhook.mjs';

const T0 = Date.UTC(2030, 0, 12, 3, 15, 0);
const PAIR = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = PAIR.privateKey.export({ format: 'pem', type: 'pkcs8' });
const REASONS = JSON.parse(readFileSync(new URL('../../spec/reasons.json', import.meta.url), 'utf8')).reasons;
const BIN = fileURLToPath(new URL('../bin/aafc.mjs', import.meta.url));
const SEND_MODULE = new URL('../lib/commands/send.mjs', import.meta.url).href;
const ALLOWED_ROUTES = new Set(['token', 'reply', 'push', 'quota', 'consumption', 'botInfo', 'groupSummary', 'groupMemberCount', 'groupMemberProfile', 'roomMemberCount', 'roomMemberProfile', 'webhookSet', 'webhookGet', 'webhookTest']);
const BRIDGE_HOST = 'bridge.example.com';
const BRIDGE_WSS = 'wss://bridge.example.com/ws';
const BRIDGE_WEBHOOK = 'https://bridge.example.com/webhook';
const FAKE_ENV_VALUE = ['fake', 'channel', 'access', 'value', 'Y'.repeat(12)].join('_');

let sim;
let origin;
let channel;
let kid;
let W;
const webhookHits = [];
const allOutput = [];
const made = [];

async function mkdtemp(prefix) {
  const dir = await makeTemp(prefix);
  made.push(dir);
  return dir;
}

after(async () => {
  for (const dir of made) await rm(dir, { recursive: true, force: true });
});

function sink() {
  const chunks = [];
  return { write: (s) => chunks.push(String(s)), text: () => chunks.join('') };
}

async function run(home, argv, { env = {}, stdin, commandsDir } = {}) {
  const stdout = sink();
  const stderr = sink();
  const io = { stdout, stderr, env: { AAFC_HOME: home, AAFC_TEST_MODE: '1', AAFC_NOW: String(sim.now()), ...env } };
  if (stdin !== undefined) io.stdin = Readable.from([Buffer.from(stdin, 'utf8')]);
  if (commandsDir) io.commandsDir = commandsDir;
  const code = await main(argv, io);
  const out = stdout.text();
  const err = stderr.text();
  allOutput.push(out, err);
  const lines = out.trim().split('\n').filter(Boolean);
  let json = null;
  if (argv.includes('--json') && lines.length > 0) json = JSON.parse(lines.at(-1));
  return { code, out, err, json };
}

function refused(r, reason, command) {
  const entry = REASONS.find((x) => x.word === reason);
  assert.ok(entry, reason);
  assert.equal(r.code, entry.exit, `${reason} の終了コード`);
  assert.deepEqual(Object.keys(r.json).sort(), ['command', 'detail', 'exit', 'next', 'ok', 'reason']);
  assert.equal(r.json.ok, false);
  assert.equal(r.json.command, command);
  assert.equal(r.json.reason, reason);
  assert.equal(r.json.exit, entry.exit);
  if (reason !== 'usage_invalid') assert.equal(r.json.next, entry.next);
}

async function mkHome({ config = {}, access, withKey = true } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'aafc-cmd-'));
  await writeFile(join(home, '.test-home'), '');
  await writeFile(join(home, 'config.json'), JSON.stringify({ schema: 'aafc-config/1', line: { channelId: channel.channelId, assertionKid: kid, apiBase: origin }, ...config }));
  await mkdir(join(home, 'secrets'), { mode: 0o700 });
  if (withKey) await writeFile(join(home, 'secrets', 'assertion-private-key.pem'), PEM, { mode: 0o600 });
  await mkdir(join(home, 'state'), { recursive: true });
  const acc = access ?? { schema: 'aafc-access/1', rev: 1, owner: W.owner, users: [W.owner], groups: [W.group, W.other], rooms: [], candidates: [] };
  await writeFile(join(home, 'state', 'access.json'), JSON.stringify(acc));
  return home;
}

async function textFile(content) {
  const dir = await mkdtemp(join(tmpdir(), 'aafc-text-'));
  const p = join(dir, 'body.txt');
  await writeFile(p, content);
  return p;
}

async function outboxFiles(home) {
  try {
    return (await readdir(join(home, 'state', 'outbox'))).filter((n) => n.endsWith('.json'));
  } catch {
    return [];
  }
}

before(async () => {
  sim = createLineSim({
    seed: 'commands',
    clock: () => T0,
    fetchImpl: async (url) => {
      webhookHits.push(String(url));
      const u = new URL(url);
      if (u.hostname !== BRIDGE_HOST) throw new TypeError('connect');
      if (u.pathname === '/webhook') return new Response('', { status: 200 });
      return new Response('', { status: 500 });
    },
  });
  ({ origin } = await sim.start());
  channel = sim.createChannel({ allowJoinGroups: true });
  ({ kid } = sim.registerPublicKey(channel.channelId, { ...PAIR.publicKey.export({ format: 'jwk' }), alg: 'RS256', use: 'sig' }));
  const owner = sim.createUser({ displayName: '持ち主' }).userId;
  const midori = sim.createUser({ displayName: 'みどり' }).userId;
  await sim.befriend(channel.channelId, owner);
  const group = sim.createGroup({ name: '週末の予定', members: [owner, midori] }).chatId;
  const other = sim.createGroup({ name: '発注の連絡', members: [owner, midori] }).chatId;
  await sim.inviteBot(channel.channelId, group, owner);
  await sim.inviteBot(channel.channelId, other, owner);
  W = { owner, midori, group, other };
});

after(async () => {
  const unknown = sim.requests().filter((r) => !r.known || !ALLOWED_ROUTES.has(r.route));
  const text = allOutput.join('');
  await sim.stop();
  assert.deepEqual(unknown, [], '呼ばない API を呼んでいない');
  assert.equal(text.includes(PEM.trim().split('\n')[1]), false, '秘密鍵が出力に出ない');
  assert.equal(text.includes(FAKE_ENV_VALUE), false, '予備の token が出力に出ない');
  assert.equal(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\./.test(text), false, 'JWT の形が出力に出ない');
});

// ---- send ----

test('send: 既定の設定(先出しは切ってある)では断り proactive_disabled(4)・頼みを書かない', async () => {
  const home = await mkHome();
  const r = await run(home, ['send', '--to', 'owner', '--text-file', await textFile('こんにちは'), '--json']);
  refused(r, 'proactive_disabled', 'send');
  assert.deepEqual(await outboxFiles(home), []);
  const human = await run(home, ['send', '--to', 'owner', '--text-file', await textFile('こんにちは')]);
  assert.equal(human.code, 4);
  assert.match(human.err, /proactive_disabled/);
  assert.equal(human.out, '');
});

test('send: owner の範囲の内は書く(--json の鍵・人向けの 2 行・頼みのファイルの形)', async () => {
  const home = await mkHome({ config: { proactive: { scope: 'owner' } } });
  const r = await run(home, ['send', '--to', 'owner', '--text-file', await textFile('明日 9 時に会議です'), '--json']);
  assert.equal(r.code, 0);
  assert.deepEqual(Object.keys(r.json).sort(), ['command', 'file', 'id', 'mentionCount', 'messages', 'ok', 'priority', 'to']);
  assert.equal(r.json.command, 'send');
  assert.equal(r.json.priority, 'normal');
  assert.equal(r.json.to, 'owner');
  assert.equal(r.json.messages, 1);
  assert.equal(r.json.mentionCount, 0);
  assert.equal(r.json.file, `state/outbox/${r.json.id}.json`);
  assert.match(r.json.id, /^o-20300112-031500-[0-9a-f]{6}$/);
  const item = JSON.parse(await readFile(join(home, r.json.file), 'utf8'));
  assert.equal(createSchema().validate('outbox-item', item).ok, true);
  assert.deepEqual([item.to, item.text, item.priority, item.createdAt], ['owner', '明日 9 時に会議です', 'normal', '2030-01-12T03:15:00.000Z']);
  const human = await run(home, ['send', '--to', W.owner, '--text-file', await textFile('x'), '--priority', 'urgent']);
  assert.equal(human.code, 0);
  const lines = human.out.trim().split('\n');
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^頼みました: o-[0-9a-f-]+\(urgent\)$/);
  assert.match(lines[1], /^ファイル: state\/outbox\/o-[0-9a-f-]+\.json$/);
  const outside = await run(home, ['send', '--to', W.group, '--text-file', await textFile('x'), '--json']);
  refused(outside, 'proactive_out_of_scope', 'send');
  assert.equal((await outboxFiles(home)).length, 2);
});

test('send: listed の内と外・知らない会話・持ち主が居ない', async () => {
  const unknownConv = 'C' + 'e'.repeat(32);
  const home = await mkHome({ config: { proactive: { scope: 'listed', conversations: [W.group, unknownConv] } } });
  const body = await textFile('お知らせ');
  assert.equal((await run(home, ['send', '--to', W.group, '--text-file', body, '--json'])).code, 0);
  assert.equal((await run(home, ['send', '--to', 'owner', '--text-file', body, '--json'])).code, 0);
  refused(await run(home, ['send', '--to', W.other, '--text-file', body, '--json']), 'proactive_out_of_scope', 'send');
  refused(await run(home, ['send', '--to', unknownConv, '--text-file', body, '--json']), 'conversation_unknown', 'send');
  const lonely = await mkHome({ config: { proactive: { scope: 'owner' } }, access: { schema: 'aafc-access/1', rev: 1, owner: null, users: [], groups: [], rooms: [], candidates: [] } });
  refused(await run(lonely, ['send', '--to', 'owner', '--text-file', body, '--json']), 'owner_missing', 'send');
});

test('send: 引数の形の違いは usage_invalid(2)', async () => {
  const home = await mkHome({ config: { proactive: { scope: 'owner' } } });
  const body = await textFile('x');
  const cases = [
    ['send', '--text-file', body, '--json'],
    ['send', '--to', 'owner', '--json'],
    ['send', '--to', 'someone', '--text-file', body, '--json'],
    ['send', '--to', 'owner', '--text-file', body, '--priority', 'high', '--json'],
    ['send', '--to', 'owner', '--text-file', body, '--mention', 'bad-slot=all', '--json'],
    ['send', '--to', 'owner', '--text-file', body, '--mention', 'a=' + 'X'.repeat(33), '--json'],
    ['send', '--to', 'owner', '--text-file', body, '--mention', 'a=all', '--mention', 'a=all', '--json'],
    ['send', '--to', 'owner', '--text-file', body, '--used', 'nobody', '--json'],
    ['send', '--to', 'owner', '--text-file', join(tmpdir(), 'aafc-no-such-dir', 'none.txt'), '--json'],
    ['send', 'extra', '--to', 'owner', '--text-file', body, '--json'],
  ];
  for (const argv of cases) refused(await run(home, argv), 'usage_invalid', 'send');
  assert.deepEqual(await outboxFiles(home), []);
});

test('send: 本文は標準入力からも読み、記号・改行・長い文・波かっこはそのまま・空は answer_invalid・6 通は answer_too_long', async () => {
  const home = await mkHome({ config: { proactive: { scope: 'owner' } } });
  const text = `{名前}さん "引用" \\ <b>&amp;\n\n${'長'.repeat(9000)}\n{{波}}🙂`;
  const r = await run(home, ['send', '--to', 'owner', '--text-file', '-', '--json'], { stdin: text });
  assert.equal(r.code, 0);
  assert.equal(r.json.messages, 3);
  assert.equal(JSON.parse(await readFile(join(home, r.json.file), 'utf8')).text, text);
  refused(await run(home, ['send', '--to', 'owner', '--text-file', '-', '--json'], { stdin: '' }), 'answer_invalid', 'send');
  refused(await run(home, ['send', '--to', 'owner', '--text-file', await textFile('z'.repeat(25001)), '--json']), 'answer_too_long', 'send');
  assert.equal((await outboxFiles(home)).length, 1);
});

test('send: 置き場が無ければ home_missing(3)', async () => {
  const gone = join(tmpdir(), `aafc-missing-${process.pid}-${Date.now()}`);
  refused(await run(gone, ['send', '--to', 'owner', '--text-file', await textFile('x'), '--json']), 'home_missing', 'send');
});

async function wrapperDir(peopleSource) {
  const dir = await mkdtemp(join(tmpdir(), 'aafc-cmds-'));
  const src = [`import { createSendCommand } from ${JSON.stringify(SEND_MODULE)};`, `const people = ${peopleSource};`, 'export function register(program) { program.command(createSendCommand({ loadPeople: async () => people })); }', ''].join('\n');
  await writeFile(join(dir, 'send.mjs'), src);
  return pathToFileURL(`${dir}/`);
}

test('send: 先出しのメンションの既定は不可(mention_out_of_scope)・roster なら名簿の検査を通し、断りの語をそのまま返す', async () => {
  const body = await textFile('{midori}さん、確認をお願いします');
  const closed = await mkHome({ config: { proactive: { scope: 'listed', conversations: [W.group] } } });
  refused(await run(closed, ['send', '--to', W.group, '--text-file', body, '--mention', `midori=${W.midori}`, '--json']), 'mention_out_of_scope', 'send');
  assert.deepEqual(await outboxFiles(closed), []);

  const open = await mkHome({ config: { proactive: { scope: 'listed', conversations: [W.group], mentions: 'roster' } } });
  const ok = await wrapperDir(`{ async validateMentions(a) { if (a.scope !== 'proactive' || a.conversation.type !== 'group' || a.requesterUserId !== null) throw new Error('args'); return { count: Object.keys(a.mentions).length }; } }`);
  const r = await run(open, ['send', '--to', W.group, '--text-file', body, '--mention', `midori=${W.midori}`, '--mention', 'everyone=all', '--json'], { commandsDir: ok });
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(r.json.mentionCount, 2);
  const item = JSON.parse(await readFile(join(open, r.json.file), 'utf8'));
  assert.deepEqual(item.mentions, { midori: { userId: W.midori }, everyone: { all: true } });

  const left = await wrapperDir(`{ async validateMentions() { const { ReasonError } = await import(${JSON.stringify(new URL('../lib/core/reasons.mjs', import.meta.url).href)}); throw new ReasonError('mention_target_left', 'midori'); } }`);
  refused(await run(open, ['send', '--to', W.group, '--text-file', body, '--mention', `midori=${W.midori}`, '--json'], { commandsDir: left }), 'mention_target_left', 'send');
  assert.equal((await outboxFiles(open)).length, 1);
});

async function residentCtx(home) {
  const store = createStore(home);
  const schema = createSchema();
  const config = await loadConfig(home, { store, schema });
  const env = { AAFC_TEST_MODE: '1', AAFC_NOW: String(sim.now()) };
  const clock = { ...createClock({ home, env }), sleep: async () => {} };
  const log = createLog({ store, clock, schema, stderr: { write: (s) => allOutput.push(String(s)) }, home });
  const ctx = { home, config, store, clock, log, reasons, schema, hmac, env, ports: { fetchImpl: (...a) => globalThis.fetch(...a) }, parts: {}, secrets: {} };
  ctx.parts.token = createToken(ctx);
  ctx.parts.lineClient = createLineClient(ctx);
  ctx.parts.ledger = createLedger(ctx);
  ctx.parts.piggyback = createPiggyback(ctx);
  ctx.parts.people = { validateMentions: async () => ({ count: 0 }) };
  // access の部品の口(list)の代役: 置き場の許可リストをそのまま返す。
  ctx.parts.access = { list: async () => store.readJson('state/access.json') };
  ctx.parts.delivery = createDelivery(ctx);
  return ctx;
}

test('send → 常駐の見回り: urgent の頼みは 1 回だけ Push され、台帳に 1 回ぶん・頼みは consumed へ', async () => {
  const home = await mkHome({ config: { proactive: { scope: 'owner' }, push: { selfCap: 50 } } });
  const r = await run(home, ['send', '--to', 'owner', '--text-file', await textFile('急ぎのお知らせ'), '--priority', 'urgent', '--json']);
  assert.equal(r.code, 0);
  const ctx = await residentCtx(home);
  const n = sim.sent(channel.channelId).length;
  const first = await ctx.parts.delivery.sweep();
  const second = await ctx.parts.delivery.sweep();
  assert.equal(first.imported, 1);
  assert.equal(second.imported, 0);
  const sent = sim.sent(channel.channelId).slice(n);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].messages, [{ type: 'text', text: '急ぎのお知らせ' }]);
  assert.equal((await ctx.parts.ledger.snapshot()).used, 1);
  assert.deepEqual(await readdir(join(home, 'state', 'outbox', 'consumed')), [`${r.json.id}.json`]);
});

test('同時: 別の process の aafc send と常駐の見回りが重なっても、どの頼みも 1 回だけ届き、台帳の数えが合う', async () => {
  const home = await mkHome({ config: { proactive: { scope: 'owner' }, push: { selfCap: 500 } } });
  const body = await textFile('同時の確かめ');
  const N = 8;
  const children = Array.from({ length: N }, () => {
    const child = spawn(process.execPath, [BIN, 'send', '--to', 'owner', '--text-file', body, '--priority', 'urgent', '--json'], {
      env: { PATH: process.env.PATH, AAFC_HOME: home, AAFC_TEST_MODE: '1', AAFC_NOW: String(sim.now()) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (c) => (out += c));
    return new Promise((ok) => child.on('close', (code) => ok({ code, out })));
  });
  const ctx = await residentCtx(home);
  let done = false;
  const loops = [ctx, ctx].map(async (c) => {
    while (!done) await c.parts.delivery.sweep();
  });
  const results = await Promise.all(children);
  done = true;
  await Promise.all(loops);
  await ctx.parts.delivery.sweep();
  for (const r of results) assert.equal(r.code, 0, r.out);
  const ids = results.map((r) => JSON.parse(r.out.trim().split('\n').at(-1)).id);
  assert.equal(new Set(ids).size, N);
  const consumed = (await readdir(join(home, 'state', 'outbox', 'consumed'))).sort();
  assert.deepEqual(consumed, ids.map((id) => `${id}.json`).sort());
  const snap = await ctx.parts.ledger.snapshot();
  assert.equal(snap.used, N);
  assert.equal(snap.entries.length, N);
  assert.deepEqual(snap.reserved, []);
  const deliveries = (await readFile(join(home, 'state', 'deliveries.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
  for (const id of ids) assert.equal(deliveries.filter((d) => d.id === id && d.status === 'delivered').length, 1, id);
});

// ---- quota ----

test('quota: --json の鍵と人向けの 7 行・--refresh で LINE の上限と送信数を読む(上限 × 0.9)', async () => {
  const home = await mkHome();
  const plain = await run(home, ['quota', '--json']);
  assert.equal(plain.code, 0);
  assert.deepEqual(Object.keys(plain.json).sort(), ['capReached', 'command', 'lineUsage', 'month', 'ok', 'quota', 'remaining', 'reserved', 'selfCap', 'used']);
  assert.deepEqual(plain.json.quota, { type: 'unknown', value: null, fetchedAt: null });
  assert.equal(plain.json.selfCap, null);
  assert.equal(plain.json.remaining, null);
  const refreshed = await run(home, ['quota', '--refresh', '--json']);
  assert.equal(refreshed.code, 0, refreshed.out);
  assert.deepEqual(refreshed.json.quota, { type: 'limited', value: 200, fetchedAt: '2030-01-12T03:15:00.000Z' });
  assert.equal(refreshed.json.selfCap, 180);
  assert.equal(refreshed.json.month, '2030-01');
  assert.deepEqual(Object.keys(refreshed.json.lineUsage).sort(), ['fetchedAt', 'totalUsage']);
  assert.equal(refreshed.json.remaining, 180 - Math.max(0, refreshed.json.lineUsage.totalUsage));
  const human = await run(home, ['quota']);
  const lines = human.out.trim().split('\n');
  assert.equal(lines.length, 7);
  assert.deepEqual(lines.map((l) => l.split(':')[0]), ['月', 'LINE の上限', '自前の上限', '使った数', 'LINE の実数', '残り', '上限に届いた']);
  assert.equal(lines[1], 'LINE の上限: limited 200');
  assert.equal(lines[6], '上限に届いた: いいえ');
});

test('quota: 予約の人数の合計と使った数', async () => {
  const home = await mkHome({ config: { push: { selfCap: 10 } } });
  const ctx = await residentCtx(home);
  const a = await ctx.parts.ledger.reserve({ to: W.group, kind: 'answer', recipients: 2 });
  await ctx.parts.ledger.commit(a.key, {});
  await ctx.parts.ledger.reserve({ to: W.owner, kind: 'proactive', recipients: 1 });
  const r = await run(home, ['quota', '--json']);
  assert.deepEqual([r.json.used, r.json.reserved, r.json.selfCap, r.json.remaining, r.json.capReached], [2, 1, 10, 7, false]);
  assert.match((await run(home, ['quota'])).out, /使った数: 2\(予約 1\)/);
});

test('quota: 断られる例(LINE の失敗・token が出せない・置き場が無い・引数・設定の形)', async () => {
  const home = await mkHome();
  sim.failNext({ route: 'quota', status: 500 });
  refused(await run(home, ['quota', '--refresh', '--json']), 'line_api_error', 'quota');
  const noKey = await mkHome({ withKey: false });
  refused(await run(noKey, ['quota', '--refresh', '--json']), 'token_issue_failed', 'quota');
  assert.equal((await run(noKey, ['quota', '--json'])).code, 0, '--refresh が無ければ LINE を呼ばない');
  const envOnly = await mkHome({ withKey: false });
  assert.equal((await run(envOnly, ['quota', '--refresh', '--json'], { env: { [ENV_NAME]: FAKE_ENV_VALUE } })).code, 3, '作り物の token は模擬に断られる');
  refused(await run(join(tmpdir(), `aafc-missing-q-${process.pid}`), ['quota', '--json']), 'home_missing', 'quota');
  refused(await run(home, ['quota', 'extra', '--json']), 'usage_invalid', 'quota');
  refused(await run(home, ['quota', '--bogus', '--json']), 'usage_invalid', 'quota');
  const broken = await mkHome({ config: { push: { capRatio: 2 } } });
  refused(await run(broken, ['quota', '--json']), 'config_invalid', 'quota');
});

// ---- webhook ----

test('webhook set/get/test: bridge.url から /webhook の URL を作り、設定・一致・検証が通る', async () => {
  const home = await mkHome({ config: { bridge: { url: BRIDGE_WSS } } });
  const expected = BRIDGE_WEBHOOK;
  assert.equal(webhookUrlFromBridge('wss://bridge.example.com/ws?x=1#y'), expected);
  assert.equal(webhookUrlFromBridge('ws://bridge.example.com:8080'), 'http://bridge.example.com:8080/webhook');
  assert.equal(webhookUrlFromBridge('ftp://x.example.com'), null);
  assert.equal(webhookUrlFromBridge(''), null);
  sim.setWebhookUse(channel.channelId, true);
  const set = await run(home, ['webhook', 'set', '--json']);
  assert.equal(set.code, 0, set.out);
  assert.deepEqual(set.json, { ok: true, command: 'webhook', endpoint: expected, changed: true });
  assert.equal((await run(home, ['webhook', 'set', '--json'])).json.changed, false);
  assert.equal((await run(home, ['webhook', 'set'])).out.trim(), `設定しました: ${expected}`);
  const get = await run(home, ['webhook', 'get', '--json']);
  assert.deepEqual(get.json, { ok: true, command: 'webhook', endpoint: expected, active: true, matchesConfig: true });
  assert.deepEqual((await run(home, ['webhook', 'get'])).out.trim().split('\n'), [`URL: ${expected}`, '利用: 入', '設定との一致: はい']);
  const hits = webhookHits.length;
  const t = await run(home, ['webhook', 'test', '--json']);
  assert.deepEqual(t.json, { ok: true, command: 'webhook', success: true, statusCode: 200, reason: 'OK' });
  assert.equal(webhookHits.length, hits + 1);
  assert.equal((await run(home, ['webhook', 'test'])).out.trim(), '検証: 成功');
});

test('webhook: 一致しない時は get が 0 のまま matchesConfig false・test は webhook_url_mismatch(4)', async () => {
  const home = await mkHome({ config: { bridge: { url: BRIDGE_WSS } } });
  const other = 'https://bridge.example.com/other';
  const set = await run(home, ['webhook', 'set', '--url', other, '--json']);
  assert.equal(set.json.endpoint, other);
  const get = await run(home, ['webhook', 'get', '--json']);
  assert.equal(get.code, 0);
  assert.equal(get.json.matchesConfig, false);
  sim.setWebhookUse(channel.channelId, false);
  assert.deepEqual((await run(home, ['webhook', 'get'])).out.trim().split('\n').slice(1), ['利用: 切', '設定との一致: いいえ']);
  assert.equal((await run(home, ['webhook', 'get', '--json'])).json.active, false);
  const hits = webhookHits.length;
  refused(await run(home, ['webhook', 'test', '--json']), 'webhook_url_mismatch', 'webhook');
  assert.equal(webhookHits.length, hits, '一致しない時は検証の API を呼ばない');
});

test('webhook test の失敗: 受け取り役につながらない → webhook_test_failed(4)と状態コード・検証の API の 5xx は line_api_error', async () => {
  const unreachable = await mkHome({ config: { bridge: { url: 'wss://unreachable.example.com/ws' } } });
  await run(unreachable, ['webhook', 'set', '--json']);
  const down = await run(unreachable, ['webhook', 'test', '--json']);
  refused(down, 'webhook_test_failed', 'webhook');
  assert.equal(down.json.detail, '検証: 失敗(0) COULD_NOT_CONNECT');
  const human = await run(unreachable, ['webhook', 'test']);
  assert.match(human.err, /webhook_test_failed/);
  assert.match(human.err, /検証: 失敗\(0\)/);
  sim.failNext({ route: 'webhookTest', status: 500 });
  refused(await run(unreachable, ['webhook', 'test', '--json']), 'line_api_error', 'webhook');
});

test('webhook test の失敗: 受け取り役が 200 以外 → ERROR_STATUS_CODE と状態コード', async () => {
  const home = await mkHome({ config: { bridge: { url: BRIDGE_WSS } } });
  await run(home, ['webhook', 'set', '--json']);
  const sim500 = createLineSim({ seed: 'commands-500', clock: () => T0, fetchImpl: async () => new Response('', { status: 503 }) });
  const started = await sim500.start();
  try {
    const ch = sim500.createChannel();
    const k = sim500.registerPublicKey(ch.channelId, { ...PAIR.publicKey.export({ format: 'jwk' }), alg: 'RS256', use: 'sig' }).kid;
    const h = await mkdtemp(join(tmpdir(), 'aafc-cmd-500-'));
    await writeFile(join(h, '.test-home'), '');
    await writeFile(join(h, 'config.json'), JSON.stringify({ schema: 'aafc-config/1', line: { channelId: ch.channelId, assertionKid: k, apiBase: started.origin }, bridge: { url: BRIDGE_WSS } }));
    await mkdir(join(h, 'secrets'), { mode: 0o700 });
    await writeFile(join(h, 'secrets', 'assertion-private-key.pem'), PEM, { mode: 0o600 });
    assert.equal((await run(h, ['webhook', 'set', '--json'])).code, 0);
    const r = await run(h, ['webhook', 'test', '--json']);
    refused(r, 'webhook_test_failed', 'webhook');
    assert.equal(r.json.detail, '検証: 失敗(503) ERROR_STATUS_CODE');
    assert.deepEqual(sim500.requests().filter((x) => !x.known || !ALLOWED_ROUTES.has(x.route)), []);
  } finally {
    await sim500.stop();
  }
});

test('webhook: 断られる例(引数・bridge.url が無い・置き場が無い・LINE の失敗)', async () => {
  const home = await mkHome();
  refused(await run(home, ['webhook', '--json']), 'usage_invalid', 'webhook');
  refused(await run(home, ['webhook', 'remove', '--json']), 'usage_invalid', 'webhook');
  refused(await run(home, ['webhook', 'get', '--url', 'https://x.example.com/webhook', '--json']), 'usage_invalid', 'webhook');
  refused(await run(home, ['webhook', 'set', '--url', 'ftp://x.example.com/webhook', '--json']), 'usage_invalid', 'webhook');
  refused(await run(home, ['webhook', 'set', '--url', 'not a url', '--json']), 'usage_invalid', 'webhook');
  refused(await run(home, ['webhook', 'set', '--json']), 'config_invalid', 'webhook');
  refused(await run(home, ['webhook', 'test', '--json']), 'config_invalid', 'webhook');
  refused(await run(join(tmpdir(), `aafc-missing-w-${process.pid}`), ['webhook', 'get', '--json']), 'home_missing', 'webhook');
  sim.failNext({ route: 'webhookGet', status: 500 });
  refused(await run(home, ['webhook', 'get', '--json']), 'line_api_error', 'webhook');
  const noKey = await mkHome({ withKey: false });
  refused(await run(noKey, ['webhook', 'get', '--json']), 'token_issue_failed', 'webhook');
});
