// 世界を動かす口(友だち追加・ブロック・グループの入退出・発話・再送)と、Webhook の届き方。
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { createLineSim, SimError } from '../line-sim.mjs';
import { startEnv, makeWorld, startReceiver, fakeUser, fakeGroup, LOCAL, FIXED_NOW } from './support.mjs';

const refused = (reason) => (e) => e instanceof SimError && e.reason === reason;
const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;

test('友だち追加は follow・ブロックは unfollow(返信のトークンは follow だけ)。署名と共通の欄が合う', async () => {
  const env = await startEnv();
  try {
    const w = makeWorld(env);
    const f = await env.sim.befriend(w.channelId, w.owner);
    assert.equal(f.delivery.ok, true);
    const got = env.hook.last();
    assert.equal(got.signatureOk, true);
    assert.equal(got.headers['user-agent'], 'LineBotWebhook/2.0');
    assert.equal(got.body.destination, env.channel.botUserId);
    const ev = got.body.events[0];
    assert.equal(ev.type, 'follow');
    assert.equal(ev.mode, 'active');
    assert.deepEqual(ev.source, { type: 'user', userId: w.owner });
    assert.match(ev.webhookEventId, ULID);
    assert.deepEqual(ev.deliveryContext, { isRedelivery: false });
    assert.equal(ev.timestamp, FIXED_NOW);
    assert.match(ev.replyToken, /^[0-9a-f]{32}$/);
    await env.sim.block(w.channelId, w.owner);
    const un = env.hook.last().body.events[0];
    assert.equal(un.type, 'unfollow');
    assert.equal('replyToken' in un, false);
    assert.equal(env.hook.got.every((g) => g.signatureOk), true);
  } finally {
    await env.stop();
  }
});

test('署名は本文そのままに対する HMAC。別のチャネルのシークレットでは合わない', async () => {
  const env = await startEnv();
  try {
    const w = makeWorld(env);
    await env.sim.befriend(w.channelId, w.owner);
    const got = env.hook.last();
    const other = env.sim.createChannel();
    const wrong = crypto.createHmac('sha256', env.sim.channelSecret(other.channelId)).update(got.raw).digest('base64');
    assert.notEqual(wrong, got.headers['x-line-signature']);
    const altered = crypto.createHmac('sha256', env.sim.channelSecret(w.channelId)).update(got.raw + ' ').digest('base64');
    assert.notEqual(altered, got.headers['x-line-signature']);
    assert.equal(got.headers['content-type'].startsWith('application/json'), true);
  } finally {
    await env.stop();
  }
});

test('利用者とグループの作成: 居ない人を入れる・種類の違う指定は断る。グループは group、複数人トークは room', async () => {
  const env = await startEnv({ receiver: false });
  try {
    const w = makeWorld(env);
    assert.throws(() => env.sim.createGroup({ members: [fakeUser('9')] }), refused('unknown_user'));
    assert.throws(() => env.sim.createGroup({ type: 'community' }), refused('bad_argument'));
    assert.deepEqual(env.sim.describeChat(w.group), { chatId: w.group, type: 'group', name: '週末の予定', members: [w.owner, w.midori], botChannelId: null });
    const room = env.sim.createGroup({ type: 'room', name: '複数人', members: [w.owner] });
    assert.equal(room.type, 'room');
    assert.match(room.chatId, /^R[0-9a-f]{32}$/);
    assert.throws(() => env.sim.describeChat(fakeGroup('9')), refused('unknown_chat'));
    await env.sim.inviteBot(w.channelId, w.group);
    assert.equal(env.sim.describeChat(w.group).botChannelId, w.channelId);
    assert.equal(env.sim.createUser({}).displayName, 'ユーザー', '表示名を省いた時の既定');
  } finally {
    await env.stop();
  }
});

test('友だち追加の入口の断り: 知らない利用者・同じ人の二重追加は断る', async () => {
  const env = await startEnv();
  try {
    const w = makeWorld(env);
    await assert.rejects(env.sim.befriend(w.channelId, fakeUser('9')), refused('unknown_user'));
    await assert.rejects(env.sim.befriend('0000000000', w.owner), refused('unknown_channel'));
    await env.sim.befriend(w.channelId, w.owner);
    await env.sim.block(w.channelId, w.owner);
    await env.sim.befriend(w.channelId, w.owner);
    assert.deepEqual(env.hook.events().map((e) => e.type), ['follow', 'unfollow', 'follow']);
  } finally {
    await env.stop();
  }
});

