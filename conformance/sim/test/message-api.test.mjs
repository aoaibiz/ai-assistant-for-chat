// 返信(reply)と Push と、メンション付きの本文(テキスト v2)・上限と送信数。
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { REDELIVERY_INTERVAL_MS, REDELIVERY_MAX } from '../line-sim.mjs';
import { startEnv, makeWorld, text, textV2, mentionOf, mentionAll, fakeUser, fakeGroup, fakeRoom, keyPair, publicJwk, ASSERTION_TYPE, makeJwt, issueTokenRaw, AUDIENCE, request } from './support.mjs';

async function groupEvent(env, w, parts) {
  await env.sim.inviteBot(w.channelId, w.group);
  env.hook.got.length = 0;
  await env.sim.say({ chatId: w.group, userId: w.owner, parts: parts || [{ mention: 'bot' }, ' 予定は?'] });
  return env.hook.last().body.events[0];
}

test('返信: 1 回目は通り、2 回目の返信のトークンは 400。通数に数えない', async () => {
  const env = await startEnv();
  try {
    const w = makeWorld(env);
    const ev = await groupEvent(env, w);
    const first = await env.reply(ev.replyToken, [text('はい')]);
    assert.equal(first.status, 200);
    assert.equal(first.body.sentMessages.length, 1);
    assert.match(first.body.sentMessages[0].id, /^[0-9]{18}$/);
    assert.ok(first.body.sentMessages[0].quoteToken);
    const second = await env.reply(ev.replyToken, [text('もう一度')]);
    assert.equal(second.status, 400);
    assert.equal(second.body.message, 'Invalid reply token');
    const usage = await env.api('GET', ['v2', 'bot', 'message', 'quota', 'consumption']);
    assert.deepEqual(usage.body, { totalUsage: 0 });
    const sent = env.sim.sent(w.channelId);
    assert.equal(sent.length, 1);
    assert.deepEqual([sent[0].kind, sent[0].to.type, sent[0].counted, sent[0].recipients], ['reply', 'group', 0, 0]);
  } finally {
    await env.stop();
  }
});

test('返信の窓は 1 分: 60 秒は通り、60 秒を越えると 400', async () => {
  const env = await startEnv();
  try {
    const w = makeWorld(env);
    const ev = await groupEvent(env, w);
    env.sim.advance(60 * 1000);
    assert.equal((await env.reply(ev.replyToken, [text('ぎりぎり')])).status, 200);
    env.hook.got.length = 0;
    await env.sim.say({ chatId: w.group, userId: w.owner, parts: [{ mention: 'bot' }, ' もう一度'] });
    const ev2 = env.hook.last().body.events[0];
    env.sim.advance(60 * 1000 + 1);
    const late = await env.reply(ev2.replyToken, [text('遅い')]);
    assert.equal(late.status, 400);
    assert.equal(late.body.message, 'Invalid reply token');
  } finally {
    await env.stop();
  }
});

test('返信: 知らないトークン・欠けたトークン・本文の破れは 400(破れた時はトークンを使い切らない)', async () => {
  const env = await startEnv();
  try {
    const w = makeWorld(env);
    const ev = await groupEvent(env, w);
    assert.equal((await env.reply('nope', [text('x')])).status, 400);
    assert.equal((await env.api('POST', ['v2', 'bot', 'message', 'reply'], { body: { messages: [text('x')] } })).status, 400);
    const empty = await env.reply(ev.replyToken, []);
    assert.equal(empty.status, 400);
    assert.equal(empty.body.details[0].property, 'messages');
    const six = await env.reply(ev.replyToken, Array.from({ length: 6 }, () => text('x')));
    assert.equal(six.status, 400);
    const long = await env.reply(ev.replyToken, [text('あ'.repeat(5001))]);
    assert.equal(long.status, 400);
    const kind = await env.reply(ev.replyToken, [{ type: 'image' }]);
    assert.equal(kind.status, 400);
    assert.equal((await env.reply(ev.replyToken, [text('あ'.repeat(5000))])).status, 200, '5000 字は通る・直前の破れで使い切っていない');
  } finally {
    await env.stop();
  }
});

