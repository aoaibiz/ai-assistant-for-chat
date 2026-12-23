// 受け口と handoff を本物でつなぎ、処理の途中で常駐が止まった時と、質問を書くのが遅い時の動きを確かめる
// (spec/access-control.md §1 の 3 と 7・§5・spec/handoff.md §1 の「同じ出来事」)。
// 常駐が止まった所は、置き場の書き込みの k 番目から先を全部 失敗させて作る(それより前に書いた物だけが置き場に残る)。
// 常駐を新しく起こした形は、同じ置き場に新しい部品を組んで作る。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { createStore } from '../lib/core/store.mjs';
import { createClock } from '../lib/core/clock.mjs';
import { createLog } from '../lib/core/log.mjs';
import { createSchema } from '../lib/core/schema.mjs';
import { mergeConfig } from '../lib/core/config.mjs';
import * as reasons from '../lib/core/reasons.mjs';
import * as hmac from '../lib/core/hmac.mjs';
import { SUBMIT_WAIT_MS, createIntake } from '../lib/parts/intake.mjs';
import { createAccess } from '../lib/parts/access.mjs';
import { createMention } from '../lib/parts/mention.mjs';
import { createHandoff } from '../lib/parts/handoff.mjs';
import { createLineSim, REDELIVERY_INTERVAL_MS } from '../../conformance/sim/line-sim.mjs';

const START = '2030-01-12T03:15:00Z';
const SECRET = ['fake', 'bridge', 'secret', 'D'.repeat(10)].join('_');
const U = (c) => `U${c.repeat(32)}`;
const OWNER = U('a');
const BOT = U('b');
const MUTATING = ['writeJson', 'writeText', 'appendLine', 'appendJsonl', 'move', 'remove'];
const homes = [];

after(async () => {
  await Promise.all(homes.map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })));
});

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let counter = 0;
const nextId = () => `01JDUR${String(++counter).padStart(8, '0')}EVENTID`;

function say(text, userId = OWNER) {
  return {
    type: 'message',
    mode: 'active',
    timestamp: Date.parse(START),
    webhookEventId: nextId(),
    deliveryContext: { isRedelivery: false },
    source: { type: 'user', userId },
    replyToken: 'r'.repeat(32),
    message: { type: 'text', id: '1', text },
  };
}

function envelope(events) {
  const body = JSON.stringify({ destination: U('f'), events });
  return { body, signature: hmac.hmacSha256Base64(SECRET, body) };
}

async function makeHome(owner = OWNER) {
  const home = await mkdtemp(join(tmpdir(), 'aafc-intake-durable-'));
  homes.push(home);
  await writeFile(join(home, '.test-home'), '');
  await mkdir(join(home, 'state'), { recursive: true });
  const access = { schema: 'aafc-access/1', rev: 1, owner, users: [owner], groups: [], rooms: [], candidates: [] };
  await writeFile(join(home, 'state', 'access.json'), JSON.stringify(access));
  return home;
}

// 置き場の書き込みを数え、stopAt 番目から先を全部 失敗させる(止まった常駐の形)。
function haltingStore(real, stopAt) {
  const state = { writes: 0, halted: false };
  const wrapped = { ...real };
  for (const name of MUTATING) {
    wrapped[name] = async (...args) => {
      state.writes += 1;
      if (stopAt !== null && state.writes >= stopAt) state.halted = true;
      if (state.halted) throw new reasons.ReasonError('store_error', 'halted');
      return real[name](...args);
    };
  }
  return { store: wrapped, state };
}

