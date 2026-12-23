import { test } from 'node:test';
import assert from 'node:assert/strict';
import { autoAnswer, captureConsole, createWorld, queueMessage, readJsonc, readText, sign, BRIDGE_SECRET, webhookBody } from './support.mjs';

const config = readJsonc('../wrangler.jsonc');
const consumer = config.queues.consumers[0];

test('退避: 橋へ届かない時は Queue へ { receivedAt, body } を送る(body は 1 字も変えない)', async () => {
  const world = createWorld();
  const body = webhookBody([{ type: 'message', webhookEventId: 'ev-off', message: { type: 'text', text: '改行\n{波かっこ} "引用"' } }]);
  const before = Date.now();
  const { res, ctx } = await world.webhook(body);
  assert.equal(res.status, 200);
  await ctx.drain();
  assert.equal(world.queue.sent.length, 1);
  const item = world.queue.sent[0];
  assert.deepEqual(Object.keys(item).sort(), ['body', 'receivedAt']);
  assert.equal(item.body, body);
  assert.ok(Number.isSafeInteger(item.receivedAt) && item.receivedAt >= before);
});

test('再送の待ち: 30 秒から倍々・上は 600 秒(attempts から決める)', async () => {
  const world = createWorld();
  const expected = { 1: 30, 2: 60, 3: 120, 4: 240, 5: 480, 6: 600, 7: 600, 50: 600, 100: 600 };
  for (const [attempts, seconds] of Object.entries(expected)) {
    const m = queueMessage({ receivedAt: 1893456000000, body: webhookBody() }, Number(attempts));
    await world.runQueue([m]);
    assert.equal(m.acked, false, attempts);
    assert.deepEqual(m.retried, { delaySeconds: seconds }, attempts);
  }
});

test('再送の待ちの合計: max_retries の回数ぶんで 57,930 秒(Queue の保持の 24 時間より短い)', async () => {
  const world = createWorld();
  let total = 0;
  for (let attempts = 1; attempts <= consumer.max_retries; attempts += 1) {
    const m = queueMessage({ receivedAt: 1, body: '{"events":[]}' }, attempts);
    await world.runQueue([m]);
    assert.ok(m.retried, `attempts ${attempts}`);
    total += m.retried.delaySeconds;
  }
  assert.equal(total, 57930);
  assert.ok(total < 24 * 3600);
  assert.ok(readText('../../spec/webhook-receiver.md').includes('57,930 秒'));
});

test('届いたら ack: 退避の時の receivedAt をそのまま封筒へ', async () => {
  const world = createWorld();
  const host = await world.connect();
  autoAnswer(host, world, 'ack');
  const body = webhookBody([{ type: 'message', webhookEventId: 'ev-later' }]);
  const m = queueMessage({ receivedAt: 1893456000123, body }, 3);
  await world.runQueue([m]);
  assert.equal(m.acked, true);
  assert.equal(m.retried, null);
  const d = host.json().find((x) => x.type === 'deliver');
  assert.equal(d.body, body);
  assert.equal(d.receivedAt, 1893456000123);
  assert.equal(d.signature, sign(BRIDGE_SECRET, body));
});

test('本体の nack は届かなかった物として再送へ', async () => {
  const world = createWorld();
  const host = await world.connect();
  autoAnswer(host, world, 'nack');
  const m = queueMessage({ receivedAt: 1, body: webhookBody() }, 2);
  await world.runQueue([m]);
  assert.equal(m.acked, false);
  assert.deepEqual(m.retried, { delaySeconds: 60 });
});

test('1 回の束の中で、届いた物は ack・届かない物は再送', async () => {
  const world = createWorld();
  const host = await world.connect();
  let n = 0;
  host.addEventListener('message', ({ data }) => {
    const msg = JSON.parse(data);
    if (msg.type !== 'deliver') return;
    n += 1;
    const type = n === 1 ? 'ack' : 'nack';
    queueMicrotask(() => host.send(JSON.stringify({ type, id: msg.id })));
  });
  const a = queueMessage({ receivedAt: 1, body: webhookBody() }, 1);
  const b = queueMessage({ receivedAt: 2, body: webhookBody() }, 4);
  await world.runQueue([a, b]);
  assert.equal(a.acked, true);
  assert.equal(b.acked, false);
  assert.deepEqual(b.retried, { delaySeconds: 240 });
});