test('返信のトークンは、別のチャネルの token では使えない', async () => {
  const env = await startEnv();
  try {
    const w = makeWorld(env);
    const ev = await groupEvent(env, w);
    const other = env.sim.createChannel();
    const kid = env.sim.registerPublicKey(other.channelId, publicJwk(keyPair(1))).kid;
    const jwt = makeJwt({ privateKey: keyPair(1).privateKey, kid, claims: { iss: other.channelId, sub: other.channelId, aud: AUDIENCE }, nowS: Math.floor(env.sim.now() / 1000) });
    const t = await issueTokenRaw(env.origin, { grant_type: 'client_credentials', client_assertion_type: ASSERTION_TYPE, client_assertion: jwt });
    const r = await request(env.origin, 'POST', ['v2', 'bot', 'message', 'reply'], {
      headers: { authorization: 'Bearer ' + t.body.access_token },
      body: { replyToken: ev.replyToken, messages: [text('x')] },
    });
    assert.equal(r.status, 400);
    assert.equal((await env.reply(ev.replyToken, [text('本来のチャネル')])).status, 200);
  } finally {
    await env.stop();
  }
});

test('再送した出来事の返信のトークン: 同じトークンで 1 回だけ。窓は再送から 1 分・元の出来事から 20 分まで', async () => {
  const env = await startEnv();
  try {
    const w = makeWorld(env);
    const ev = await groupEvent(env, w);
    env.sim.advance(5 * 60 * 1000);
    assert.equal((await env.reply(ev.replyToken, [text('遅い')])).status, 400);
    const again = await env.sim.redeliver(ev.webhookEventId);
    assert.equal(again.delivery.ok, true);
    const re = env.hook.last().body.events[0];
    assert.equal(re.webhookEventId, ev.webhookEventId);
    assert.equal(re.deliveryContext.isRedelivery, true);
    assert.equal(re.replyToken, ev.replyToken);
    assert.equal((await env.reply(re.replyToken, [text('再送の窓')])).status, 200);
    assert.equal((await env.reply(re.replyToken, [text('2 回目')])).status, 400);
    await env.sim.redeliver(ev.webhookEventId);
    assert.equal((await env.reply(ev.replyToken, [text('使用済み')])).status, 400);
  } finally {
    await env.stop();
  }
});

test('再送した出来事でも、元の出来事から 20 分を過ぎた返信のトークンは通らない', async () => {
  const env = await startEnv();
  try {
    const w = makeWorld(env);
    const ev = await groupEvent(env, w);
    env.sim.advance(21 * 60 * 1000);
    await env.sim.redeliver(ev.webhookEventId);
    assert.equal((await env.reply(ev.replyToken, [text('x')])).status, 400);
  } finally {
    await env.stop();
  }
});

test('Push: 宛先の人数で数える(グループ 2 人=2 通・1 対 1=1 通)・複数の吹き出しでも人数で数える', async () => {
  const env = await startEnv();
  try {
    const w = makeWorld(env);
    await env.sim.inviteBot(w.channelId, w.group);
    const toGroup = await env.push(w.group, [text('a'), text('b'), text('c')]);
    assert.equal(toGroup.status, 200);
    assert.equal(toGroup.body.sentMessages.length, 3);
    await env.sim.befriend(w.channelId, w.owner);
    assert.equal((await env.push(w.owner, [text('こんにちは')])).status, 200);
    const usage = await env.api('GET', ['v2', 'bot', 'message', 'quota', 'consumption']);
    assert.deepEqual(usage.body, { totalUsage: 3 });
    const sent = env.sim.sent(w.channelId);
    assert.deepEqual(sent.map((s) => [s.kind, s.recipients, s.counted]), [['push', 2, 2], ['push', 1, 1]]);
    assert.equal(env.sim.usage(w.channelId).totalUsage, 3);
  } finally {
    await env.stop();
  }
});

