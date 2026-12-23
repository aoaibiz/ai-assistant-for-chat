// delivery: 届け方の順の全部の分かれ道(相乗り → Reply → Push → 待ち)・先出し・見回り・部品の口(模擬の LINE が相手)。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, mkdir, readFile, readdir, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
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
import * as deliveryMod from '../lib/parts/delivery.mjs';
import * as ledgerMod from '../lib/parts/ledger.mjs';
import * as piggybackMod from '../lib/parts/piggyback.mjs';
import * as lineClientMod from '../lib/parts/line-client.mjs';
import * as tokenMod from '../lib/parts/token.mjs';

const { createDelivery, splitText, slotNames, checkProactiveScope, DELIVERIES_FILE } = deliveryMod;
const T0 = Date.UTC(2030, 0, 12, 3, 15, 0);
const PAIR = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = PAIR.privateKey.export({ format: 'pem', type: 'pkcs8' });
const ALLOWED_ROUTES = new Set(['token', 'reply', 'push', 'quota', 'consumption', 'botInfo', 'groupSummary', 'groupMemberCount', 'groupMemberProfile', 'roomMemberCount', 'roomMemberProfile', 'webhookSet', 'webhookGet', 'webhookTest']);
const DELIVERY_KEYS = ['at', 'conversationId', 'id', 'kind', 'mentionCount', 'mergedInto', 'reason', 'recipients', 'retryKey', 'status', 'usedPeople', 'via'];

let sim;
let origin;
let channel;
let kid;
let issued;
let W;
let seq = 0;
const made = [];

after(async () => {
  for (const dir of made) await rm(dir, { recursive: true, force: true });
});

const nextId = (head = 'q') => `${head}-20300112-031500-${(++seq).toString(16).padStart(6, '0')}`;

before(async () => {
  sim = createLineSim({ seed: 'delivery', clock: () => T0 });
  ({ origin } = await sim.start());
  channel = sim.createChannel({ allowJoinGroups: true });
  ({ kid } = sim.registerPublicKey(channel.channelId, { ...PAIR.publicKey.export({ format: 'jwk' }), alg: 'RS256', use: 'sig' }));
  sim.setQuota(channel.channelId, { type: 'none' });
  const owner = sim.createUser({ displayName: '持ち主' }).userId;
  const midori = sim.createUser({ displayName: 'みどり' }).userId;
  const sato = sim.createUser({ displayName: '佐藤' }).userId;
  await sim.befriend(channel.channelId, owner);
  const group = sim.createGroup({ name: '週末の予定', members: [owner, midori, sato] }).chatId;
  const other = sim.createGroup({ name: '発注の連絡', members: [owner, sato] }).chatId;
  await sim.inviteBot(channel.channelId, group, owner);
  await sim.inviteBot(channel.channelId, other, owner);
  W = { owner, midori, sato, group, other };
  const h = await setup();
  issued = await h.realToken.getAccessToken();
});

after(async () => {
  const unknown = sim.requests().filter((r) => !r.known || !ALLOWED_ROUTES.has(r.route));
  await sim.stop();
  assert.deepEqual(unknown, [], '呼ばない API を 1 回も呼んでいない');
});

async function setup({ config = {}, access, people } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'aafc-delivery-'));
  made.push(home);
  await writeFile(join(home, '.test-home'), '');
  await writeFile(join(home, 'config.json'), JSON.stringify({ schema: 'aafc-config/1', line: { channelId: channel.channelId, assertionKid: kid, apiBase: origin }, ...config }));
  await mkdir(join(home, 'secrets'), { mode: 0o700 });
  await writeFile(join(home, 'secrets', 'assertion-private-key.pem'), PEM, { mode: 0o600 });
  await mkdir(join(home, 'state'), { recursive: true });
  const acc = access ?? { schema: 'aafc-access/1', rev: 1, owner: W?.owner ?? null, users: W ? [W.owner] : [], groups: W ? [W.group, W.other] : [], rooms: [], candidates: [] };
  await writeFile(join(home, 'state', 'access.json'), JSON.stringify(acc));
  const store = createStore(home);
  const schema = createSchema();
  const cfg = await loadConfig(home, { store, schema });
  const env = { AAFC_TEST_MODE: '1', AAFC_NOW: String(sim.now()) };
  const clock = { ...createClock({ home, env }), sleep: async () => {} };
  const errs = [];
  const log = createLog({ store, clock, schema, stderr: { write: (s) => errs.push(String(s)) }, home });
  const pushKeys = [];
  const fetchImpl = async (url, init) => {
    if (String(url).endsWith('message/push')) pushKeys.push(init.headers['x-line-retry-key'] ?? null);
    return globalThis.fetch(url, init);
  };
  const ctx = { home, config: cfg, store, clock, log, reasons, schema, hmac, env, ports: { fetchImpl }, parts: {}, secrets: {} };
  const peopleCalls = [];
  const realToken = tokenMod.createToken(ctx);
  ctx.parts.token = issued ? { getAccessToken: async () => issued, buildAssertion: realToken.buildAssertion, cacheState: realToken.cacheState } : realToken;
  ctx.parts.lineClient = lineClientMod.createLineClient(ctx);
  ctx.parts.ledger = ledgerMod.createLedger(ctx);
  ctx.parts.piggyback = piggybackMod.createPiggyback(ctx);
  // access の部品の口(list)の代役: 置き場の許可リストをそのまま返す。
  ctx.parts.access = { list: async () => store.readJson('state/access.json') };
  ctx.parts.people = people ?? {
    async validateMentions(args) {
      peopleCalls.push(args);
      return { count: Object.keys(args.mentions).length };
    },
  };
  ctx.parts.delivery = createDelivery(ctx);
  if (issued) log.addSecret(issued);
  return { home, ctx, env, d: ctx.parts.delivery, ledger: ctx.parts.ledger, pb: ctx.parts.piggyback, pushKeys, peopleCalls, errs, realToken };
}

function sync(h) {
  h.env.AAFC_NOW = String(sim.now());
}