// 常駐 1 つぶんの部品(受け口・相手の決まり・handoff は本物。文脈・人・届け方・LINE は作り物)。
function makeHost(home, { stopAt = null, contextDelayMs = 0, submitWaitMs } = {}) {
  const clockEnv = { AAFC_TEST_MODE: '1', AAFC_NOW: START };
  const clock = createClock({ home, env: clockEnv });
  const { store, state } = haltingStore(createStore(home), stopAt);
  const schema = createSchema();
  const errs = [];
  const log = createLog({ store, clock, schema, stderr: { write: (s) => errs.push(String(s)) }, home });
  log.addSecret(SECRET);
  const config = mergeConfig({ handoff: { pollMs: 20 } });
  const delivered = [];
  const replies = [];
  const parts = {
    context: {
      async isStale() {
        return true;
      },
      async fetchFor() {
        if (contextDelayMs > 0) await delay(contextDelayMs);
        return { status: 'ok', outcome: null, savedAt: clock.iso() };
      },
      async excerptFor() {
        return null;
      },
    },
    people: {
      blockFor: async () => ({ requester: null, mentioned: [], roster: [] }),
      validateMentions: async () => ({ count: 0 }),
      ensureBuildTask: async () => ({ taskId: null, created: false }),
      observe: async () => ({ added: false }),
      memberJoined: async () => ({ changed: false }),
      memberLeft: async () => ({ changed: false }),
    },
    delivery: {
      splitText: (text) => [text],
      deliverAnswer: async ({ question }) => {
        delivered.push(question.id);
        return { status: 'delivered', via: 'push', reason: null };
      },
      replyOnce: async ({ text }) => {
        replies.push(text);
        return { delivered: true, reason: null };
      },
    },
    lineClient: {
      memberProfile: async () => ({ displayName: '持ち主' }),
      groupSummary: async () => ({ groupName: 'グループ名' }),
      botInfo: async () => ({ userId: BOT, displayName: 'アシスタント' }),
    },
  };
  const ctx = {
    home, config, store, clock, log, reasons, schema, hmac, ports: {}, parts, secrets: { bridge: SECRET }, env: {},
    ...(submitWaitMs === undefined ? {} : { submitWaitMs }),
  };
  parts.access = createAccess(ctx);
  parts.mention = createMention(ctx);
  parts.handoff = createHandoff(ctx);
  const intake = createIntake(ctx);
  return {
    state,
    delivered,
    replies,
    errs,
    handoff: parts.handoff,
    send: (events) => intake.handleEnvelope(envelope(events)),
    receive: (env) => intake.handleEnvelope(env),
    questions: async () => {
      const names = (await createStore(home).list('state/questions')).filter((n) => n.endsWith('.json'));
      const docs = [];
      for (const n of names) docs.push(JSON.parse(await readFile(join(home, 'state', 'questions', n), 'utf8')));
      return docs;
    },
  };
}

const outcomes = (result) => result.results.map((r) => r.outcome);

async function answerAll(host) {
  for (const q of await host.questions()) {
    if (q.closedAt) continue;
    await host.handoff.writeAnswer(q.id, { text: 'はい' });
  }
  await host.handoff.poll();
}

// 新しい質問の出来事: きれいに流した時の書き込みの数を数え、その全部の段で止めて起こし直す。
test('新しい質問: 処理のどの段で常駐が止まっても、再送で質問は 1 つ・ack・答えは 1 回 届く', async () => {
  const cleanHome = await makeHome();
  const clean = makeHost(cleanHome);
  const sample = say('予定は?');
  const ok = await clean.send([sample]);
  assert.equal(ok.ack, true);
  const total = clean.state.writes;
  assert.ok(total >= 3, `書き込み ${total} 回`);
  for (let k = 1; k <= total; k += 1) {
    const home = await makeHome();
    const ev = say(`予定は? ${k}`);
    const dying = makeHost(home, { stopAt: k });
    const first = await dying.send([ev]);
    assert.equal(first.ack, false, `k=${k}: 止まった常駐は ack しない`);
    const host = makeHost(home);
    const again = await host.send([ev]);
    assert.equal(again.ack, true, `k=${k}: 再送は ack`);
    assert.ok(['question_opened', 'duplicate_event'].includes(outcomes(again)[0]), `k=${k}: ${outcomes(again)[0]}`);
    const qs = await host.questions();
    assert.equal(qs.length, 1, `k=${k}: 質問は 1 つ`);
    assert.equal(qs[0].webhookEventId, ev.webhookEventId);
    assert.equal(qs[0].text, `予定は? ${k}`, `k=${k}: 発話が欠けない`);
    assert.equal(qs[0].followUps.length, 0, `k=${k}: 同じ発話を束ねに足さない`);
    const third = await host.send([ev]);
    assert.deepEqual(outcomes(third), ['duplicate_event'], `k=${k}: 済んだ後の再送は重複`);
    assert.equal((await host.questions()).length, 1);
    await answerAll(host);
    await host.handoff.poll();
    assert.deepEqual(host.delivered, [qs[0].id], `k=${k}: 答えは 1 回`);
  }
});