test('Push: ブロックした人・友だちでない人へは 200 だが数えない。知らない ID・居ないグループは 400', async () => {
  const env = await startEnv();
  try {
    const w = makeWorld(env);
    assert.equal((await env.push(w.owner, [text('x')])).status, 200, '友だちでない人');
    await env.sim.befriend(w.channelId, w.owner);
    await env.sim.block(w.channelId, w.owner);
    assert.equal((await env.push(w.owner, [text('x')])).status, 200, 'ブロックした人');
    assert.equal(env.sim.usage(w.channelId).totalUsage, 0);
    assert.deepEqual(env.sim.sent(w.channelId).map((s) => s.delivered), [false, false]);
    const unknown = await env.push(fakeUser('9'), [text('x')]);
    assert.equal(unknown.status, 400);
    assert.equal(unknown.body.message, 'Failed to send messages');
    assert.equal((await env.push(w.group, [text('x')])).status, 400, 'bot が入っていないグループ');
    assert.equal((await env.push(fakeGroup('9'), [text('x')])).status, 400);
    assert.equal((await env.push(fakeRoom('9'), [text('x')])).status, 400);
    for (const to of ['', 'x', 'U123', 123, null]) assert.equal((await env.push(to, [text('x')])).status, 400, String(to));
  } finally {
    await env.stop();
  }
});

test('Push: 再送の鍵が同じなら 409(最初の送信の内容と要求の番号を返す)・鍵が違えば別の送信', async () => {
  const env = await startEnv();
  try {
    const w = makeWorld(env);
    await env.sim.inviteBot(w.channelId, w.group);
    const key = crypto.randomUUID();
    const first = await env.push(w.group, [text('一度だけ')], { 'x-line-retry-key': key });
    assert.equal(first.status, 200);
    const dup = await env.push(w.group, [text('一度だけ')], { 'x-line-retry-key': key });
    assert.equal(dup.status, 409);
    assert.equal(dup.body.message, 'The retry key is already accepted.');
    assert.deepEqual(dup.body.sentMessages, first.body.sentMessages);
    assert.equal(dup.headers.get('x-line-accepted-request-id'), first.headers.get('x-line-request-id'));
    assert.equal(env.sim.sent(w.channelId).length, 1);
    assert.equal(env.sim.usage(w.channelId).totalUsage, 2, '2 回目は数えない');
    const other = await env.push(w.group, [text('別の鍵')], { 'x-line-retry-key': crypto.randomUUID() });
    assert.equal(other.status, 200);
    const upper = await env.push(w.group, [text('大文字')], { 'x-line-retry-key': key.toUpperCase() });
    assert.equal(upper.status, 409, '大文字と小文字は同じ鍵');
    assert.equal(env.sim.sent(w.channelId).length, 2);
  } finally {
    await env.stop();
  }
});

test('Push: 再送の鍵は 24 時間 覚え、過ぎれば新しい送信になる。形が UUID でなければ 400。失敗した送信は鍵を残さない', async () => {
  const env = await startEnv();
  try {
    const w = makeWorld(env);
    await env.sim.inviteBot(w.channelId, w.group);
    const key = crypto.randomUUID();
    assert.equal((await env.push(w.group, [text('a')], { 'x-line-retry-key': key })).status, 200);
    env.sim.advance(24 * 60 * 60 * 1000);
    assert.equal((await env.push(w.group, [text('a')], { 'x-line-retry-key': key })).status, 409, '24 時間ちょうどはまだ覚えている');
    env.sim.advance(1000);
    assert.equal((await env.push(w.group, [text('a')], { 'x-line-retry-key': key })).status, 200);
    assert.equal((await env.push(w.group, [text('a')], { 'x-line-retry-key': 'not-a-uuid' })).status, 400);
    const failKey = crypto.randomUUID();
    assert.equal((await env.push(w.group, [], { 'x-line-retry-key': failKey })).status, 400);
    assert.equal((await env.push(w.group, [text('直した')], { 'x-line-retry-key': failKey })).status, 200);
  } finally {
    await env.stop();
  }
});

test('Push: 受け付けた後で返事が失われた時(failNext after)、同じ鍵の再試行は 409 になる', async () => {
  const env = await startEnv();
  try {
    const w = makeWorld(env);
    await env.sim.inviteBot(w.channelId, w.group);
    env.sim.failNext({ route: 'push', status: 503, times: 1, after: true });
    const key = crypto.randomUUID();
    const lost = await env.push(w.group, [text('届いたが返事が無い')], { 'x-line-retry-key': key });
    assert.equal(lost.status, 503);
    assert.equal(env.sim.sent(w.channelId).length, 1);
    const retry = await env.push(w.group, [text('届いたが返事が無い')], { 'x-line-retry-key': key });
    assert.equal(retry.status, 409);
    assert.equal(env.sim.sent(w.channelId).length, 1, '重ねて送っていない');
  } finally {
    await env.stop();
  }
});

