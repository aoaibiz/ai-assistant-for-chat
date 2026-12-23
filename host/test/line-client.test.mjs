// line-client: 呼んでよい口だけを持つ事と、各口の通る例・断られる例(模擬の LINE が相手)。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, mkdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync } from 'node:crypto';
import { createStore } from '../lib/core/store.mjs';
import { createSchema } from '../lib/core/schema.mjs';
import { loadConfig } from '../lib/core/config.mjs';
import { createClock } from '../lib/core/clock.mjs';
import { createLog } from '../lib/core/log.mjs';
import * as reasons from '../lib/core/reasons.mjs';
import * as hmac from '../lib/core/hmac.mjs';
import { createLineSim } from '../../conformance/sim/line-sim.mjs';
import { createLineClient, LINE_CLIENT_METHODS, slotNamesOf } from '../lib/parts/line-client.mjs';
import { createToken } from '../lib/parts/token.mjs';

const T0 = Date.UTC(2030, 0, 12, 3, 15, 0);
const ALLOWED_ROUTES = new Set(['token', 'reply', 'push', 'quota', 'consumption', 'botInfo', 'groupSummary', 'groupMemberCount', 'groupMemberProfile', 'roomMemberCount', 'roomMemberProfile', 'webhookSet', 'webhookGet', 'webhookTest']);
const PAIR = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = PAIR.privateKey.export({ format: 'pem', type: 'pkcs8' });
const RETRY_KEY = ['123e4567', 'e89b', '42d3', 'a456', '426614174000'].join('-');

let sim;
let origin;
let channel;
let kid;
let world;

const made = [];
after(async () => {
  for (const dir of made) await rm(dir, { recursive: true, force: true });
});

async function mkHome(config) {
  const home = await mkdtemp(join(tmpdir(), 'aafc-line-client-'));
  made.push(home);
  await writeFile(join(home, '.test-home'), '');
  await writeFile(join(home, 'config.json'), JSON.stringify({ schema: 'aafc-config/1', ...config }));
  await mkdir(join(home, 'secrets'), { mode: 0o700 });
  await writeFile(join(home, 'secrets', 'assertion-private-key.pem'), PEM, { mode: 0o600 });
  return home;
}

async function makeClient({ fetchImpl, configExtra = {} } = {}) {
  const home = await mkHome({ line: { channelId: channel.channelId, assertionKid: kid, apiBase: origin }, ...configExtra });
  const store = createStore(home);
  const schema = createSchema();
  const config = await loadConfig(home, { store, schema });
  const env = { AAFC_TEST_MODE: '1', AAFC_NOW: String(sim.now()) };
  const clock = { ...createClock({ home, env }), sleep: async () => {} };
  const errs = [];
  const log = createLog({ store, clock, schema, stderr: { write: (s) => errs.push(String(s)) }, home });
  const ctx = { home, config, store, clock, log, reasons, schema, hmac, env, ports: { fetchImpl: fetchImpl ?? ((...a) => globalThis.fetch(...a)) }, parts: {}, secrets: {} };
  ctx.parts.token = createToken(ctx);
  ctx.parts.lineClient = createLineClient(ctx);
  return { ctx, lc: ctx.parts.lineClient, home, errs };
}

before(async () => {
  sim = createLineSim({ seed: 'line-client', clock: () => T0 });
  ({ origin } = await sim.start());
  channel = sim.createChannel({ allowJoinGroups: true });
  ({ kid } = sim.registerPublicKey(channel.channelId, { ...PAIR.publicKey.export({ format: 'jwk' }), alg: 'RS256', use: 'sig' }));
  const owner = sim.createUser({ displayName: '持ち主' }).userId;
  const midori = sim.createUser({ displayName: 'みどり' }).userId;
  await sim.befriend(channel.channelId, owner);
  const group = sim.createGroup({ name: '週末の予定', members: [owner, midori] }).chatId;
  await sim.inviteBot(channel.channelId, group, owner);
  world = { owner, midori, group };
});

after(async () => {
  const unknown = sim.requests().filter((r) => !r.known || !ALLOWED_ROUTES.has(r.route));
  await sim.stop();
  assert.deepEqual(unknown, [], '呼ばない API を呼んでいない');
});