test('束ねる追い打ち: 処理のどの段で常駐が止まっても、再送で追い打ちは 1 回だけ足され、質問は 1 つ', async () => {
  const cleanHome = await makeHome();
  const clean = makeHost(cleanHome);
  await clean.send([say('最初の質問')]);
  const before = clean.state.writes;
  await clean.send([say('追い打ち')]);
  const total = clean.state.writes - before;
  assert.ok(total >= 2, `書き込み ${total} 回`);
  for (let k = 1; k <= total; k += 1) {
    const home = await makeHome();
    const opening = say('最初の質問');
    const follow = say(`追い打ち ${k}`);
    const dying = makeHost(home);
    assert.equal((await dying.send([opening])).ack, true);
    const stopAt = dying.state.writes + k;
    const halting = makeHost(home, { stopAt: k });
    const first = await halting.send([follow]);
    assert.equal(first.ack, false, `k=${k} (通しの ${stopAt} 番目)`);
    const host = makeHost(home);
    const again = await host.send([follow]);
    assert.equal(again.ack, true, `k=${k}: 再送は ack`);
    const qs = await host.questions();
    assert.equal(qs.length, 1, `k=${k}: 質問は 1 つ`);
    const hits = qs[0].followUps.filter((f) => f.webhookEventId === follow.webhookEventId);
    assert.equal(hits.length, 1, `k=${k}: 追い打ちは 1 回`);
    assert.equal(hits[0].text, `追い打ち ${k}`);
    assert.deepEqual(outcomes(await host.send([follow])), ['duplicate_event']);
    await answerAll(host);
    assert.equal(host.delivered.length, 1, `k=${k}: 答えは 1 回`);
  }
});

test('処理の途中に同じ出来事がもう 1 回 届いても、二重に処理せず、済みと答えて捨てもしない', async () => {
  const home = await makeHome();
  const host = makeHost(home, { contextDelayMs: 400, submitWaitMs: 2000 });
  const ev = say('同時の再送');
  const [a, b] = await Promise.all([host.send([ev]), delay(50).then(() => host.send([ev]))]);
  assert.equal(a.ack, true);
  assert.equal(b.ack, true);
  const kinds = [...outcomes(a), ...outcomes(b)].sort();
  assert.deepEqual(kinds, ['duplicate_event', 'question_opened']);
  assert.equal((await host.questions()).length, 1);
  await answerAll(host);
  assert.equal(host.delivered.length, 1);
});

