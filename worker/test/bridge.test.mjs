import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BRIDGE_SECRET, autoAnswer, authMessage, createWorld, firstDeliver, flush, sign, webhookBody } from './support.mjs';

async function upgrade(world) {
  return world.connect({ auth: false });
}

test('認証: 正しい auth に auth-ok を返し、接続の付記に認証済みの印を付ける', async () => {
  const world = createWorld();
  const host = await world.connect();
  assert.deepEqual(host.json(), [{ type: 'auth-ok' }]);
  assert.equal(host.readyState, 1);
  const server = world.state.sockets[0];
  assert.equal(server.deserializeAttachment().authed, true);
  assert.equal(world.state.autoResponse.request, 'ping');
  assert.equal(world.state.autoResponse.response, 'pong');
});

test('認証なし: auth のほかの封筒は 1008 で閉じる', async () => {
  for (const envelope of [
    { type: 'ack', id: 'x' },
    { type: 'nack', id: 'x' },
    { type: 'deliver', id: 'x', body: '{}', signature: 'AA==', receivedAt: 1 },
    { type: 'unknown' },
  ]) {
    const world = createWorld();
    const host = await upgrade(world);
    host.send(JSON.stringify(envelope));
    await flush(world.state);
    assert.deepEqual(host.closed, { code: 1008, reason: 'bridge_auth_failed' }, envelope.type);
  }
});

test('違う署名・形の違う auth は 1008 bridge_auth_failed で閉じる', async () => {
  const now = Date.now();
  const bad = [
    authMessage('another-shared-secret', now),
    JSON.stringify({ type: 'auth', v: 1, ts: now, sig: sign(BRIDGE_SECRET, `bridge-auth:v2:${now}`) }),
    JSON.stringify({ type: 'auth', v: 2, ts: now, sig: sign(BRIDGE_SECRET, `bridge-auth:v1:${now}`) }),
    JSON.stringify({ type: 'auth', v: 1, ts: String(now), sig: sign(BRIDGE_SECRET, `bridge-auth:v1:${now}`) }),
    JSON.stringify({ type: 'auth', v: 1, ts: now }),
    JSON.stringify({ type: 'auth', v: 1, ts: now, sig: '' }),
  ];
  for (const text of bad) {
    const world = createWorld();
    const host = await upgrade(world);
    host.send(text);
    await flush(world.state);
    assert.deepEqual(host.closed, { code: 1008, reason: 'bridge_auth_failed' }, text.slice(0, 60));
    assert.equal(host.json().length, 0);
  }
});

test('時刻のずれ: 120 秒を越えると 1008 clock_skew・内なら通る', async () => {
  for (const [offset, expected] of [[-121000, 'clock_skew'], [121000, 'clock_skew'], [-119000, null], [119000, null]]) {
    const world = createWorld();
    const host = await world.connect({ ts: Date.now() + offset });
    if (expected) {
      assert.deepEqual(host.closed, { code: 1008, reason: expected }, String(offset));
    } else {
      assert.equal(host.closed, null, String(offset));
      assert.deepEqual(host.json(), [{ type: 'auth-ok' }]);
    }
  }
});

test('形の壊れた封筒(JSON でない・配列・binary)は 1008 で閉じる', async () => {
  for (const send of ['not json', '[1,2]', '{"type":1}', new Uint8Array([1, 2]).buffer]) {
    const world = createWorld();
    const host = await world.connect();
    host.send(send);
    await flush(world.state);
    assert.equal(host.closed?.code, 1008);
  }
});

test('生存の確認: 文字列 ping は自動応答の pong(橋の処理を起こさない)', async () => {
  const world = createWorld();
  const host = await upgrade(world);
  const calls = world.state.messageCalls;
  host.send('ping');
  await flush(world.state);
  assert.deepEqual(host.messages, ['pong']);
  assert.equal(world.state.autoResponses, 1);
  assert.equal(world.state.messageCalls, calls);
  assert.equal(host.closed, null, '認証の前の ping では閉じない');
});

test('2 本目の接続が認証されたら、古い方を 1000 で閉じ、配りは新しい方へ', async () => {
  const world = createWorld();
  const first = await world.connect();
  const pending = await upgrade(world);
  await flush(world.state);
  assert.equal(first.closed, null, '認証の前の接続は古い方を閉じない');
  pending.send(authMessage(BRIDGE_SECRET, Date.now()));
  await flush(world.state);
  assert.deepEqual(first.closed, { code: 1000, reason: 'replaced' });
  autoAnswer(pending, world, 'ack');
  const { ctx } = await world.webhook(webhookBody());
  await ctx.drain();
  assert.equal(pending.json().filter((m) => m.type === 'deliver').length, 1);
  assert.equal(world.queue.sent.length, 0);
});