test('グループへの招待: 参加の許可が切なら断る・入れば join(返信のトークンあり)・二重は断る・外せば leave(トークン無し)', async () => {
  const env = await startEnv({ allowJoinGroups: false });
  try {
    const w = makeWorld(env);
    await assert.rejects(env.sim.inviteBot(w.channelId, w.group), refused('join_not_allowed'));
    assert.equal(env.hook.got.length, 0);
    env.sim.setAllowJoinGroups(w.channelId, true);
    await assert.rejects(env.sim.inviteBot(w.channelId, w.group, w.sato), refused('not_a_member'), '招いた人がグループの人でない');
    await env.sim.inviteBot(w.channelId, w.group, w.owner);
    const join = env.hook.last().body.events[0];
    assert.equal(join.type, 'join');
    assert.deepEqual(join.source, { type: 'group', groupId: w.group });
    assert.match(join.replyToken, /^[0-9a-f]{32}$/);
    await assert.rejects(env.sim.inviteBot(w.channelId, w.group), refused('bot_already_in_chat'));
    await env.sim.removeBot(w.channelId, w.group);
    const leave = env.hook.last().body.events[0];
    assert.equal(leave.type, 'leave');
    assert.equal('replyToken' in leave, false);
    await assert.rejects(env.sim.removeBot(w.channelId, w.group), refused('bot_not_in_chat'));
  } finally {
    await env.stop();
  }
});

test('人の入退出: memberJoined にだけ返信のトークンが付く。公式アカウントが居なければ出来事は出ない。二重は断る', async () => {
  const env = await startEnv();
  try {
    const w = makeWorld(env);
    const quiet = await env.sim.joinChat(w.group, w.sato);
    assert.deepEqual(quiet, { eventId: null, delivery: { sent: false, reason: 'bot_not_in_chat' } });
    await env.sim.leaveChat(w.group, w.sato);
    await env.sim.inviteBot(w.channelId, w.group);
    await env.sim.joinChat(w.group, w.sato);
    const joined = env.hook.last().body.events[0];
    assert.equal(joined.type, 'memberJoined');
    assert.deepEqual(joined.joined.members, [{ type: 'user', userId: w.sato }]);
    assert.match(joined.replyToken, /^[0-9a-f]{32}$/);
    await env.sim.leaveChat(w.group, w.midori);
    const left = env.hook.last().body.events[0];
    assert.equal(left.type, 'memberLeft');
    assert.deepEqual(left.left.members, [{ type: 'user', userId: w.midori }]);
    assert.equal('replyToken' in left, false);
    await assert.rejects(env.sim.joinChat(w.group, w.sato), refused('already_a_member'));
    await assert.rejects(env.sim.leaveChat(w.group, w.midori), refused('not_a_member'));
    await assert.rejects(env.sim.joinChat(w.group, fakeUser('9')), refused('unknown_user'));
    await assert.rejects(env.sim.joinChat(fakeGroup('9'), w.sato), refused('unknown_chat'));
  } finally {
    await env.stop();
  }
});

test('グループの発話: bot へのメンションは isSelf が付き、位置と長さが本文と合う', async () => {
  const env = await startEnv();
  try {
    const w = makeWorld(env);
    await env.sim.inviteBot(w.channelId, w.group);
    await env.sim.say({ chatId: w.group, userId: w.owner, parts: ['おはよう ', { mention: 'bot' }, ' 予定は?'] });
    const ev = env.hook.last().body.events[0];
    assert.equal(ev.type, 'message');
    assert.deepEqual(ev.source, { type: 'group', groupId: w.group, userId: w.owner });
    assert.match(ev.replyToken, /^[0-9a-f]{32}$/);
    const msg = ev.message;
    assert.equal(msg.type, 'text');
    assert.match(msg.id, /^[0-9]{18}$/);
    assert.ok(msg.quoteToken);
    assert.equal(msg.text, 'おはよう @アシスタント 予定は?');
    assert.equal(msg.mention.mentionees.length, 1);
    const m = msg.mention.mentionees[0];
    assert.deepEqual(m, { index: 5, length: 7, type: 'user', userId: env.channel.botUserId, isSelf: true });
    assert.equal(msg.text.slice(m.index, m.index + m.length), '@アシスタント');
  } finally {
    await env.stop();
  }
});