test(`文脈の取り直しが受け口の待ちの上限(${SUBMIT_WAIT_MS} ms)を越える質問: nack の後の再送でも、発話が欠けず・質問は 1 つ・答えは 1 回`, async () => {
  const home = await makeHome();
  const host = makeHost(home, { contextDelayMs: SUBMIT_WAIT_MS + 700 });
  const ev = say('文脈が遅い時の質問');
  const started = Date.now();
  const first = await host.send([ev]);
  const took = Date.now() - started;
  assert.equal(first.ack, false);
  assert.equal(first.reason, 'question_write_timeout');
  assert.ok(took >= SUBMIT_WAIT_MS - 100 && took < SUBMIT_WAIT_MS + 600, `待ち ${took} ms`);
  assert.equal((await host.questions()).length, 0, 'まだ書いていない');
  // 書いている途中の再送(橋の退避からの再送)は、同じ書き込みの続きを待つ
  const second = await host.send([ev]);
  assert.equal(second.ack, true);
  assert.deepEqual(outcomes(second), ['question_opened']);
  const qs = await host.questions();
  assert.equal(qs.length, 1);
  assert.equal(qs[0].text, '文脈が遅い時の質問');
  // 書けた後の再送は重複
  assert.deepEqual(outcomes(await host.send([ev])), ['duplicate_event']);
  assert.equal((await host.questions()).length, 1);
  await answerAll(host);
  await host.handoff.poll();
  assert.deepEqual(host.delivered, [qs[0].id]);
  // 遅い取り直しの途中で常駐が止まった時も、新しく起こした常駐への再送で質問は 1 つ
  const home2 = await makeHome();
  const dying = makeHost(home2, { contextDelayMs: SUBMIT_WAIT_MS + 700, stopAt: 1 });
  const ev2 = say('止まった後の質問');
  assert.equal((await dying.send([ev2])).ack, false);
  const fresh = makeHost(home2);
  assert.deepEqual(outcomes(await fresh.send([ev2])), ['question_opened']);
  assert.equal((await fresh.questions()).length, 1);
});

// ペアリング: コードを 1 つ出した置き場(役は user・期限は 15 分)。
const CODE = 'ABCD2345';
const NEWBIE = U('c');
async function makePairingHome() {
  const home = await makeHome();
  const salt = '0'.repeat(32);
  const createdAt = new Date(Date.parse(START)).toISOString();
  const pairing = {
    schema: 'aafc-pairing/1',
    codeHash: hmac.sha256Hex(salt + CODE),
    salt,
    role: 'user',
    createdAt,
    expiresAt: new Date(Date.parse(START) + 15 * 60 * 1000).toISOString(),
    attemptsLeft: 5,
  };
  await writeFile(join(home, 'state', 'pairing.json'), JSON.stringify(pairing));
  return home;
}

const readState = async (home, rel) => {
  try {
    return JSON.parse(await readFile(join(home, rel), 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
};

test('ペアリングが通る出来事: 処理のどの段で常駐が止まっても、再送は質問にならず・返事は多くて 1 回・登録とコードの片付けは 1 回', async () => {
  const cleanHome = await makePairingHome();
  const clean = makeHost(cleanHome);
  const sample = say('ABCD-2345', NEWBIE);
  const ok = await clean.send([sample]);
  assert.deepEqual(outcomes(ok), ['pairing_ok']);
  assert.equal(ok.ack, true);
  const total = clean.state.writes;
  const access = await readState(cleanHome, 'state/access.json');
  assert.deepEqual(access.pairedEvents, [{ eventId: sample.webhookEventId, userId: NEWBIE, codeCreatedAt: new Date(Date.parse(START)).toISOString() }]);
  assert.deepEqual(outcomes(await clean.send([sample])), ['duplicate_event']);
  assert.ok(total >= 4, `書き込み ${total} 回`);
  for (let k = 1; k <= total; k += 1) {
    const home = await makePairingHome();
    const ev = say('ABCD-2345', NEWBIE);
    const dying = makeHost(home, { stopAt: k });
    const first = await dying.send([ev]);
    assert.equal(first.ack, false, `k=${k}: 止まった常駐は ack しない`);
    const host = makeHost(home);
    const again = await host.send([{ ...ev, deliveryContext: { isRedelivery: true } }]);
    assert.equal(again.ack, true, `k=${k}: 再送は ack`);
    assert.ok(['pairing_ok', 'duplicate_event'].includes(outcomes(again)[0]), `k=${k}: ${outcomes(again)[0]}`);
    assert.deepEqual(await host.questions(), [], `k=${k}: 再送は質問にならない`);
    assert.ok(dying.replies.length + host.replies.length <= 1, `k=${k}: 返事は多くて 1 回`);
    const acc = await readState(home, 'state/access.json');
    assert.ok(acc.users.includes(NEWBIE), `k=${k}: 登録`);
    assert.equal(acc.pairedEvents.filter((p) => p.eventId === ev.webhookEventId).length, 1, `k=${k}: 出来事の番号は許可リストに 1 つ`);
    assert.equal(await readState(home, 'state/pairing.json'), null, `k=${k}: 使ったコードは残らない`);
    const conv = await readState(home, `state/conversations/${NEWBIE}.json`);
    assert.equal(conv.status, 'active', `k=${k}`);
    assert.equal(conv.registeredBy, 'pairing', `k=${k}`);
    assert.deepEqual(outcomes(await host.send([ev])), ['duplicate_event'], `k=${k}: 済んだ後の再送も重複`);
    assert.deepEqual(outcomes(await host.send([say('次の発話は質問', NEWBIE)])), ['question_opened'], `k=${k}: 登録した人の次の発話は質問`);
    assert.equal((await host.questions()).length, 1);
  }
});

// 受け取り役の代わり: 届いた出来事を本体の受け口へ渡し、ack なら 200、ack でなければ 503(本体へ渡せない時の受け取り役の返り)。
async function startRelay(currentHost) {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      let status = 503;
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const result = await currentHost().send(body.events);
        status = result.ack ? 200 : 503;
      } catch {
        status = 503;
      }
      res.writeHead(status).end();
    });
  });
  const local = ['127', '0', '0', '1'].join('.');
  await new Promise((ok) => server.listen(0, local, ok));
  return {
    url: `${'http'}:${'//'}${local}:${server.address().port}/webhook`,
    stop: () => new Promise((ok) => {
      server.closeAllConnections();
      server.close(ok);
    }),
  };
}

