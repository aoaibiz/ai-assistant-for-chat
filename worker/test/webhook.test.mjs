import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  BRIDGE_SECRET,
  LINE_SECRET,
  autoAnswer,
  captureConsole,
  createWorld,
  firstDeliver,
  flush,
  queueMessage,
  sign,
  webhookBody,
} from './support.mjs';

const TRICKY_TEXT = `記号 "引用" 'single' \\ / { } {{x}} {名前} <tag> & % $ 改行\n2 行目\r\nタブ\t 絵文字 🍎👨‍👩‍👧 ${'長'.repeat(20000)}`;

test('経路: /health は GET で 200 ok・ほかは 404・/bridge の upgrade でない要求は 426', async () => {
  const world = createWorld();
  let { res } = await world.request('/health');
  assert.equal(res.status, 200);
  assert.equal(await res.text(), 'ok');
  ({ res } = await world.request('/health', { method: 'POST', body: 'x' }));
  assert.equal(res.status, 404);
  ({ res } = await world.request('/webhook'));
  assert.equal(res.status, 404);
  ({ res } = await world.request('/nowhere'));
  assert.equal(res.status, 404);
  ({ res } = await world.request('/deliver', { method: 'POST', body: 'x' }));
  assert.equal(res.status, 404, '橋の中の経路は外から届かない');
  ({ res } = await world.request('/bridge'));
  assert.equal(res.status, 426);
  assert.equal(world.ns.fetches, 0, 'upgrade でない要求は橋を起こさない');
  ({ res } = await world.request('/bridge', { headers: { upgrade: 'WebSocket' } }));
  assert.equal(res.status, 101);
  assert.ok(res.webSocket);
});

test('署名なし・違う鍵の署名・body を変えた署名・形の違う署名は 401 で、橋にも Queue にも流さない', async () => {
  const world = createWorld();
  const host = await world.connect();
  autoAnswer(host, world, 'ack');
  const body = webhookBody();
  const cases = [
    { signature: null },
    { signature: '' },
    { signature: sign('another-channel-secret', body) },
    { signature: sign(LINE_SECRET, `${body} `) },
    { signature: sign(BRIDGE_SECRET, body) },
    { signature: 'not base64 !!' },
    { signature: 'A'.repeat(500) },
    { signature: sign(LINE_SECRET, body).slice(0, -4) },
  ];
  for (const c of cases) {
    const { res, ctx } = await world.webhook(body, c);
    assert.equal(res.status, 401, JSON.stringify(c).slice(0, 40));
    assert.equal(await res.text(), 'signature_invalid');
    assert.equal(ctx.tasks.length, 0);
  }
  await flush(world.state);
  assert.equal(host.json().filter((m) => m.type === 'deliver').length, 0);
  assert.equal(world.queue.sent.length, 0);
});

test('チャネルシークレットが入っていない時は、どの署名も 401(閉じる側に倒す)', async () => {
  const world = createWorld({ lineSecret: undefined });
  const body = webhookBody();
  const { res } = await world.webhook(body, { secret: LINE_SECRET });
  assert.equal(res.status, 401);
  const { res: res2 } = await world.webhook(body, { signature: sign('', body || 'x') });
  assert.equal(res2.status, 401);
});

test('署名が合い JSON でない body は 400 で流さない', async () => {
  const world = createWorld();
  for (const body of ['not json', '{"events":[', '']) {
    const { res, ctx } = await world.webhook(body);
    assert.equal(res.status, 400);
    assert.equal(ctx.tasks.length, 0);
  }
  assert.equal(world.queue.sent.length, 0);
});

test('署名が合い events が配列でない body は 200 で終わり、何も流さない', async () => {
  const world = createWorld();
  for (const body of ['{}', 'null', '[]', '"text"', '{"events":{}}', '{"events":"x"}', '{"destination":"x"}']) {
    const { res, ctx } = await world.webhook(body);
    assert.equal(res.status, 200, body);
    assert.equal(ctx.tasks.length, 0, body);
  }
  assert.equal(world.queue.sent.length, 0);
  assert.equal(world.ns.fetches, 0);
});