test('Push: 受け付ける前の失敗(failNext)は何も記録せず、次の呼び出しは通る', async () => {
  const env = await startEnv();
  try {
    const w = makeWorld(env);
    await env.sim.inviteBot(w.channelId, w.group);
    env.sim.failNext({ route: 'push', status: 500, times: 2 });
    assert.equal((await env.push(w.group, [text('x')])).status, 500);
    assert.equal((await env.push(w.group, [text('x')])).status, 500);
    assert.equal(env.sim.sent(w.channelId).length, 0);
    assert.equal((await env.push(w.group, [text('x')])).status, 200);
    assert.deepEqual(env.sim.requests(w.channelId).filter((r) => r.route === 'push').map((r) => r.status), [500, 500, 200]);
  } finally {
    await env.stop();
  }
});

test('月の上限: 上限に届く Push は 429。返信は上限の外。上限なし(none)は通る。月が変わると数え直す', async () => {
  const env = await startEnv();
  try {
    const w = makeWorld(env);
    await env.sim.inviteBot(w.channelId, w.group);
    env.sim.setQuota(w.channelId, { type: 'limited', value: 3 });
    assert.deepEqual((await env.api('GET', ['v2', 'bot', 'message', 'quota'])).body, { type: 'limited', value: 3 });
    assert.equal((await env.push(w.group, [text('a')])).status, 200);
    const over = await env.push(w.group, [text('b')]);
    assert.equal(over.status, 429);
    assert.equal(env.sim.usage(w.channelId).totalUsage, 2, '断られた分は数えない');
    await env.sim.say({ chatId: w.group, userId: w.owner, parts: [{ mention: 'bot' }, ' ?'] });
    const ev = env.hook.last().body.events[0];
    assert.equal((await env.reply(ev.replyToken, [text('返信は通る')])).status, 200);
    env.sim.setQuota(w.channelId, { type: 'none' });
    assert.deepEqual((await env.api('GET', ['v2', 'bot', 'message', 'quota'])).body, { type: 'none' });
    assert.equal((await env.push(w.group, [text('c')])).status, 200);
    assert.equal(env.sim.usage(w.channelId).totalUsage, 4);
    env.sim.advance(40 * 24 * 60 * 60 * 1000);
    await env.refresh();
    assert.deepEqual((await env.api('GET', ['v2', 'bot', 'message', 'quota', 'consumption'])).body, { totalUsage: 0 });
  } finally {
    await env.stop();
  }
});

test('メンション付き(テキスト v2): グループへの Push と返信で通り、記録に宛先が残る', async () => {
  const env = await startEnv();
  try {
    const w = makeWorld(env);
    const ev = await groupEvent(env, w);
    const r = await env.reply(ev.replyToken, [textV2('{m} さん、{all} に確認します', { m: mentionOf(w.midori), all: mentionAll() })]);
    assert.equal(r.status, 200);
    const p = await env.push(w.group, [textV2('{{波かっこ}} と {m}', { m: mentionOf(w.owner) })]);
    assert.equal(p.status, 200);
    const sent = env.sim.sent(w.channelId);
    assert.deepEqual(sent[0].mentions, [
      { messageIndex: 0, key: 'm', type: 'user', userId: w.midori },
      { messageIndex: 0, key: 'all', type: 'all' },
    ]);
    assert.deepEqual(sent[1].mentions, [{ messageIndex: 0, key: 'm', type: 'user', userId: w.owner }]);
    assert.equal(sent[1].messages[0].text, '{{波かっこ}} と {m}');
  } finally {
    await env.stop();
  }
});