test('Webhook の再送: 503 を受けた出来事は、再送が入なら直った後の再送で 1 回だけ質問になる。切なら送り直さず、質問にならない', async () => {
  for (const redelivery of [true, false]) {
    const sim = createLineSim({ seed: `intake-redelivery-${redelivery}`, clock: () => Date.parse(START) });
    const channelId = sim.createChannel({ useWebhook: true }).channelId;
    if (redelivery) sim.setWebhookRedelivery(channelId, true);
    const owner = sim.createUser({ displayName: '持ち主' }).userId;
    await sim.befriend(channelId, owner);
    const home = await makeHome(owner);
    let host = makeHost(home, { stopAt: 1 });
    const relay = await startRelay(() => host);
    try {
      sim.setWebhookEndpoint(channelId, relay.url);
      const said = await sim.say({ channelId, userId: owner, text: '明日の予定は?' });
      assert.equal(said.delivery.status, 503, `${redelivery}: 本体が書けない間は 503`);
      assert.deepEqual(await host.questions(), []);
      host = makeHost(home);
      const before = await sim.advanceAndRedeliver(REDELIVERY_INTERVAL_MS - 1);
      assert.equal(before.redelivered, 0, `${redelivery}: 間隔の前は送り直さない`);
      const after = await sim.advanceAndRedeliver(1);
      assert.equal(after.redelivered, redelivery ? 1 : 0, `${redelivery}: 送り直しの数`);
      const qs = await host.questions();
      if (redelivery) {
        assert.equal(qs.length, 1, '直った後の再送で質問が 1 つ');
        assert.equal(qs[0].webhookEventId, said.eventId);
        assert.equal(qs[0].text, '明日の予定は?');
      } else {
        assert.deepEqual(qs, [], '切なら送り直さず、質問にならない');
      }
      const later = await sim.advanceAndRedeliver(REDELIVERY_INTERVAL_MS * 10);
      assert.equal(later.redelivered, 0, `${redelivery}: 2xx の後と切の時は、もう送らない`);
      assert.equal((await host.questions()).length, redelivery ? 1 : 0);
      const sent = sim.events.get(said.eventId).deliveries.map((d) => [d.status, d.isRedelivery]);
      assert.deepEqual(sent, redelivery ? [[503, false], [200, true]] : [[503, false]]);
      if (redelivery) {
        await answerAll(host);
        assert.deepEqual(host.delivered, [qs[0].id], '答えは 1 回');
      }
    } finally {
      await relay.stop();
    }
  }
});