test('ack を待つ: ack で 200・nack は Queue へ', async () => {
  const world = createWorld();
  const host = await world.connect();
  autoAnswer(host, world, 'ack');
  let r = await world.webhook(webhookBody());
  assert.equal(r.res.status, 200);
  await r.ctx.drain();
  assert.equal(world.queue.sent.length, 0);

  const world2 = createWorld();
  const host2 = await world2.connect();
  autoAnswer(host2, world2, 'nack');
  const body = webhookBody([{ type: 'message', webhookEventId: 'ev-nack' }]);
  r = await world2.webhook(body);
  await r.ctx.drain();
  assert.equal(world2.queue.sent.length, 1);
  assert.equal(world2.queue.sent[0].body, body);
});

test('ack の時間切れ: 10 秒 返らなければ失敗として Queue へ(9.999 秒ではまだ待つ)', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const world = createWorld();
  const host = await world.connect();
  autoAnswer(host, world, 'silent');
  const delivered = firstDeliver(host);
  const body = webhookBody([{ type: 'message', webhookEventId: 'ev-timeout' }]);
  const pending = world.webhookPending(body);
  await delivered;
  assert.equal(host.json().filter((m) => m.type === 'deliver').length, 1);
  t.mock.timers.tick(9999);
  await flush(world.state);
  assert.equal(pending.settled(), false);
  assert.equal(world.queue.sent.length, 0);
  t.mock.timers.tick(1);
  const res = await pending.response;
  assert.equal(res.status, 200);
  await pending.ctx.drain();
  assert.equal(world.queue.sent.length, 1);
  assert.equal(world.queue.sent[0].body, body);
});

test('ack を待つ間に本体が切れたら、すぐ失敗として Queue へ', async () => {
  const world = createWorld();
  const host = await world.connect();
  const pending = world.webhookPending(webhookBody());
  await firstDeliver(host);
  host.close(1001, 'going away');
  assert.equal((await pending.response).status, 200);
  await pending.ctx.drain();
  assert.equal(world.queue.sent.length, 1);
});

test('本体が つながっていない時は Queue へ', async () => {
  const world = createWorld();
  const body = webhookBody();
  const { res, ctx } = await world.webhook(body);
  assert.equal(res.status, 200);
  await ctx.drain();
  assert.equal(world.queue.sent.length, 1);
  const unauthed = await upgrade(world);
  const r = await world.webhook(body);
  await r.ctx.drain();
  assert.equal(world.queue.sent.length, 2, '認証の前の接続へは配らない');
  assert.equal(unauthed.json().length, 0);
});

test('認証の後: 知らない type は読み飛ばす・違う番号の ack は無視・長すぎる番号は閉じる', async () => {
  const world = createWorld();
  const host = await world.connect();
  host.send(JSON.stringify({ type: 'hello', extra: { a: 1 } }));
  await flush(world.state);
  assert.equal(host.closed, null);
  const pending = world.webhookPending(webhookBody());
  const d = await firstDeliver(host);
  host.send(JSON.stringify({ type: 'ack', id: 'not-the-id' }));
  await flush(world.state);
  assert.equal(world.state.object.pending.size, 1, '違う番号の ack では解けない');
  assert.equal(pending.settled(), false);
  host.send(JSON.stringify({ type: 'ack', id: d.id }));
  assert.equal((await pending.response).status, 200);
  await pending.ctx.drain();
  assert.equal(world.queue.sent.length, 0);
  host.send(JSON.stringify({ type: 'ack', id: 'x'.repeat(101) }));
  await flush(world.state);
  assert.equal(host.closed?.code, 1008);
});

test('休止から起き直しても、認証済みの接続へ配れる(印は接続の付記に在る)', async () => {
  const world = createWorld();
  const host = await world.connect();
  autoAnswer(host, world, 'ack');
  world.ns.evict('main');
  const { ctx } = await world.webhook(webhookBody());
  await ctx.drain();
  assert.equal(host.json().filter((m) => m.type === 'deliver').length, 1);
  assert.equal(world.queue.sent.length, 0);
});

test('橋の共有の鍵が入っていない時は、認証を通さず、配りは Queue へ', async () => {
  const world = createWorld({ bridgeSecret: undefined });
  const host = await upgrade(world);
  host.send(authMessage(BRIDGE_SECRET, Date.now()));
  await flush(world.state);
  assert.equal(host.closed?.code, 1008);
  const { ctx } = await world.webhook(webhookBody());
  await ctx.drain();
  assert.equal(world.queue.sent.length, 1);
});