test('発話のメンションの形: 全員宛て・ほかの人(isSelf が false)・古い形(isSelf 無し)・利用者の ID を伏せた形', async () => {
  const env = await startEnv();
  try {
    const w = makeWorld(env);
    await env.sim.inviteBot(w.channelId, w.group);
    const last = () => env.hook.last().body.events[0].message;
    await env.sim.say({ chatId: w.group, userId: w.owner, parts: [{ mention: 'all' }, ' 集合'] });
    assert.deepEqual(last().mention.mentionees, [{ index: 0, length: 4, type: 'all' }]);
    await env.sim.say({ chatId: w.group, userId: w.owner, parts: [{ mention: w.midori }, ' さん'] });
    assert.deepEqual(last().mention.mentionees, [{ index: 0, length: 4, type: 'user', userId: w.midori, isSelf: false }]);
    await env.sim.say({ chatId: w.group, userId: w.owner, parts: [{ mention: 'bot' }, ' 古い形'], legacyMention: true });
    assert.deepEqual(last().mention.mentionees, [{ index: 0, length: 7, type: 'user', userId: env.channel.botUserId }]);
    await env.sim.say({ chatId: w.group, userId: w.owner, parts: [{ mention: w.midori, label: '@m' }], hideMentionedUserIds: true });
    assert.deepEqual(last().mention.mentionees, [{ index: 0, length: 2, type: 'user', isSelf: false }]);
    await env.sim.say({ chatId: w.group, userId: w.owner, text: 'メンション無し' });
    assert.equal('mention' in last(), false);
  } finally {
    await env.stop();
  }
});

test('発話者の ID を付けない形(グループ)と、画像・スタンプの発話', async () => {
  const env = await startEnv();
  try {
    const w = makeWorld(env);
    await env.sim.inviteBot(w.channelId, w.group);
    await env.sim.say({ chatId: w.group, userId: w.owner, text: '匿名', omitSpeaker: true });
    assert.deepEqual(env.hook.last().body.events[0].source, { type: 'group', groupId: w.group });
    await env.sim.say({ chatId: w.group, userId: w.owner, kind: 'image' });
    assert.equal(env.hook.last().body.events[0].message.type, 'image');
    await env.sim.say({ chatId: w.group, userId: w.owner, kind: 'sticker' });
    assert.equal(env.hook.last().body.events[0].message.type, 'sticker');
    await assert.rejects(env.sim.say({ chatId: w.group, userId: w.owner, kind: 'video' }), refused('bad_argument'));
  } finally {
    await env.stop();
  }
});

test('1 対 1 の発話: 友だちだけ。メンションは使えない。返信のトークンが付く', async () => {
  const env = await startEnv();
  try {
    const w = makeWorld(env);
    await assert.rejects(env.sim.say({ channelId: w.channelId, userId: w.owner, text: 'こんにちは' }), refused('not_a_friend'));
    await env.sim.befriend(w.channelId, w.owner);
    await env.sim.say({ channelId: w.channelId, userId: w.owner, text: 'こんにちは' });
    const ev = env.hook.last().body.events[0];
    assert.deepEqual(ev.source, { type: 'user', userId: w.owner });
    assert.match(ev.replyToken, /^[0-9a-f]{32}$/);
    await assert.rejects(env.sim.say({ channelId: w.channelId, userId: w.owner, parts: [{ mention: 'bot' }] }), refused('mention_not_available_in_direct'));
    await env.sim.block(w.channelId, w.owner);
    await assert.rejects(env.sim.say({ channelId: w.channelId, userId: w.owner, text: 'まだ?' }), refused('not_a_friend'));
  } finally {
    await env.stop();
  }
});