test('橋の返りの本文は毎回 読み切る(読み残すと実行環境で受け手の 1 回が終わらない)', async () => {
  const world = createWorld();
  const offline = queueMessage({ receivedAt: 1, body: webhookBody() }, 1);
  await world.runQueue([offline]);
  const host = await world.connect();
  autoAnswer(host, world, 'nack');
  const refused = queueMessage({ receivedAt: 2, body: webhookBody() }, 1);
  await world.runQueue([refused]);
  const world2 = createWorld();
  autoAnswer(await world2.connect(), world2, 'ack');
  const accepted = queueMessage({ receivedAt: 3, body: webhookBody() }, 1);
  await world2.runQueue([accepted]);
  assert.deepEqual([offline.retried, refused.retried, accepted.acked], [{ delaySeconds: 30 }, { delaySeconds: 30 }, true]);
  const delivered = [...world.ns.responses, ...world2.ns.responses].filter((r) => r.status !== 101);
  assert.deepEqual(delivered.map((r) => r.status), [503, 503, 200]);
  assert.deepEqual(delivered.map((r) => r.bodyUsed), [true, true, true]);
});

test('使い切った出来事: 最後の配達で届かなければ ack して捨て、記録は理由の語と数だけ', async () => {
  const cap = captureConsole();
  try {
    const world = createWorld();
    const body = webhookBody([{ type: 'message', webhookEventId: 'ev-last', message: { type: 'text', text: 'SECRET-LOOKING-BODY' } }]);
    const last = queueMessage({ receivedAt: 1, body }, consumer.max_retries + 1);
    await world.runQueue([last]);
    assert.equal(last.acked, true);
    assert.equal(last.retried, null);
    const beforeLast = queueMessage({ receivedAt: 1, body }, consumer.max_retries);
    await world.runQueue([beforeLast]);
    assert.equal(beforeLast.acked, false);
    assert.deepEqual(beforeLast.retried, { delaySeconds: 600 });
    assert.equal(cap.lines.length, 1);
    assert.deepEqual(JSON.parse(cap.lines[0]), { outcome: 'bridge_unreachable', dropped: 1, attempts: consumer.max_retries + 1 });
    assert.equal(cap.text().includes('SECRET-LOOKING-BODY'), false);
  } finally {
    cap.restore();
  }
});

test('形の違う退避の中身は ack して捨て、数だけ記録する', async () => {
  const cap = captureConsole();
  try {
    const world = createWorld();
    for (const body of [null, 'text', { receivedAt: 1 }, { body: 42 }]) {
      const m = queueMessage(body, 1);
      await world.runQueue([m]);
      assert.equal(m.acked, true);
    }
    assert.equal(cap.lines.length, 4);
    for (const line of cap.lines) assert.deepEqual(JSON.parse(line), { outcome: 'internal_error', dropped: 1 });
  } finally {
    cap.restore();
  }
});

test('橋へ届かず Queue へも送れない時(大きさの上限など)は 503 を返し、理由の語と状態だけ記録する(本文を出さない)', async () => {
  const cap = captureConsole();
  try {
    const world = createWorld();
    world.queue.failNextSend(1);
    const body = webhookBody([{ type: 'message', webhookEventId: 'ev-big', message: { type: 'text', text: 'x'.repeat(200000) + 'BODY-MARK' } }]);
    const { res, ctx } = await world.webhook(body);
    assert.equal(res.status, 503);
    assert.equal(await res.text(), 'bridge_unreachable');
    await ctx.drain();
    assert.equal(world.queue.sent.length, 0);
    assert.deepEqual(cap.lines.map((l) => JSON.parse(l)), [{ outcome: 'bridge_unreachable', status: 503 }]);
    assert.equal(cap.text().includes('BODY-MARK'), false);
    // 本体が nack した後に Queue へ送れない時も 503(橋に渡せても、ack が無ければ預けた事にならない)
    const world2 = createWorld();
    const host = await world2.connect();
    autoAnswer(host, world2, 'nack');
    world2.queue.failNextSend(1);
    const { res: res2 } = await world2.webhook(webhookBody([{ type: 'message', webhookEventId: 'ev-nack-full' }]));
    assert.equal(res2.status, 503);
    assert.equal(world2.queue.sent.length, 0);
    // 次の再送で Queue が空いていれば 200
    const { res: res3 } = await world2.webhook(webhookBody([{ type: 'message', webhookEventId: 'ev-nack-full' }]));
    assert.equal(res3.status, 200);
    assert.equal(world2.queue.sent.length, 1);
  } finally {
    cap.restore();
  }
});