test('署名が合えば橋へ流し、本体の ack の後に 200: body は 1 字も変えず、転送の署名は橋の共有の鍵', async () => {
  const world = createWorld();
  const host = await world.connect();
  autoAnswer(host, world, 'ack');
  const body = webhookBody([{ type: 'message', webhookEventId: 'ev-tricky', message: { type: 'text', text: TRICKY_TEXT } }]);
  const before = Date.now();
  const { res, ctx } = await world.webhook(body);
  assert.equal(res.status, 200);
  assert.equal(ctx.tasks.length, 1);
  await ctx.drain();
  const delivers = host.json().filter((m) => m.type === 'deliver');
  assert.equal(delivers.length, 1);
  const d = delivers[0];
  assert.equal(d.body, body);
  assert.equal(JSON.parse(d.body).events[0].message.text, TRICKY_TEXT);
  assert.equal(d.signature, sign(BRIDGE_SECRET, body));
  assert.notEqual(d.signature, sign(LINE_SECRET, body));
  assert.ok(Number.isSafeInteger(d.receivedAt) && d.receivedAt >= before && d.receivedAt <= Date.now());
  assert.match(d.id, /^[0-9a-f-]{36}$/);
  assert.deepEqual(Object.keys(d).sort(), ['body', 'id', 'receivedAt', 'signature', 'type']);
  assert.equal(world.queue.sent.length, 0);
});

test('200 は本体の ack が返った後に返る(ack の前には返らない・流しは waitUntil にも渡す)', async () => {
  const world = createWorld();
  const host = await world.connect();
  const body = webhookBody();
  const pending = world.webhookPending(body);
  await firstDeliver(host);
  await flush(world.state);
  assert.equal(pending.settled(), false, 'ack が来るまで返らない');
  assert.equal(pending.ctx.tasks.length, 1, '流しは waitUntil にも渡してある');
  const d = host.json().find((m) => m.type === 'deliver');
  host.send(JSON.stringify({ type: 'ack', id: d.id }));
  const res = await pending.response;
  assert.equal(res.status, 200);
  await pending.ctx.drain();
  assert.equal(world.queue.sent.length, 0);
});

test('本体が nack・つながっていない時は、Queue へ送れた後に 200(Queue へ送る前には返らない)', async () => {
  const world = createWorld();
  const host = await world.connect();
  autoAnswer(host, world, 'nack');
  const body = webhookBody([{ type: 'message', webhookEventId: 'ev-nack-200' }]);
  const { res } = await world.webhook(body);
  assert.equal(res.status, 200);
  assert.equal(world.queue.sent.length, 1, '200 の時には Queue に在る');
  assert.equal(world.queue.sent[0].body, body);
  const offline = createWorld();
  const { res: res2 } = await offline.webhook(body);
  assert.equal(res2.status, 200);
  assert.equal(offline.queue.sent.length, 1);
});

test('記録に body・ヘッダー・秘密を出さない', async () => {
  const cap = captureConsole();
  try {
    const world = createWorld();
    const marker = 'BODY-MARKER-本文-' + 'm'.repeat(8);
    const body = webhookBody([{ type: 'message', webhookEventId: 'ev-log', message: { type: 'text', text: marker } }]);
    await world.webhook(body, { signature: sign('wrong-secret-x', body) });
    const { ctx } = await world.webhook(body);
    await ctx.drain();
    world.queue.failNextSend(1);
    const { ctx: ctx2 } = await world.webhook(body);
    await ctx2.drain();
    await world.runQueue([queueMessage({ receivedAt: 1, body }, 101)]);
    const all = cap.text();
    assert.ok(cap.lines.length >= 2, '理由の語の記録は在る');
    for (const value of [marker, LINE_SECRET, BRIDGE_SECRET, sign(LINE_SECRET, body), 'x-line-signature']) {
      assert.equal(all.includes(value), false, value.slice(0, 12));
    }
    for (const line of cap.lines) {
      const row = JSON.parse(line);
      assert.match(row.outcome, /^[a-z_]+$/);
    }
  } finally {
    cap.restore();
  }
});