test('発話の入口の断り: 居ない話し手・グループの人でない・bot の居ないグループ・空の本文・21 個のメンション・形の違う部品', async () => {
  const env = await startEnv();
  try {
    const w = makeWorld(env);
    await assert.rejects(env.sim.say({ chatId: w.group, userId: w.owner, text: 'x' }), refused('bot_not_in_chat'));
    await env.sim.inviteBot(w.channelId, w.group);
    await assert.rejects(env.sim.say({ chatId: w.group, userId: w.sato, text: 'x' }), refused('not_a_member'));
    await assert.rejects(env.sim.say({ chatId: w.group, userId: fakeUser('9'), text: 'x' }), refused('unknown_user'));
    await assert.rejects(env.sim.say({ chatId: fakeGroup('9'), userId: w.owner, text: 'x' }), refused('unknown_chat'));
    await assert.rejects(env.sim.say({ chatId: w.group, userId: w.owner, text: '' }), refused('bad_argument'));
    await assert.rejects(env.sim.say({ chatId: w.group, userId: w.owner, parts: [{ mention: w.sato }] }), refused('not_a_member'), '居ない人へのメンション');
    await assert.rejects(env.sim.say({ chatId: w.group, userId: w.owner, parts: Array.from({ length: 21 }, () => ({ mention: 'all' })) }), refused('bad_argument'));
    await assert.rejects(env.sim.say({ chatId: w.group, userId: w.owner, parts: [42] }), refused('bad_argument'));
    await assert.rejects(env.sim.say({ chatId: w.group, userId: w.owner, parts: 'x' }), refused('bad_argument'));
    assert.equal(env.hook.got.length, 1, 'join の 1 通だけ。断った発話は届かない');
  } finally {
    await env.stop();
  }
});

test('Webhook の届き方: 利用が切・宛先が未設定・相手が落ちている・時間切れ・相手が 500 を返す', async () => {
  const sim = createLineSim({ seed: 'delivery-1', clock: () => FIXED_NOW, webhookTimeoutMs: 300 });
  await sim.start();
  const ch = sim.createChannel({ allowJoinGroups: true });
  const owner = sim.createUser({ displayName: '持ち主' }).userId;
  let hook = null;
  try {
    assert.deepEqual((await sim.befriend(ch.channelId, owner)).delivery, { sent: false, reason: 'webhook_disabled' });
    sim.setWebhookUse(ch.channelId, true);
    assert.deepEqual((await sim.block(ch.channelId, owner)).delivery, { sent: false, reason: 'webhook_endpoint_unset' });
    hook = await startReceiver(sim, ch.channelId, { status: 500 });
    sim.setWebhookEndpoint(ch.channelId, hook.url);
    const r500 = await sim.befriend(ch.channelId, owner);
    assert.deepEqual(r500.delivery, { sent: true, status: 500, ok: false });
    assert.equal(hook.got[0].signatureOk, true);
    await hook.stop();
    hook = null;
    assert.deepEqual((await sim.block(ch.channelId, owner)).delivery, { sent: false, reason: 'connect_failed' });
    hook = await startReceiver(sim, ch.channelId, { hangMs: 1500 });
    sim.setWebhookEndpoint(ch.channelId, hook.url);
    assert.deepEqual((await sim.befriend(ch.channelId, owner)).delivery, { sent: false, reason: 'timeout' });
    const log = sim.eventLog(ch.channelId);
    assert.deepEqual(log.map((e) => e.event.type), ['follow', 'unfollow', 'follow', 'unfollow', 'follow']);
    assert.deepEqual(log.map((e) => e.deliveries.length), [1, 1, 1, 1, 1]);
  } finally {
    if (hook) await hook.stop();
    await sim.stop();
  }
});

test('再送: 同じ出来事の番号・isRedelivery が true・本文は元と同じ。知らない番号は断る', async () => {
  const env = await startEnv();
  try {
    const w = makeWorld(env);
    await env.sim.inviteBot(w.channelId, w.group);
    await env.sim.say({ chatId: w.group, userId: w.owner, parts: [{ mention: 'bot' }, ' 1'] });
    const first = env.hook.last().body.events[0];
    const again = await env.sim.redeliver(first.webhookEventId);
    assert.equal(again.eventId, first.webhookEventId);
    const re = env.hook.last();
    assert.equal(re.signatureOk, true);
    const ev = re.body.events[0];
    assert.deepEqual({ ...ev, deliveryContext: undefined }, { ...first, deliveryContext: undefined });
    assert.deepEqual(ev.deliveryContext, { isRedelivery: true });
    await assert.rejects(env.sim.redeliver('01ZZZZZZZZZZZZZZZZZZZZZZZZ'), refused('unknown_event'));
    const log = env.sim.eventLog(w.channelId).find((e) => e.event.webhookEventId === first.webhookEventId);
    assert.deepEqual(log.deliveries.map((d) => d.isRedelivery), [false, true]);
  } finally {
    await env.stop();
  }
});