// 受け取り役の code その物(worker/src/index.js)を、受け取り役の単体の試験と同じ起こし方(worker/test/support.mjs)で動かし、
// 模擬の LINE → 受け取り役の /webhook → 橋 → 本体の受け口、を 1 本で通す。橋の先は、常駐の onDeliver と同じ結線
// (deliver の封筒の本文と署名を受け口へ渡し、ack なら ack・それ以外は nack を返す)。
// 受け取り役の起こし方は実行環境の作り物(Response など)を入れるので、この file の最後の試験として流す。
test('Webhook の再送(受け取り役の code を通す): 橋にも Queue にも預けられず 503 を返した出来事は、同じ webhookEventId の再送で 200 になり、質問は 1 つ', async () => {
  const { createWorld, flush } = await import('../../worker/test/support.mjs');
  let world = null;
  const sim = createLineSim({
    seed: 'intake-worker-redelivery',
    clock: () => Date.parse(START),
    fetchImpl: async (url, init) => (await world.request(new URL(url).pathname, init)).res,
  });
  const channelId = sim.createChannel({ useWebhook: true }).channelId;
  sim.setWebhookRedelivery(channelId, true);
  world = createWorld({ lineSecret: sim.channelSecret(channelId), bridgeSecret: SECRET });
  const owner = sim.createUser({ displayName: '持ち主' }).userId;
  await sim.befriend(channelId, owner);
  const home = await makeHome(owner);
  const host = makeHost(home);
  sim.setWebhookEndpoint(channelId, 'https://receiver.example.com/webhook');

  // 1 回目: 本体はつながっておらず(橋へ届かない)、Queue への送りも失敗する。
  world.queue.failNextSend(1);
  const said = await sim.say({ channelId, userId: owner, text: '明日の予定は?' });
  assert.equal(said.delivery.status, 503, '橋にも Queue にも預けられなければ受け取り役は 503');
  assert.equal(world.queue.sent.length, 0);
  assert.deepEqual(await host.questions(), []);

  // 本体がつながる。
  const ws = await world.connect();
  ws.addEventListener('message', ({ data }) => {
    if (data === 'pong') return;
    const msg = JSON.parse(data);
    if (msg.type !== 'deliver') return;
    host.receive({ body: msg.body, signature: msg.signature }).then(
      (out) => ws.send(JSON.stringify({ type: out?.ack === true ? 'ack' : 'nack', id: msg.id })),
      () => ws.send(JSON.stringify({ type: 'nack', id: msg.id })),
    );
  });
  try {
    assert.equal((await sim.advanceAndRedeliver(REDELIVERY_INTERVAL_MS - 1)).redelivered, 0, '間隔の前は送り直さない');
    assert.equal((await sim.advanceAndRedeliver(1)).redelivered, 1, '同じ出来事を 1 回 送り直す');
    const sent = sim.events.get(said.eventId).deliveries.map((d) => [d.status, d.isRedelivery]);
    assert.deepEqual(sent, [[503, false], [200, true]], '再送は受け取り役が 200 を返す');
    const qs = await host.questions();
    assert.equal(qs.length, 1, '再送で質問が 1 つ');
    assert.equal(qs[0].webhookEventId, said.eventId, '同じ webhookEventId');
    assert.equal(qs[0].text, '明日の予定は?');
    assert.equal(world.queue.sent.length, 0, '橋で ack されたので Queue へは送らない');
    assert.equal((await sim.advanceAndRedeliver(REDELIVERY_INTERVAL_MS * 10)).redelivered, 0, '200 の後は送り直さない');
    assert.equal((await host.questions()).length, 1);
  } finally {
    ws.close(1000, 'done');
    await flush(world.state);
  }
});