test('メンション付きで破れば 400(居ない人・1 対 1・bot・20 個を越える・置き場の食い違い・波かっこの不対)', async () => {
  const env = await startEnv();
  try {
    const w = makeWorld(env);
    await env.sim.inviteBot(w.channelId, w.group);
    const bad = async (message, label) => {
      const r = await env.push(w.group, [message]);
      assert.equal(r.status, 400, label);
      assert.match(r.body.message, /^The request body has \d+ error\(s\)$/, label);
      assert.ok(r.body.details.length >= 1 && r.body.details.every((d) => d.message && d.property), label);
      return r;
    };
    const absent = await bad(textV2('{m}', { m: mentionOf(w.sato) }), '居ない人(グループの人でない)');
    assert.equal(absent.body.details[0].property, 'messages[0].substitution.m.mentionee.userId');
    await bad(textV2('{m}', { m: mentionOf(fakeUser('9')) }), '知らない ID');
    await bad(textV2('{m}', { m: mentionOf(env.channel.botUserId) }), 'bot は指せない');
    await bad(textV2('{m}', { m: mentionOf('abc') }), 'ID の形が違う');
    await bad(textV2('{m}', {}), '置き場に対応が無い');
    await bad(textV2('本文だけ', { m: mentionOf(w.owner) }), '使っていない対応');
    await bad(textV2('{m', { m: mentionOf(w.owner) }), '閉じない波かっこ');
    await bad(textV2('m}', {}), '開かない波かっこ');
    await bad(textV2('{bad name}', { 'bad name': mentionOf(w.owner) }), '置き場の名前の形');
    await bad(textV2('{m}', { m: { type: 'mention', mentionee: { type: 'group' } } }), 'mentionee の種類');
    await bad(textV2('{m}', { m: { type: 'sticker' } }), '対応の種類');
    const many = Object.fromEntries(Array.from({ length: 21 }, (_, i) => ['k' + i, mentionAll()]));
    const tooMany = await bad(textV2(Object.keys(many).map((k) => '{' + k + '}').join(' '), many), '21 個');
    assert.ok(tooMany.body.details.some((d) => /20 mentions/.test(d.message)));
    const twenty = Object.fromEntries(Array.from({ length: 20 }, (_, i) => ['k' + i, mentionAll()]));
    assert.equal((await env.push(w.group, [textV2(Object.keys(twenty).map((k) => '{' + k + '}').join(' '), twenty)])).status, 200, '20 個は通る');
    await env.sim.befriend(w.channelId, w.owner);
    const direct = await env.push(w.owner, [textV2('{m}', { m: mentionOf(w.owner) })]);
    assert.equal(direct.status, 400, '1 対 1 ではメンションできない');
    assert.match(direct.body.details[0].message, /group chats and multi-person chats/);
    assert.equal((await env.push(w.owner, [textV2('メンション無しの v2', {})])).status, 200);
    assert.equal(env.sim.sent(w.channelId).length, 2, '断った分は記録しない');
  } finally {
    await env.stop();
  }
});

test('メンションの宛先は、グループを出た人には使えない(出た後は 400)・複数人トークでも同じ', async () => {
  const env = await startEnv();
  try {
    const w = makeWorld(env);
    await env.sim.inviteBot(w.channelId, w.group);
    assert.equal((await env.push(w.group, [textV2('{m}', { m: mentionOf(w.midori) })])).status, 200);
    await env.sim.leaveChat(w.group, w.midori);
    assert.equal((await env.push(w.group, [textV2('{m}', { m: mentionOf(w.midori) })])).status, 400);
    const room = env.sim.createGroup({ type: 'room', name: '複数人', members: [w.owner, w.sato] }).chatId;
    await env.sim.inviteBot(w.channelId, room);
    assert.equal((await env.push(room, [textV2('{m}', { m: mentionOf(w.sato) })])).status, 200);
    assert.equal((await env.push(room, [textV2('{m}', { m: mentionOf(w.midori) })])).status, 400);
    assert.equal(env.sim.usage(w.channelId).totalUsage, 4, '出る前のグループ 2 人 + 複数人トーク 2 人');
  } finally {
    await env.stop();
  }
});

test('許す一覧に無い経路(一斉送信など)は 404 で、known: false として記録に残る', async () => {
  const env = await startEnv();
  try {
    const w = makeWorld(env);
    for (const segs of [['v2', 'bot', 'message', 'multicast'], ['v2', 'bot', 'message', 'broadcast'], ['v2', 'bot', 'message', 'narrowcast'], ['v2', 'bot', 'richmenu', 'list'], ['v2', 'bot', 'insight', 'followers']]) {
      const r = await env.api('POST', segs, { body: {} });
      assert.equal(r.status, 404, segs.join('/'));
    }
    const unknown = env.sim.requests(w.channelId).filter((r) => !r.known);
    assert.equal(unknown.length, 5, 'token が有効なら、許す一覧に無い呼び出しもチャネルに付く');
    assert.ok(unknown.every((r) => r.route === null && r.status === 404));
    assert.equal(env.sim.requests().filter((r) => !r.known).length, 5);
    assert.equal(env.sim.sent(w.channelId).length, 0);
  } finally {
    await env.stop();
  }
});