test('同じ種(seed)なら、利用者・グループ・チャネルの ID が同じ形と同じ値で出る。種が違えば値が変わる', async () => {
  const make = (seed) => {
    const sim = createLineSim({ seed, clock: () => FIXED_NOW });
    const ch = sim.createChannel();
    const u = sim.createUser({}).userId;
    const g = sim.createGroup({ members: [u] }).chatId;
    const r = sim.createGroup({ type: 'room' }).chatId;
    return { ch, u, g, r, secret: sim.channelSecret(ch.channelId) };
  };
  const a = make('same');
  const b = make('same');
  const c = make('other');
  assert.deepEqual(a, b);
  assert.notEqual(a.u, c.u);
  assert.notEqual(a.secret, c.secret);
  assert.match(a.ch.channelId, /^[0-9]{10}$/);
  assert.match(a.ch.botUserId, /^U[0-9a-f]{32}$/);
  assert.match(a.u, /^U[0-9a-f]{32}$/);
  assert.match(a.g, /^C[0-9a-f]{32}$/);
  assert.match(a.r, /^R[0-9a-f]{32}$/);
  assert.match(a.secret, /^[0-9a-f]{32}$/);
  const none = createLineSim({ clock: () => FIXED_NOW });
  assert.notEqual(none.createUser({}).userId, none.createUser({}).userId, '種が無くても同じ ID を 2 度は出さない');
});

test('時計: 試験の時計を渡せる。advance で進み、出来事の時刻とチャネルの月がそれに従う', async () => {
  const env = await startEnv();
  try {
    const w = makeWorld(env);
    await env.sim.befriend(w.channelId, w.owner);
    assert.equal(env.hook.last().body.events[0].timestamp, FIXED_NOW);
    env.sim.advance(90 * 1000);
    await env.sim.block(w.channelId, w.owner);
    assert.equal(env.hook.last().body.events[0].timestamp, FIXED_NOW + 90 * 1000);
    assert.equal(env.sim.usage(w.channelId).month, '2030-01');
    env.sim.advance(31 * 24 * 60 * 60 * 1000);
    assert.equal(env.sim.usage(w.channelId).month, '2030-02');
    assert.throws(() => env.sim.advance(-1), refused('bad_argument'));
    assert.throws(() => env.sim.advance(Number.NaN), refused('bad_argument'));
  } finally {
    await env.stop();
  }
});

test('月の区切りは UTC の時差(既定は +9 時間)で決まる。設定で変えられる', () => {
  const edge = Date.UTC(2030, 0, 31, 15, 0, 0);
  const jp = createLineSim({ clock: () => edge - 1 });
  assert.equal(jp.monthKey(), '2030-01');
  jp.advance(1);
  assert.equal(jp.monthKey(), '2030-02');
  const utc = createLineSim({ clock: () => edge - 1, monthUtcOffsetMinutes: 0 });
  utc.advance(1);
  assert.equal(utc.monthKey(), '2030-01');
});

test('受け取り役が落ちた後の再送は届く(落ちている間に溜めない・模擬は 1 回ずつ送るだけ)', async () => {
  const env = await startEnv();
  try {
    const w = makeWorld(env);
    await env.hook.stop();
    env.hook = null;
    const lost = await env.sim.befriend(w.channelId, w.owner);
    assert.equal(lost.delivery.reason, 'connect_failed');
    const server = http.createServer((req, res) => res.writeHead(200).end('{}'));
    await new Promise((ok) => server.listen(0, LOCAL, ok));
    env.sim.setWebhookEndpoint(w.channelId, `${'http'}:${'//'}${LOCAL}:${server.address().port}`);
    const later = await env.sim.redeliver(lost.eventId);
    assert.equal(later.delivery.ok, true);
    server.closeAllConnections();
    await new Promise((ok) => server.close(ok));
    const rec = env.sim.eventLog(w.channelId)[0];
    assert.deepEqual(rec.deliveries.map((d) => d.isRedelivery), [false, true]);
  } finally {
    await env.stop();
  }
});