test('口の一覧は呼んでよい API だけで、一斉の送信・オーディエンス・統計・リッチメニュー・利用者の一覧の口が無い', async () => {
  const { lc } = await makeClient();
  assert.deepEqual(Object.keys(lc).sort(), [...LINE_CLIENT_METHODS].sort());
  const src = await readFile(new URL('../lib/parts/line-client.mjs', import.meta.url), 'utf8');
  for (const word of ['multicast', 'broadcast', 'narrowcast', 'audience', 'insight', 'richmenu', 'followers']) {
    assert.equal(src.toLowerCase().includes(word), false, word);
  }
});

test('bot の情報・上限・送信数・グループの概要・人数・1 人のプロフィール(通る例)', async () => {
  const { lc } = await makeClient();
  const info = await lc.botInfo();
  assert.match(info.userId, /^U[0-9a-f]{32}$/);
  assert.deepEqual(await lc.quota(), { type: 'limited', value: 200 });
  assert.deepEqual(await lc.consumption(), { totalUsage: 0 });
  assert.deepEqual(await lc.groupSummary(world.group), { groupName: '週末の予定' });
  assert.equal(await lc.memberCount('group', world.group), 2);
  assert.deepEqual(await lc.memberProfile('group', world.group, world.midori), { displayName: 'みどり' });
  sim.setQuota(channel.channelId, { type: 'none' });
  assert.deepEqual(await lc.quota(), { type: 'none', value: null });
  sim.setQuota(channel.channelId, { type: 'limited', value: 200 });
});

test('人数が取れない(口が使えない・形の違う ID・種類の違い)は push_recipients_unknown・居ない人のプロフィールは null', async () => {
  const { lc } = await makeClient();
  sim.setApiAvailability(channel.channelId, 'groupMemberCount', false);
  try {
    await assert.rejects(lc.memberCount('group', world.group), (e) => e.reason === 'push_recipients_unknown' && e.status === 403);
  } finally {
    sim.setApiAvailability(channel.channelId, 'groupMemberCount', true);
  }
  await assert.rejects(lc.memberCount('group', 'C' + 'z'.repeat(32)), (e) => e.reason === 'push_recipients_unknown');
  await assert.rejects(lc.memberCount('user', world.owner), (e) => e.reason === 'push_recipients_unknown');
  const stranger = sim.createUser({ displayName: '佐藤' }).userId;
  assert.equal(await lc.memberProfile('group', world.group, stranger), null);
});

test('Push: 200 は accepted が false・同じ再送の鍵の 2 回目は 409 で accepted が true・送ったのは 1 回', async () => {
  const { lc } = await makeClient();
  const before = sim.sent(channel.channelId).length;
  const first = await lc.push(world.owner, [lc.textMessage('お知らせ')], RETRY_KEY);
  assert.deepEqual(first, { status: 200, accepted: false });
  const again = await lc.push(world.owner, [lc.textMessage('お知らせ')], RETRY_KEY);
  assert.deepEqual(again, { status: 409, accepted: true });
  assert.equal(sim.sent(channel.channelId).length, before + 1);
});

test('Push の失敗: 4xx は status つきの line_api_error・5xx は transient・網の失敗は status null', async () => {
  const { lc } = await makeClient();
  await assert.rejects(lc.push('U' + 'f'.repeat(32), [lc.textMessage('x')]), (e) => e.reason === 'line_api_error' && e.status === 400 && e.transient === false);
  sim.failNext({ route: 'push', status: 503 });
  await assert.rejects(lc.push(world.owner, [lc.textMessage('x')]), (e) => e.reason === 'line_api_error' && e.status === 503 && e.transient === true);
  const broken = await makeClient({
    fetchImpl: async (url, init) => {
      if (String(url).endsWith('message/push')) throw Object.assign(new Error('socket'), { name: 'TypeError' });
      return globalThis.fetch(url, init);
    },
  });
  await assert.rejects(broken.lc.push(world.owner, [broken.lc.textMessage('x')]), (e) => e.reason === 'line_api_error' && e.status === null && e.transient === true);
});