test('Webhook の再送: 既定は切で、2xx でなかった出来事を送り直さない。入の時は、時刻を進めると同じ番号と返信のトークンのまま isRedelivery が true で送り直し、2xx で止まる。回数に上限', async () => {
  const env = await startEnv();
  try {
    const w = makeWorld(env);
    const id = env.channel.channelId;
    await env.sim.inviteBot(id, w.group);
    const say = async (t) => {
      env.hook.got.length = 0;
      await env.sim.say({ chatId: w.group, userId: w.owner, parts: [{ mention: 'bot' }, ` ${t}`] });
      return env.hook.last().body.events[0];
    };
    assert.equal(env.sim.describeChannel(id).webhookRedelivery, false, '既定は切');
    env.hook.setStatus(503);
    await say('切の時');
    assert.equal((await env.sim.advanceAndRedeliver(REDELIVERY_INTERVAL_MS * 5)).redelivered, 0);
    assert.equal(env.hook.got.length, 1, '切の時は送り直さない');

    const set = await request(env.origin, 'PUT', ['_sim', 'channels', id, 'webhook-redelivery'], { body: { on: true } });
    assert.equal(set.status, 200);
    assert.equal(env.sim.describeChannel(id).webhookRedelivery, true);
    const ev = await say('入の時');
    assert.equal((await env.sim.advanceAndRedeliver(REDELIVERY_INTERVAL_MS - 1)).redelivered, 0, '間隔の前は送らない');
    env.hook.setStatus(200);
    const adv = await request(env.origin, 'POST', ['_sim', 'advance'], { body: { ms: 1 } });
    assert.equal(adv.status, 200);
    assert.equal(adv.body.redelivered, 1, '時刻を進める命令で送り直す');
    const re = env.hook.last().body.events[0];
    assert.equal(re.webhookEventId, ev.webhookEventId);
    assert.equal(re.deliveryContext.isRedelivery, true);
    assert.equal(ev.deliveryContext.isRedelivery, false);
    assert.equal(re.replyToken, ev.replyToken);
    assert.equal(env.hook.last().signatureOk, true);
    assert.equal((await env.sim.advanceAndRedeliver(REDELIVERY_INTERVAL_MS * 5)).redelivered, 0, '2xx の後は送り直さない');
    assert.equal(env.hook.got.length, 2);

    env.hook.setStatus(500);
    await say('ずっと失敗');
    let total = 0;
    for (let i = 0; i < REDELIVERY_MAX + 2; i += 1) total += (await env.sim.advanceAndRedeliver(REDELIVERY_INTERVAL_MS)).redelivered;
    assert.equal(total, REDELIVERY_MAX, '回数の上限で止まる');

    // 切 → 入: 切にした時に待ちを消す。期限の前にもう 1 回 入にしても、切の前の失敗は送り直さない
    env.hook.setStatus(500);
    await say('切の前の失敗');
    assert.equal((await request(env.origin, 'PUT', ['_sim', 'channels', id, 'webhook-redelivery'], { body: { on: false } })).status, 200);
    assert.equal((await request(env.origin, 'PUT', ['_sim', 'channels', id, 'webhook-redelivery'], { body: { on: true } })).status, 200);
    env.hook.setStatus(200);
    assert.equal((await env.sim.advanceAndRedeliver(REDELIVERY_INTERVAL_MS * 5)).redelivered, 0, '切の前の失敗は送り直さない');
    assert.equal(env.hook.got.length, 1);
    env.hook.setStatus(500);
    await say('入にし直した後の失敗');
    env.hook.setStatus(200);
    assert.equal((await env.sim.advanceAndRedeliver(REDELIVERY_INTERVAL_MS)).redelivered, 1, '入にし直した後の失敗は送り直す');
  } finally {
    await env.stop();
  }
});