function tick(h, ms) {
  sim.advance(ms);
  sync(h);
}

async function eventFrom(opts) {
  const said = await sim.say({ channelId: channel.channelId, ...opts });
  return sim.eventLog(channel.channelId).find((r) => r.event.webhookEventId === said.eventId).event;
}

function questionFor(ev, id, conv) {
  return { id, conversation: conv, eventTimestamp: new Date(ev ? ev.timestamp : sim.now()).toISOString() };
}

async function deliveries(h) {
  let text = '';
  try {
    text = await readFile(join(h.home, DELIVERIES_FILE), 'utf8');
  } catch {
    return [];
  }
  return text.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

const sentSince = (n) => sim.sent(channel.channelId).slice(n);
const sentCount = () => sim.sent(channel.channelId).length;
const userConv = () => ({ type: 'user', id: W.owner });
const groupConv = () => ({ type: 'group', id: W.group });

// ---- 本文を分ける ----

test('splitText: 5,000 字まで 1 通・段落の切れ目で前から詰める・UTF-16 で数える・サロゲートと置き場の中で切らない', () => {
  assert.deepEqual(splitText('a'.repeat(5000)), ['a'.repeat(5000)]);
  const p = 'あ'.repeat(3000);
  assert.deepEqual(splitText(`${p}\n\n${p}`), [p, p]);
  assert.deepEqual(splitText(`${'a'.repeat(2000)}\n\n${'b'.repeat(2000)}\n\n${'c'.repeat(2000)}`).map((s) => s.length), [4002, 2000]);
  const emoji = `${'a'.repeat(4999)}🙂b`;
  const parts = splitText(emoji);
  assert.deepEqual(parts.map((s) => s.length), [4999, 3]);
  assert.equal(parts.join(''), emoji);
  const slot = `${'a'.repeat(4997)}{midori}c`;
  const cut = splitText(slot);
  assert.equal(cut[0], 'a'.repeat(4997));
  assert.equal(cut[1], '{midori}c');
  const lines = `${'x'.repeat(3000)}\n${'y'.repeat(3000)}`;
  assert.deepEqual(splitText(lines), ['x'.repeat(3000), 'y'.repeat(3000)]);
  assert.equal(splitText('z'.repeat(25001)).length, 6);
  assert.deepEqual(slotNames('{a} {{b}} {c}} {a}'), ['a', 'c']);
});

// ---- 部品の口が契約の付録と同じ ----

function ids(text) {
  const stripped = text.replace(/'[^']*'|"[^"]*"/g, '').replace(/=\s*(\{\s*\}|\[\s*\]|null|undefined|true|false|[0-9]+)/g, '');
  return [...stripped.matchAll(/[A-Za-z_$][\w$]*/g)].map((m) => m[0]);
}

function paramsOf(fn) {
  const src = fn.toString();
  const open = src.indexOf('(');
  let depth = 0;
  let i = open;
  for (; i < src.length; i += 1) {
    if (src[i] === '(') depth += 1;
    else if (src[i] === ')') {
      depth -= 1;
      if (depth === 0) break;
    }
  }
  return ids(src.slice(open + 1, i));
}

function appendix(title) {
  const md = readFileSync(new URL('../../spec/cli.md', import.meta.url), 'utf8');
  const start = md.indexOf(`**${title}**(\``);
  assert.ok(start > 0, title);
  const end = md.indexOf('\n**', start + 4);
  const block = md.slice(start, end);
  const factory = /`(create[A-Za-z]+)\(ctx\)`/.exec(block)[1];
  const sigs = [];
  for (const line of block.split('\n')) {
    if (!line.startsWith('| `')) continue;
    for (const m of line.split('|')[1].matchAll(/`([A-Za-z][A-Za-z0-9]*)\(([^`]*)\)`/g)) sigs.push({ name: m[1], params: ids(m[2]) });
  }
  return { factory, sigs };
}

test('部品の口の名前と引数が、契約 spec/cli.md の付録 A.2 と同じ(5 部品)', async () => {
  const h = await setup();
  const table = [
    ['delivery', deliveryMod, h.ctx.parts.delivery],
    ['ledger', ledgerMod, h.ctx.parts.ledger],
    ['piggyback', piggybackMod, h.ctx.parts.piggyback],
    ['line-client', lineClientMod, h.ctx.parts.lineClient],
    ['token', tokenMod, h.realToken],
  ];
  for (const [title, mod, part] of table) {
    const { factory, sigs } = appendix(title);
    assert.equal(typeof mod[factory], 'function', factory);
    assert.deepEqual(Object.keys(part).sort(), sigs.map((s) => s.name).sort(), title);
    for (const s of sigs) {
      const got = paramsOf(part[s.name]);
      assert.deepEqual(got, s.params, `${title}.${s.name}`);
    }
  }
});

// ---- Reply ----

test('Reply: 窓の内(出来事の時刻から)なら Reply で 1 回・台帳は使わない・配達の記録は決まった欄だけで本文が無い', async () => {
  const h = await setup({ config: { push: { selfCap: 50 } } });
  const ev = await eventFrom({ userId: W.owner, text: '明日の天気は?' });
  sync(h);
  const id = nextId();
  const n = sentCount();
  const text = '晴れの予報です。{記号}"\\<>&\n改行も';
  const r = await h.d.deliverAnswer({ event: ev, question: questionFor(ev, id, userConv()), answer: { id, text, usedPeople: [W.owner] } });
  assert.deepEqual(r, { status: 'delivered', via: 'reply', reason: null });
  const sent = sentSince(n);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].kind, 'reply');
  assert.deepEqual(sent[0].messages, [{ type: 'text', text }]);
  assert.equal((await h.ledger.snapshot()).used, 0);
  const rows = await deliveries(h);
  assert.deepEqual(rows.map((row) => [row.status, row.via, row.retryKey]), [['sending', 'reply', null], ['delivered', 'reply', null]]);
  for (const row of rows) assert.deepEqual(Object.keys(row).sort(), DELIVERY_KEYS);
  assert.deepEqual(rows[1].usedPeople, [W.owner]);
  assert.equal((await readFile(join(h.home, DELIVERIES_FILE), 'utf8')).includes('晴れ'), false);
});

test('Reply の窓の境目: ちょうど replyWindowMs は Reply・1 ミリ秒 越えは Reply を試さず Push', async () => {
  const h = await setup({ config: { push: { selfCap: 50 }, delivery: { replyWindowMs: 30000 } } });
  const ev1 = await eventFrom({ userId: W.owner, text: '一' });
  const ev2 = await eventFrom({ userId: W.owner, text: '二' });
  h.env.AAFC_NOW = String(ev1.timestamp + 30000);
  const a = nextId();
  assert.equal((await h.d.deliverAnswer({ event: ev1, question: questionFor(ev1, a, userConv()), answer: { id: a, text: 'ちょうど' } })).via, 'reply');
  h.env.AAFC_NOW = String(ev2.timestamp + 30001);
  const b = nextId();
  const n = sentCount();
  const r = await h.d.deliverAnswer({ event: ev2, question: questionFor(ev2, b, userConv()), answer: { id: b, text: '越え' } });
  assert.deepEqual(r, { status: 'delivered', via: 'push', reason: null });
  assert.deepEqual(sentSince(n).map((s) => s.kind), ['push']);
  sync(h);
});

test('Reply が断られたら Push へ: 使用済みの返信のトークン・期限切れの返信のトークン', async () => {
  const h = await setup({ config: { push: { selfCap: 50 }, delivery: { replyWindowMs: 600000 } } });
  const ev = await eventFrom({ userId: W.owner, text: '質問' });
  sync(h);
  const a = nextId();
  assert.equal((await h.d.deliverAnswer({ event: ev, question: questionFor(ev, a, userConv()), answer: { id: a, text: '1 つ目' } })).via, 'reply');
  const b = nextId();
  assert.deepEqual(await h.d.deliverAnswer({ event: ev, question: questionFor(ev, b, userConv()), answer: { id: b, text: '2 つ目' } }), { status: 'delivered', via: 'push', reason: null });
  const old = await eventFrom({ userId: W.owner, text: '古い質問' });
  tick(h, 61000);
  const c = nextId();
  const n = sentCount();
  assert.equal((await h.d.deliverAnswer({ event: old, question: questionFor(old, c, userConv()), answer: { id: c, text: '遅い答え' } })).via, 'push');
  assert.deepEqual(sentSince(n).map((s) => s.kind), ['push']);
});

// ---- Push と台帳 ----

test('上限が読めない(selfCap も無い)時は送らず ready と相乗りの待ち(push_quota_unknown)', async () => {
  const h = await setup();
  const id = nextId();
  const n = sentCount();
  const r = await h.d.deliverAnswer({ event: null, question: questionFor(null, id, userConv()), answer: { id, text: '待つ答え' } });
  assert.deepEqual(r, { status: 'ready', via: null, reason: 'push_quota_unknown' });
  assert.equal(sentCount(), n);
  const waiting = await h.pb.peek(W.owner);
  assert.deepEqual(waiting.map((w) => [w.id, w.priority, w.kind]), [[id, 'normal', 'answer']]);
  assert.equal((await deliveries(h)).at(-1).status, 'ready');
});

test('上限ちょうどは送り、1 つ越えは送らない(push_cap_reached)・グループは人数の実数で数える', async () => {
  const h = await setup({ config: { push: { selfCap: 4 } } });
  const g = nextId();
  assert.equal((await h.d.deliverAnswer({ question: questionFor(null, g, groupConv()), answer: { id: g, text: 'グループへ' } })).via, 'push');
  let snap = await h.ledger.snapshot();
  assert.equal(snap.used, 3);
  assert.equal(snap.entries[0].recipients, 3);
  const a = nextId();
  assert.equal((await h.d.deliverAnswer({ question: questionFor(null, a, userConv()), answer: { id: a, text: 'ちょうど 4' } })).via, 'push');
  const b = nextId();
  const n = sentCount();
  assert.deepEqual(await h.d.deliverAnswer({ question: questionFor(null, b, userConv()), answer: { id: b, text: '越え' } }), { status: 'ready', via: null, reason: 'push_cap_reached' });
  assert.equal(sentCount(), n);
  snap = await h.ledger.snapshot();
  assert.equal(snap.used, 4);
  assert.equal(snap.capReached, true);
});

test('人数が取れない時は送らない(push_recipients_unknown)', async () => {
  const h = await setup({ config: { push: { selfCap: 50 } } });
  sim.setApiAvailability(channel.channelId, 'groupMemberCount', false);
  try {
    const id = nextId();
    const n = sentCount();
    assert.deepEqual(await h.d.deliverAnswer({ question: questionFor(null, id, groupConv()), answer: { id, text: 'x' } }), { status: 'ready', via: null, reason: 'push_recipients_unknown' });
    assert.equal(sentCount(), n);
    assert.equal((await h.ledger.snapshot()).reserved.length, 0);
  } finally {
    sim.setApiAvailability(channel.channelId, 'groupMemberCount', true);
  }
});

test('5xx と時間切れは同じ再送の鍵でやり直す・数えは 1 回', async () => {
  const h = await setup({ config: { push: { selfCap: 50 } } });
  sim.failNext({ route: 'push', status: 503, times: 2 });
  const id = nextId();
  const n = sentCount();
  assert.equal((await h.d.deliverAnswer({ question: questionFor(null, id, userConv()), answer: { id, text: 'やり直し' } })).via, 'push');
  assert.equal(h.pushKeys.length, 3);
  assert.equal(new Set(h.pushKeys).size, 1);
  assert.match(h.pushKeys[0], /^[0-9a-f-]{36}$/);
  assert.equal(sentSince(n).length, 1);
  const snap = await h.ledger.snapshot();
  assert.equal(snap.used, 1);
  assert.equal(snap.entries.length, 1);
  assert.equal(snap.entries[0].retryKey, h.pushKeys[0]);
});

test('受け付けた後の失敗のやり直しは 409 で「受理済み」として確定・相手に届くのは 1 回', async () => {
  const h = await setup({ config: { push: { selfCap: 50 } } });
  sim.failNext({ route: 'push', status: 500, after: true });
  const id = nextId();
  const n = sentCount();
  assert.equal((await h.d.deliverAnswer({ question: questionFor(null, id, userConv()), answer: { id, text: '一度だけ' } })).via, 'push');
  assert.equal(sentSince(n).length, 1);
  assert.equal(new Set(h.pushKeys).size, 1);
  const snap = await h.ledger.snapshot();
  assert.equal(snap.used, 1);
  assert.equal(snap.entries[0].note, 'accepted');
});

test('4xx は予約を戻して push_failed → ready と相乗りの待ち', async () => {
  const h = await setup({ config: { push: { selfCap: 50 } } });
  sim.failNext({ route: 'push', status: 400 });
  const id = nextId();
  assert.deepEqual(await h.d.deliverAnswer({ question: questionFor(null, id, userConv()), answer: { id, text: '断られる' } }), { status: 'ready', via: null, reason: 'push_failed' });
  const snap = await h.ledger.snapshot();
  assert.equal(snap.used, 0);
  assert.deepEqual(snap.reserved, []);
  assert.equal(h.pushKeys.length, 1);
});

test('5xx が続いて送れたかが分からない時は、使った側に数えて(unconfirmed)ready', async () => {
  const h = await setup({ config: { push: { selfCap: 50 } } });
  sim.failNext({ route: 'push', status: 500, times: 4 });
  const id = nextId();
  assert.equal((await h.d.deliverAnswer({ question: questionFor(null, id, userConv()), answer: { id, text: '分からない' } })).status, 'ready');
  assert.equal(h.pushKeys.length, 4);
  assert.equal(new Set(h.pushKeys).size, 1);
  const snap = await h.ledger.snapshot();
  assert.equal(snap.used, 1);
  assert.equal(snap.entries[0].note, 'unconfirmed');
});

test('二重に送らない・二重に数えない: 同じ答えを同時に 2 回と、後でもう 1 回 渡しても、届くのは 1 回', async () => {
  const h = await setup({ config: { push: { selfCap: 50 } } });
  const id = nextId();
  const input = { question: questionFor(null, id, userConv()), answer: { id, text: '一回だけ届く' } };
  const n = sentCount();
  const [x, y] = await Promise.all([h.d.deliverAnswer(input), h.d.deliverAnswer(input)]);
  const z = await h.d.deliverAnswer(input);
  assert.equal(x.status, 'delivered');
  assert.deepEqual(y, x);
  assert.deepEqual(z, x);
  assert.equal(sentSince(n).length, 1);
  assert.equal((await h.ledger.snapshot()).used, 1);
  assert.deepEqual((await deliveries(h)).filter((r) => r.id === id).map((r) => r.status), ['sending', 'delivered']);
  const again = await setup({ config: { push: { selfCap: 50 } } });
  const ready = nextId();
  const q = { question: questionFor(null, ready, userConv()), answer: { id: ready, text: '待つ' } };
  await again.d.deliverAnswer({ ...q });
  await again.d.deliverAnswer({ ...q });
  assert.equal((await again.pb.peek(W.owner)).length, 0, 'selfCap が在り送れた');
});

test('配達の記録で冪等: Reply を送って delivered を書いた後に相乗りの確定が投げても、届け直しの 2 回目は送らずに delivered を返す', async () => {
  const h = await setup({ config: { push: { selfCap: 50 } } });
  const waiting = nextId();
  await h.pb.enqueue({ id: waiting, to: W.owner, kind: 'proactive', text: '待ちの知らせ', priority: 'low' });
  const ev = await eventFrom({ userId: W.owner, text: '質問' });
  sync(h);
  const id = nextId();
  const real = h.ctx.parts.piggyback;
  let thrown = 0;
  h.ctx.parts.piggyback = {
    ...real,
    markSent: async () => {
      thrown += 1;
      throw new Error('相乗りの確定に失敗');
    },
  };
  const input = { event: ev, question: questionFor(ev, id, userConv()), answer: { id, text: '一回だけ届く' } };
  const n = sentCount();
  await assert.rejects(h.d.deliverAnswer(input));
  assert.equal(thrown, 1, '送った後の後始末で投げた');
  assert.equal(sentSince(n).length, 1);
  assert.deepEqual((await deliveries(h)).filter((r) => r.id === id).map((r) => r.status), ['sending', 'delivered']);
  h.ctx.parts.piggyback = real;
  assert.deepEqual(await h.d.deliverAnswer(input), { status: 'delivered', via: 'reply', reason: null });
  assert.equal(sentSince(n).length, 1, '届け直しでは送らない');
});

// 配達の記録の delivered の行だけを書けなくする(送った後・記録の前に止まった形)。
function failDeliveredRecord(h, times = 1) {
  const real = h.ctx.store;
  let left = times;
  h.ctx.store = {
    ...real,
    appendJsonl: async (rel, row) => {
      if (rel === DELIVERIES_FILE && row?.status === 'delivered' && left > 0) {
        left -= 1;
        throw new reasons.ReasonError('store_error', 'fake');
      }
      return real.appendJsonl(rel, row);
    },
  };
  return () => {
    h.ctx.store = real;
  };
}

test('送った後・記録の前に止まった答えの届け直しは、送る前に書いた試しの行の再送の鍵で送り、409 で届いた物として確定する(送信数と台帳の数が増えない)', async () => {
  const h = await setup({ config: { push: { selfCap: 50 } } });
  const id = nextId();
  const input = { question: questionFor(null, id, userConv()), answer: { id, text: '届け直しでも一回' } };
  const n = sentCount();
  const restore = failDeliveredRecord(h);
  await assert.rejects(h.d.deliverAnswer(input), (e) => e.reason === 'store_error');
  restore();
  assert.equal(sentSince(n).length, 1, '1 回目で相手に届いた');
  const rows = (await deliveries(h)).filter((r) => r.id === id);
  assert.deepEqual(rows.map((r) => [r.status, r.via]), [['sending', 'push']]);
  assert.match(rows[0].retryKey, /^[0-9a-f-]{36}$/);
  assert.equal(rows[0].retryKey, h.pushKeys.at(-1), '試しの行の鍵は、送った鍵と同じ');
  tick(h, 60 * 60 * 1000);
  assert.deepEqual(await h.d.deliverAnswer(input), { status: 'delivered', via: 'push', reason: null });
  assert.equal(sentSince(n).length, 1, '届け直しでは相手に増えない(同じ鍵の 409)');
  assert.equal(h.pushKeys.at(-1), rows[0].retryKey, '同じ再送の鍵で送った');
  const after = (await deliveries(h)).filter((r) => r.id === id);
  assert.deepEqual(after.map((r) => r.status), ['sending', 'sending', 'delivered']);
  assert.equal(after[1].retryKey, rows[0].retryKey);
  assert.equal((await h.ledger.snapshot()).used, 1, '台帳の数も 1 回');
  sync(h);
});

test('Reply を送ったかが分からないまま止まった答えは Reply をせず Push で 1 回 送る。その後も確定しないまま鍵の 24 時間 を越えたら、別の名乗りではもう送らない(重なりは多くて 1 回)', async () => {
  const h = await setup({ config: { push: { selfCap: 50 } } });
  const ev = await eventFrom({ userId: W.owner, text: '質問' });
  sync(h);
  const id = nextId();
  const input = { event: ev, question: questionFor(ev, id, userConv()), answer: { id, text: '重なりは一回まで' } };
  // Reply の試しの行だけが残った形(Reply の後、結果を書く前に止まった)
  await h.ctx.store.appendJsonl(DELIVERIES_FILE, { id, kind: 'answer', conversationId: W.owner, status: 'sending', via: 'reply', at: new Date(sim.now()).toISOString(), reason: null, mergedInto: null, recipients: null, usedPeople: [], mentionCount: 0, retryKey: null });
  const n = sentCount();
  const restore = failDeliveredRecord(h);
  await assert.rejects(h.d.deliverAnswer(input), (e) => e.reason === 'store_error');
  restore();
  assert.deepEqual(sentSince(n).map((s) => s.kind), ['push'], 'Reply をせず Push を 1 回');
  const rows = (await deliveries(h)).filter((r) => r.id === id);
  assert.deepEqual(rows.map((r) => [r.status, r.via, r.reason]), [['sending', 'reply', null], ['sending', 'push', 'delivery_unconfirmed']]);
  // 24 時間 を越えた後: 新しい鍵での送り直しは 2 回目になるので送らない(閉じる語ではなく、届け直しの理由の語で投げる)
  tick(h, 24 * 60 * 60 * 1000 + 1000);
  const keys = h.pushKeys.length;
  await assert.rejects(h.d.deliverAnswer(input), (e) => e.reason === 'delivery_unconfirmed');
  assert.equal(h.pushKeys.length, keys, '送らない');
  assert.equal(sentSince(n).length, 1);
  sync(h);
});

test('鍵の 24 時間 の内の届け直しは同じ鍵・越えた後は新しい鍵で 1 回(前の試しが Push だけの時)', async () => {
  const h = await setup({ config: { push: { selfCap: 50 } } });
  const id = nextId();
  const input = { question: questionFor(null, id, userConv()), answer: { id, text: '鍵の期限' } };
  const n = sentCount();
  const restore = failDeliveredRecord(h, 2);
  await assert.rejects(h.d.deliverAnswer(input));
  const first = h.pushKeys.at(-1);
  tick(h, 24 * 60 * 60 * 1000 + 1000);
  await assert.rejects(h.d.deliverAnswer(input));
  restore();
  const second = h.pushKeys.at(-1);
  assert.notEqual(second, first, '期限を越えたら新しい鍵');
  assert.equal(sentSince(n).length, 2, '新しい鍵の 1 回だけ重なり得る');
  const rows = (await deliveries(h)).filter((r) => r.id === id);
  assert.deepEqual(rows.map((r) => r.reason), [null, 'delivery_unconfirmed']);
  assert.deepEqual(await h.d.deliverAnswer(input), { status: 'delivered', via: 'push', reason: null });
  assert.equal(h.pushKeys.at(-1), second, '期限の内は同じ鍵');
  assert.equal(sentSince(n).length, 2);
  sync(h);
});

test('本文が 5 通を越える答えは failed(answer_too_long)で何も送らない', async () => {
  const h = await setup({ config: { push: { selfCap: 50 } } });
  const id = nextId();
  const n = sentCount();
  assert.deepEqual(await h.d.deliverAnswer({ question: questionFor(null, id, userConv()), answer: { id, text: 'x'.repeat(25001) } }), { status: 'failed', via: null, reason: 'answer_too_long' });
  assert.equal(sentCount(), n);
});

// ---- 相乗り ----

test('相乗り: 待ちの行を Reply の空いた枠(5 通 − 答えの通数)に載せ、メンションの無い行どうしは 1 通にまとめる', async () => {
  const h = await setup({ config: { push: { selfCap: 50 } } });
  const r1 = nextId();
  const r2 = nextId();
  await h.pb.enqueue({ id: r1, to: W.owner, kind: 'answer', text: '前の答え', priority: 'normal' });
  await h.pb.enqueue({ id: r2, to: W.owner, kind: 'proactive', text: 'お知らせ', priority: 'low' });
  const ev = await eventFrom({ userId: W.owner, text: '次の質問' });
  sync(h);
  const id = nextId();
  const long = Array.from({ length: 4 }, (_, i) => String(i).repeat(4000)).join('\n\n');
  const n = sentCount();
  assert.equal((await h.d.deliverAnswer({ event: ev, question: questionFor(ev, id, userConv()), answer: { id, text: long } })).via, 'reply');
  const [sent] = sentSince(n);
  assert.equal(sent.messages.length, 5);
  assert.equal(sent.messages[4].text, '前の答え\n\nお知らせ');
  assert.deepEqual(await h.pb.peek(W.owner), []);
  const rows = await deliveries(h);
  assert.deepEqual(rows.filter((r) => r.via === 'piggyback').map((r) => r.id).sort(), [r1, r2].sort());
});

test('相乗り: 空いた枠が無ければ載せない(答えが 5 通)', async () => {
  const h = await setup({ config: { push: { selfCap: 50 } } });
  const r1 = nextId();
  await h.pb.enqueue({ id: r1, to: W.owner, kind: 'answer', text: '待つ行', priority: 'normal' });
  const ev = await eventFrom({ userId: W.owner, text: '質問' });
  sync(h);
  const id = nextId();
  const five = Array.from({ length: 5 }, (_, i) => String(i).repeat(4000)).join('\n\n');
  const n = sentCount();
  assert.equal((await h.d.deliverAnswer({ event: ev, question: questionFor(ev, id, userConv()), answer: { id, text: five } })).via, 'reply');
  assert.equal(sentSince(n)[0].messages.length, 5);
  assert.deepEqual((await h.pb.peek(W.owner)).map((r) => r.id), [r1]);
});

test('メンションが在る時だけテキスト v2(置き場の無い通はテキスト)・メンションの数を記録', async () => {
  const h = await setup({ config: { push: { selfCap: 50 } } });
  const id = nextId();
  const text = `{midori}さん、{{確認}}お願いします\n\n${'あ'.repeat(4990)}`;
  const n = sentCount();
  assert.equal((await h.d.deliverAnswer({ question: questionFor(null, id, groupConv()), answer: { id, text, mentions: { midori: { userId: W.midori } } } })).via, 'push');
  const [sent] = sentSince(n);
  assert.equal(sent.messages[0].type, 'textV2');
  assert.deepEqual(sent.messages[0].substitution, { midori: { type: 'mention', mentionee: { type: 'user', userId: W.midori } } });
  assert.equal(sent.messages[1].type, 'text');
  assert.equal((await deliveries(h)).at(-1).mentionCount, 1);
});

// ---- 先出し・見回り ----

test('先出しの優先度: urgent はすぐ Push・normal と low は待ち', async () => {
  const h = await setup({ config: { push: { selfCap: 50 } } });
  const u = nextId('o');
  const n = sentCount();
  assert.deepEqual(await h.d.sendProactive({ schema: 'aafc-outbox/1', id: u, to: 'owner', text: '急ぎ', priority: 'urgent', createdAt: new Date(sim.now()).toISOString() }), { status: 'delivered', via: 'push', reason: null });
  assert.equal(sentSince(n).length, 1);
  for (const priority of ['normal', 'low']) {
    const id = nextId('o');
    assert.deepEqual(await h.d.sendProactive({ schema: 'aafc-outbox/1', id, to: W.group, text: priority, priority, createdAt: new Date(sim.now()).toISOString() }), { status: 'waiting', via: null, reason: null });
  }
  assert.equal(sentSince(n).length, 1);
  assert.deepEqual((await h.pb.peek(W.group)).map((r) => r.priority), ['normal', 'low']);
});

test('見回り: normal は promoteAfterHours を過ぎたら Push へ昇格・low は昇格しない・同じ宛先の待ちはまとめる', async () => {
  const h = await setup({ config: { push: { selfCap: 100, promoteAfterHours: 24 } } });
  const n1 = nextId('o');
  const n2 = nextId('o');
  const low = nextId('o');
  for (const [id, priority, text] of [[n1, 'normal', '一つ目'], [n2, 'normal', '二つ目'], [low, 'low', '低い']]) {
    await h.d.sendProactive({ schema: 'aafc-outbox/1', id, to: W.other, text, priority, createdAt: new Date(sim.now()).toISOString() });
  }
  const first = await h.d.sweep();
  assert.equal(first.promoted, 0);
  assert.equal(first.merged, 1);
  assert.deepEqual((await h.pb.peek(W.other)).map((r) => [r.id, r.text]), [[n1, '一つ目\n\n二つ目'], [low, '低い']]);
  assert.equal((await deliveries(h)).find((r) => r.id === n2 && r.status === 'merged').mergedInto, n1);
  tick(h, 24 * 3600000);
  const n = sentCount();
  const second = await h.d.sweep();
  assert.equal(second.promoted, 1);
  const sent = sentSince(n);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].messages.map((m) => m.text), ['一つ目\n\n二つ目']);
  assert.deepEqual((await h.pb.peek(W.other)).map((r) => r.id), [low]);
  assert.equal((await h.ledger.snapshot()).used, 2);
});

test('urgent が送れずに待った時(上限・上限が読めない)は、見回りが送れるようになってから送る', async () => {
  const capped = await setup({ config: { push: { selfCap: 0 } } });
  const c = nextId('o');
  const n0 = sentCount();
  assert.deepEqual(await capped.d.sendProactive({ schema: 'aafc-outbox/1', id: c, to: 'owner', text: '急ぎ', priority: 'urgent', createdAt: new Date(sim.now()).toISOString() }), { status: 'waiting', via: null, reason: 'push_cap_reached' });
  assert.equal((await capped.d.sweep()).promoted, 0);
  assert.equal(sentCount(), n0);
  assert.deepEqual((await capped.pb.peek(W.owner)).map((r) => r.id), [c]);

  const h = await setup();
  const id = nextId('o');
  const r = await h.d.sendProactive({ schema: 'aafc-outbox/1', id, to: 'owner', text: '急ぎ', priority: 'urgent', createdAt: new Date(sim.now()).toISOString() });
  assert.deepEqual(r, { status: 'waiting', via: null, reason: 'push_quota_unknown' });
  assert.equal((await h.d.sweep()).promoted, 0);
  await writeFile(join(h.home, 'config.json'), JSON.stringify({ schema: 'aafc-config/1', line: { channelId: channel.channelId, assertionKid: kid, apiBase: origin }, push: { selfCap: 1000 } }));
  const h2 = await reopen(h);
  const n = sentCount();
  assert.equal((await h2.d.sweep()).promoted, 1);
  assert.equal(sentSince(n).length, 1);
  assert.deepEqual(await h2.pb.peek(W.owner), []);
});

async function reopen(h) {
  const store = createStore(h.home);
  const schema = createSchema();
  const config = await loadConfig(h.home, { store, schema });
  const ctx = { ...h.ctx, config, parts: {} };
  ctx.parts.token = h.ctx.parts.token;
  ctx.parts.lineClient = lineClientMod.createLineClient(ctx);
  ctx.parts.ledger = ledgerMod.createLedger(ctx);
  ctx.parts.piggyback = piggybackMod.createPiggyback(ctx);
  ctx.parts.people = h.ctx.parts.people;
  ctx.parts.access = h.ctx.parts.access;
  ctx.parts.delivery = createDelivery(ctx);
  return { ...h, ctx, d: ctx.parts.delivery, ledger: ctx.parts.ledger, pb: ctx.parts.piggyback };
}

async function writeOutbox(h, item) {
  await mkdir(join(h.home, 'state', 'outbox'), { recursive: true });
  await writeFile(join(h.home, 'state', 'outbox', `${item.id}.json`), JSON.stringify(item));
}

function outbox(to, extra = {}) {
  return { schema: 'aafc-outbox/1', id: nextId('o'), to, text: 'お知らせです', priority: 'normal', createdAt: new Date(sim.now()).toISOString(), ...extra };
}

test('取り込み: 既定(scope none)は proactive_disabled で断り、rejections と refused を書いて consumed へ寄せる', async () => {
  const h = await setup();
  const item = outbox('owner');
  await writeOutbox(h, item);
  assert.equal((await h.d.sweep()).imported, 1);
  const rej = JSON.parse(await readFile(join(h.home, 'state', 'rejections', `${item.id}.json`), 'utf8'));
  assert.deepEqual([rej.schema, rej.kind, rej.reason], ['aafc-rejection/1', 'outbox', 'proactive_disabled']);
  assert.equal((await deliveries(h)).at(-1).status, 'refused');
  assert.deepEqual(await readdir(join(h.home, 'state', 'outbox', 'consumed')), [`${item.id}.json`]);
  assert.equal((await h.d.sweep()).imported, 0);
  assert.deepEqual(await h.pb.peek(), []);
});

test('取り込み: owner と listed の内と外・知らない会話・形の違い', async () => {
  const owner = await setup({ config: { proactive: { scope: 'owner' } } });
  const ok = outbox('owner');
  const out = outbox(W.group);
  await writeOutbox(owner, ok);
  await writeOutbox(owner, out);
  await owner.d.sweep();
  assert.deepEqual((await owner.pb.peek(W.owner)).map((r) => r.id), [ok.id]);
  assert.equal(JSON.parse(await readFile(join(owner.home, 'state', 'rejections', `${out.id}.json`), 'utf8')).reason, 'proactive_out_of_scope');

  const listed = await setup({ config: { proactive: { scope: 'listed', conversations: [W.group] } } });
  const inList = outbox(W.group);
  const notListed = outbox(W.other);
  const unknownConv = outbox('C' + 'e'.repeat(32));
  const broken = { ...outbox(W.group), priority: 'high' };
  for (const item of [inList, notListed, unknownConv, broken]) await writeOutbox(listed, item);
  const unknownListed = await setup({ config: { proactive: { scope: 'listed', conversations: ['C' + 'e'.repeat(32)] } } });
  await writeOutbox(unknownListed, unknownConv);
  await listed.d.sweep();
  await unknownListed.d.sweep();
  assert.deepEqual((await listed.pb.peek(W.group)).map((r) => r.id), [inList.id]);
  const reason = async (hh, id) => JSON.parse(await readFile(join(hh.home, 'state', 'rejections', `${id}.json`), 'utf8')).reason;
  assert.equal(await reason(listed, notListed.id), 'proactive_out_of_scope');
  assert.equal(await reason(listed, broken.id), 'answer_invalid');
  assert.equal(await reason(unknownListed, unknownConv.id), 'conversation_unknown');
  const noOwner = await setup({ config: { proactive: { scope: 'owner' } }, access: { schema: 'aafc-access/1', rev: 1, owner: null, users: [], groups: [], rooms: [], candidates: [] } });
  const lonely = outbox('owner');
  await writeOutbox(noOwner, lonely);
  await noOwner.d.sweep();
  assert.equal(await reason(noOwner, lonely.id), 'owner_missing');
});

test('取り込み: 許可リストは access の部品の口(list)から読む・片付けた後の形(空の本文と purgedAt)は送る頼みとして受けない', async () => {
  const h = await setup({ config: { proactive: { scope: 'owner' } } });
  let listed = 0;
  // 置き場の access.json とは違う持ち主を、部品の口だけが返す。口を読まずに file を読むと、この持ち主が見えない。
  const other = 'U' + 'd'.repeat(32);
  h.ctx.parts.access.list = async () => {
    listed += 1;
    return { schema: 'aafc-access/1', rev: 2, owner: other, users: [other], groups: [], rooms: [], candidates: [] };
  };
  const toOwner = outbox('owner');
  await writeOutbox(h, toOwner);
  await h.d.sweep();
  assert.ok(listed >= 1);
  assert.deepEqual((await h.pb.peek(other)).map((r) => r.id), [toOwner.id]);
  assert.deepEqual(await h.pb.peek(W.owner), []);

  const purged = { ...outbox('owner'), text: '', purgedAt: new Date(T0).toISOString() };
  await writeOutbox(h, purged);
  await h.d.sweep();
  const rej = JSON.parse(await readFile(join(h.home, 'state', 'rejections', `${purged.id}.json`), 'utf8'));
  assert.equal(rej.reason, 'answer_invalid');
  assert.equal(rej.detail, 'text_empty');
  assert.deepEqual((await h.pb.peek(other)).map((r) => r.id), [toOwner.id]);
});

test('取り込み: 先出しのメンションの既定は不可(mention_out_of_scope)・roster なら people の検査を scope proactive で通す', async () => {
  const none = await setup({ config: { proactive: { scope: 'listed', conversations: [W.group] } } });
  const item = outbox(W.group, { text: '{midori}さんへ', mentions: { midori: { userId: W.midori } } });
  await writeOutbox(none, item);
  await none.d.sweep();
  assert.equal(JSON.parse(await readFile(join(none.home, 'state', 'rejections', `${item.id}.json`), 'utf8')).reason, 'mention_out_of_scope');
  assert.equal(none.peopleCalls.length, 0);

  const roster = await setup({ config: { proactive: { scope: 'listed', conversations: [W.group], mentions: 'roster' } } });
  const good = outbox(W.group, { text: '{midori}さんへ', mentions: { midori: { userId: W.midori } } });
  await writeOutbox(roster, good);
  await roster.d.sweep();
  assert.equal(roster.peopleCalls.length, 1);
  assert.deepEqual(roster.peopleCalls[0].conversation, { type: 'group', id: W.group });
  assert.equal(roster.peopleCalls[0].scope, 'proactive');
  assert.equal((await roster.pb.peek(W.group)).length, 1);

  const left = await setup({
    config: { proactive: { scope: 'listed', conversations: [W.group], mentions: 'roster' } },
    people: { validateMentions: async () => reasons.fail('mention_target_left', 'midori') },
  });
  const gone = outbox(W.group, { text: '{midori}さんへ', mentions: { midori: { userId: W.midori } } });
  await writeOutbox(left, gone);
  await left.d.sweep();
  assert.equal(JSON.parse(await readFile(join(left.home, 'state', 'rejections', `${gone.id}.json`), 'utf8')).reason, 'mention_target_left');
});

test('見回りの照合: reconcileMinutes ごとに LINE の上限と送信数を読む・保持を過ぎた本文を数える', async () => {
  sim.setQuota(channel.channelId, { type: 'limited', value: 100000 });
  try {
    const h = await setup({ config: { push: { reconcileMinutes: 60 }, retention: { messageTextDays: 1 } } });
    const first = await h.d.sweep();
    assert.equal(first.reconciled, 1);
    const snap = await h.ledger.snapshot();
    assert.equal(snap.quota.value, 100000);
    assert.equal(snap.selfCap, 90000);
    assert.equal(Number.isInteger(snap.lineUsage.totalUsage), true);
    tick(h, 59 * 60000);
    assert.equal((await h.d.sweep()).reconciled, 0);
    const id = nextId();
    await h.pb.enqueue({ id, to: W.owner, kind: 'answer', text: '古い', priority: 'normal' });
    await h.pb.markSent([id]);
    tick(h, 60000);
    assert.equal((await h.d.sweep()).reconciled, 1);
    tick(h, 86400000 + 1);
    const later = await h.d.sweep();
    assert.equal(later.marked, 1);
  } finally {
    sim.setQuota(channel.channelId, { type: 'none' });
  }
});

test('replyOnce: 窓の内は Reply だけ・窓の外と使用済みは送らない(Push に回さない)', async () => {
  const h = await setup({ config: { push: { selfCap: 50 } } });
  const ev = await eventFrom({ userId: W.owner, text: 'ABCD-EFGH' });
  sync(h);
  const n = sentCount();
  assert.deepEqual(await h.d.replyOnce({ event: ev, text: '登録しました。' }), { delivered: true, reason: null });
  assert.deepEqual(await h.d.replyOnce({ event: ev, text: 'もう一度' }), { delivered: false, reason: 'reply_rejected' });
  tick(h, 56000);
  const ev2 = { ...ev, timestamp: sim.now() - 56000 };
  assert.deepEqual(await h.d.replyOnce({ event: ev2, text: '遅い' }), { delivered: false, reason: 'reply_window_passed' });
  assert.deepEqual(sentSince(n).map((s) => s.kind), ['reply']);
});

test('値を出さない: 認証の token は配達の記録・台帳・相乗り・標準エラーのどこにも出ない', async () => {
  const h = await setup({ config: { push: { selfCap: 50 } } });
  sim.failNext({ route: 'push', status: 500 });
  const id = nextId();
  await h.d.deliverAnswer({ question: questionFor(null, id, userConv()), answer: { id, text: '値の確かめ' } });
  await h.d.sweep();
  const files = [];
  const walk = async (dir) => {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) await walk(p);
      else if (!p.includes(join(h.home, 'secrets'))) files.push(p);
    }
  };
  await walk(h.home);
  for (const f of files) assert.equal((await readFile(f, 'utf8')).includes(issued), false, f);
  assert.equal(h.errs.join('').includes(issued), false);
});

test('checkProactiveScope: 既定は全部 断る・owner は持ち主だけ・listed は持ち主と挙げた会話', () => {
  const access = { owner: 'U' + 'a'.repeat(32), users: ['U' + 'a'.repeat(32)], groups: ['C' + 'b'.repeat(32)], rooms: [] };
  assert.equal(checkProactiveScope({ proactive: { scope: 'none' } }, access, 'owner').reason, 'proactive_disabled');
  assert.equal(checkProactiveScope({}, access, 'owner').reason, 'proactive_disabled');
  assert.deepEqual(checkProactiveScope({ proactive: { scope: 'owner' } }, access, 'owner'), { ok: true, target: { type: 'user', id: access.owner } });
  assert.equal(checkProactiveScope({ proactive: { scope: 'owner' } }, access, access.owner).ok, true);
  assert.equal(checkProactiveScope({ proactive: { scope: 'owner' } }, access, access.groups[0]).reason, 'proactive_out_of_scope');
  assert.equal(checkProactiveScope({ proactive: { scope: 'listed', conversations: [access.groups[0]] } }, access, access.groups[0]).ok, true);
  assert.equal(checkProactiveScope({ proactive: { scope: 'listed', conversations: [] } }, access, access.groups[0]).reason, 'proactive_out_of_scope');
  assert.equal(checkProactiveScope({ proactive: { scope: 'owner' } }, { ...access, owner: null }, 'owner').reason, 'owner_missing');
});