test('Reply: 知らない返信のトークンは reply_rejected(400)・5xx は line_api_error', async () => {
  const { lc } = await makeClient();
  await assert.rejects(lc.reply('x'.repeat(32), [lc.textMessage('こんにちは')]), (e) => e.reason === 'reply_rejected' && e.status === 400);
  sim.failNext({ route: 'reply', status: 500 });
  await assert.rejects(lc.reply('x'.repeat(32), [lc.textMessage('こんにちは')]), (e) => e.reason === 'line_api_error' && e.status === 500);
});

test('Reply: 出来事の返信のトークンで 1 回だけ送れる', async () => {
  const { lc } = await makeClient();
  const said = await sim.say({ channelId: channel.channelId, userId: world.owner, text: '今日の予定は?' });
  const ev = sim.eventLog(channel.channelId).find((r) => r.event.webhookEventId === said.eventId).event;
  assert.deepEqual(await lc.reply(ev.replyToken, [lc.textMessage('答えです')]), { status: 200 });
  await assert.rejects(lc.reply(ev.replyToken, [lc.textMessage('2 回目')]), (e) => e.reason === 'reply_rejected');
});

test('テキストとテキスト v2: substitution にはその本文に在る置き場だけ・波かっこの 2 重は置き場にしない', async () => {
  const { lc } = await makeClient();
  assert.deepEqual(lc.textMessage('a{b}c'), { type: 'text', text: 'a{b}c' });
  const mentions = { midori: { userId: world.midori }, all: { all: true }, other: { userId: world.owner } };
  const m = lc.textV2Message('{midori}さん {{確認}} と {all}', mentions);
  assert.equal(m.type, 'textV2');
  assert.deepEqual(Object.keys(m.substitution).sort(), ['all', 'midori']);
  assert.deepEqual(m.substitution.midori, { type: 'mention', mentionee: { type: 'user', userId: world.midori } });
  assert.deepEqual(m.substitution.all, { type: 'mention', mentionee: { type: 'all' } });
  assert.deepEqual(slotNamesOf('{{x}} {a_1} {a_1} {b}}} {bad-name}'), ['a_1', 'b']);
  const r = await lc.push(world.group, [m], null);
  assert.equal(r.status, 200);
});

test('Webhook の URL: 設定・取得・検証の口(未設定の取得は endpoint が null)', async () => {
  const { lc } = await makeClient();
  const before = await lc.getWebhookEndpoint();
  assert.equal(typeof before.active, 'boolean');
  assert.deepEqual(await lc.setWebhookEndpoint('https://example.com/webhook'), {});
  const got = await lc.getWebhookEndpoint();
  assert.equal(got.endpoint, 'https://example.com/webhook');
  sim.failNext({ route: 'webhookTest', status: 500 });
  await assert.rejects(lc.testWebhookEndpoint(), (e) => e.reason === 'line_api_error' && e.status === 500);
  await assert.rejects(lc.setWebhookEndpoint('not a url'), (e) => e.reason === 'line_api_error' && e.status === 400);
});

test('token の発行の失敗は token_issue_failed で、返りの本文と JWT を detail に出さない', async () => {
  const { lc, errs } = await makeClient();
  const fakeJwt = ['eyJhbGciOiJSUzI1NiJ9', 'eyJ4IjoxfQ', 'c2lnbmF0dXJl'].join('.');
  await assert.rejects(lc.issueToken(fakeJwt), (e) => e.reason === 'token_issue_failed' && !String(e.detail).includes(fakeJwt) && !e.message.includes(fakeJwt));
  assert.equal(errs.join('').includes(fakeJwt), false);
});

test('認証の token は Authorization のヘッダーにだけ載り、本文と URL に載らない', async () => {
  const seen = [];
  const { lc, ctx } = await makeClient({
    fetchImpl: async (url, init) => {
      seen.push({ url: String(url), headers: { ...init.headers }, body: init.body ?? '' });
      return globalThis.fetch(url, init);
    },
  });
  await lc.botInfo();
  const token = await ctx.parts.token.getAccessToken();
  const api = seen.filter((s) => new URL(s.url).pathname.startsWith(['', 'v2', 'bot', ''].join('/')));
  assert.ok(api.length >= 1);
  for (const s of api) {
    assert.equal(s.headers.authorization, `Bearer ${token}`);
    assert.equal(s.url.includes(token), false);
    assert.equal(String(s.body).includes(token), false);
  }
});
