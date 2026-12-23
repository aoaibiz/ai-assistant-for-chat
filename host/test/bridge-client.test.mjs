import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setImmediate as tick } from 'node:timers/promises';
import {
  createBridgeClient,
  HANDSHAKE_TIMEOUT_MS,
  PING_INTERVAL_MS,
  PONG_TIMEOUT_MS,
  RECONNECT_MAX_MS,
  RECONNECT_MIN_MS,
  STATES,
} from '../lib/parts/bridge-client.mjs';
import * as hmac from '../lib/core/hmac.mjs';
import * as reasons from '../lib/core/reasons.mjs';
import { createSchema } from '../lib/core/schema.mjs';

// 作り物の鍵は文字を分けて組み立てる。
const FAKE_SECRET = ['fake', 'bridge', 'shared', 'K'.repeat(12)].join('-');
const URL_WSS = ['wss:', '', 'example.com', 'bridge'].join('/');
const START_MS = Date.parse('2030-01-05T09:00:00.000Z');
const TRICKY = `記号 "引用" 'single' \\ / { } {{x}} {名前} <tag> & % $ 改行\n2 行目\r\nタブ\t 絵文字 🍎👨‍👩‍👧 ${'長'.repeat(30000)}`;
const cliSpec = readFileSync(new URL('../../spec/cli.md', import.meta.url), 'utf8');
const protocolSpec = readFileSync(new URL('../../spec/bridge-protocol.md', import.meta.url), 'utf8');

async function settle(rounds = 10) {
  for (let i = 0; i < rounds; i += 1) await tick();
}

function abortError() {
  return Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
}

// 進め方を試験が決める時計。sleep は仮の時刻で解ける。
function fakeClock(start = START_MS) {
  let now = start;
  const sleepers = [];
  const clock = {
    nowMs: () => now,
    now: () => new Date(now),
    iso: () => new Date(now).toISOString(),
    sleep(ms, { signal } = {}) {
      return new Promise((resolve, reject) => {
        if (signal?.aborted) {
          reject(abortError());
          return;
        }
        const entry = { at: now + ms, ms, resolve };
        sleepers.push(entry);
        signal?.addEventListener('abort', () => {
          const i = sleepers.indexOf(entry);
          if (i >= 0) sleepers.splice(i, 1);
          reject(abortError());
        }, { once: true });
      });
    },
    async advance(ms) {
      const target = now + ms;
      for (;;) {
        sleepers.sort((a, b) => a.at - b.at);
        const next = sleepers[0];
        if (!next || next.at > target) break;
        sleepers.shift();
        now = next.at;
        next.resolve();
        await settle();
      }
      now = target;
      await settle();
    },
    waits: () => sleepers.map((s) => s.ms),
  };
  return clock;
}

function socketWorld() {
  const sockets = [];
  class FakeWebSocket extends EventTarget {
    constructor(url) {
      super();
      this.url = url;
      this.readyState = 0;
      this.sent = [];
      this.closedWith = null;
      sockets.push(this);
    }

    send(data) {
      if (this.readyState !== 1) throw new Error('not open');
      this.sent.push(data);
    }

    close(code = 1000, reason = '') {
      if (this.readyState >= 2) return;
      this.readyState = 3;
      this.closedWith = { code, reason };
      queueMicrotask(() => this.fire('close', { code, reason }));
    }

    fire(type, fields = {}) {
      const event = new Event(type);
      for (const [k, v] of Object.entries(fields)) Object.defineProperty(event, k, { value: v });
      this.dispatchEvent(event);
    }

    // 橋の側の動き(試験が呼ぶ)
    serverOpen() {
      this.readyState = 1;
      this.fire('open');
    }

    serverSend(data) {
      this.fire('message', { data });
    }

    serverClose(code, reason = '') {
      this.readyState = 3;
      this.fire('close', { code, reason });
    }

    serverFail() {
      this.readyState = 3;
      this.fire('error');
      this.fire('close', { code: 1006, reason: '' });
    }

    json() {
      return this.sent.filter((s) => s !== 'ping').map((s) => JSON.parse(s));
    }
  }
  return { FakeWebSocket, sockets, last: () => sockets.at(-1) };
}

function setup(overrides = {}) {
  const clock = overrides.clock ?? fakeClock();
  const world = socketWorld();
  const events = [];
  const states = [];
  const delivered = [];
  const ctx = {
    home: null,
    config: { bridge: { url: overrides.url === undefined ? URL_WSS : overrides.url } },
    clock,
    log: { event: async (row) => events.push(row), diag: () => {} },
    reasons,
    hmac,
    secrets: { bridge: overrides.secret === undefined ? FAKE_SECRET : overrides.secret },
    ports: { WebSocketImpl: overrides.WebSocketImpl === undefined ? world.FakeWebSocket : overrides.WebSocketImpl },
    onDeliver: overrides.onDeliver ?? (async (envelope) => {
      delivered.push(envelope);
      return true;
    }),
    onState: (state, snap) => states.push({ state, snap }),
  };
  const client = createBridgeClient(ctx);
  return { client, clock, world, events, states, delivered, ctx };
}

async function connect(env) {
  env.client.start();
  await settle();
  const ws = env.world.last();
  ws.serverOpen();
  await settle();
  ws.serverSend(JSON.stringify({ type: 'auth-ok' }));
  await settle();
  return ws;
}

function deliver(ws, fields = {}) {
  const env = { type: 'deliver', id: 'd-1', body: '{"events":[]}', signature: 'c2ln', receivedAt: START_MS, ...fields };
  ws.serverSend(JSON.stringify(env));
  return env;
}

function bridgeSection() {
  const start = cliSpec.indexOf('**bridge-client**');
  const end = cliSpec.indexOf('**intake**', start);
  return cliSpec.slice(start, end);
}

test('口の形: spec/cli.md 付録「部品の口」の bridge-client と同じ名前と返りの鍵', async () => {
  const section = bridgeSection();
  assert.ok(section.includes('createBridgeClient(ctx)'));
  const names = [...section.matchAll(/^\| `([a-zA-Z]+)\(\)`/gm)].map((m) => m[1]).sort();
  assert.deepEqual(names, ['start', 'state', 'stop']);
  const { client } = setup();
  assert.deepEqual(Object.keys(client).sort(), names);
  const stateRow = section.split('\n').find((line) => line.startsWith('| `state()`'));
  const keys = /`\{ ([A-Za-z, ]+) \}`/.exec(stateRow)[1].split(', ');
  assert.deepEqual(Object.keys(client.state()), keys);
  const listed = [...section.matchAll(/`(connecting|authenticating|connected|waiting|stopped)`/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(listed)], [...STATES]);
  for (const s of STATES) assert.ok(protocolSpec.includes(`\`${s}\``), s);
  assert.equal(client.state().state, 'stopped');
  assert.equal(client.state().reconnects, 0);
  assert.equal(await client.stop(), undefined);
});

test('start: bridge.url が無い・wss/ws でない時は config_invalid で投げ、張らない', () => {
  for (const url of [null, '', 'https://example.com/bridge', 'not a url', 42]) {
    const env = setup({ url });
    assert.throws(() => env.client.start(), (err) => err.reason === 'config_invalid' && err.detail === 'bridge.url', String(url));
    assert.equal(env.world.sockets.length, 0);
  }
});

test('start: 橋の共有の鍵が無い時は secret_missing・差し込み口が無い時は internal_error で投げる', () => {
  for (const secret of [null, '', '   ']) {
    const env = setup({ secret });
    assert.throws(() => env.client.start(), (err) => err.reason === 'secret_missing');
    assert.equal(env.world.sockets.length, 0);
  }
  const env = setup({ WebSocketImpl: null });
  assert.throws(() => env.client.start(), (err) => err.reason === 'internal_error');
});

test('張って認証する: auth の封筒は bridge-auth:v1:<時刻> の HMAC・状態は connecting → authenticating → connected', async () => {
  const env = setup();
  env.client.start();
  await settle();
  assert.equal(env.world.sockets.length, 1);
  const ws = env.world.last();
  assert.equal(ws.url, URL_WSS);
  assert.equal(env.client.state().state, 'connecting');
  ws.serverOpen();
  await settle();
  assert.equal(env.client.state().state, 'authenticating');
  const auth = JSON.parse(ws.sent[0]);
  assert.deepEqual(Object.keys(auth).sort(), ['sig', 'ts', 'type', 'v']);
  assert.equal(auth.ts, START_MS);
  assert.deepEqual(hmac.verifyBridgeAuth(FAKE_SECRET, auth, START_MS), { ok: true });
  assert.equal(auth.sig, hmac.hmacSha256Base64(FAKE_SECRET, `bridge-auth:v1:${START_MS}`));
  ws.serverSend(JSON.stringify({ type: 'auth-ok' }));
  await settle();
  const s = env.client.state();
  assert.equal(s.state, 'connected');
  assert.equal(s.lastAuthOkAt, '2030-01-05T09:00:00.000Z');
  assert.equal(s.lastError, null);
  assert.deepEqual(env.states.map((x) => x.state), ['connecting', 'authenticating', 'connected']);
  assert.deepEqual(Object.keys(env.states[2].snap), ['state', 'since', 'lastAuthOkAt', 'lastError', 'reconnects']);
  await env.client.stop();
});

test('鍵の行の前後の空白は除いて HMAC の鍵にする', async () => {
  const env = setup({ secret: `${FAKE_SECRET}\n` });
  env.client.start();
  await settle();
  env.world.last().serverOpen();
  await settle();
  const auth = JSON.parse(env.world.last().sent[0]);
  assert.deepEqual(hmac.verifyBridgeAuth(FAKE_SECRET, auth, START_MS), { ok: true });
  await env.client.stop();
});

test('配り: onDeliver が true なら ack・false と例外と true 以外は nack', async () => {
  const answers = [true, false, 'yes', 1, new Error('boom')];
  let i = 0;
  const seen = [];
  const env = setup({
    onDeliver: async (envelope) => {
      seen.push(envelope);
      const a = answers[i++];
      if (a instanceof Error) throw a;
      return a;
    },
  });
  const ws = await connect(env);
  for (let n = 0; n < answers.length; n += 1) {
    deliver(ws, { id: `d-${n}` });
    await settle();
  }
  assert.deepEqual(ws.json().slice(1), [
    { type: 'ack', id: 'd-0' },
    { type: 'nack', id: 'd-1' },
    { type: 'nack', id: 'd-2' },
    { type: 'nack', id: 'd-3' },
    { type: 'nack', id: 'd-4' },
  ]);
  assert.deepEqual(Object.keys(seen[0]).sort(), ['body', 'id', 'receivedAt', 'signature', 'type']);
  await env.client.stop();
});

test('配り: 記号・改行・波かっこ・長い文の body を 1 字も変えずに渡す', async () => {
  const env = setup();
  const ws = await connect(env);
  const body = JSON.stringify({ destination: 'x', events: [{ type: 'message', message: { type: 'text', text: TRICKY } }] });
  const sent = deliver(ws, { id: 'tricky', body, signature: 'QUJD+/==' });
  await settle();
  assert.equal(env.delivered.length, 1);
  assert.equal(env.delivered[0].body, body);
  assert.equal(env.delivered[0].signature, sent.signature);
  assert.equal(env.delivered[0].receivedAt, START_MS);
  assert.deepEqual(ws.json().at(-1), { type: 'ack', id: 'tricky' });
  await env.client.stop();
});

test('配り: 形の違う封筒は onDeliver を呼ばずに nack・番号の無い物と長すぎる番号には答えない', async () => {
  const env = setup();
  const ws = await connect(env);
  deliver(ws, { id: 'no-body', body: undefined });
  deliver(ws, { id: 'bad-sig', signature: 7 });
  deliver(ws, { id: 'bad-at', receivedAt: -1 });
  deliver(ws, { id: 'float-at', receivedAt: 1.5 });
  deliver(ws, { id: undefined });
  deliver(ws, { id: '' });
  deliver(ws, { id: 'x'.repeat(101) });
  await settle();
  assert.equal(env.delivered.length, 0);
  assert.deepEqual(ws.json().slice(1), [
    { type: 'nack', id: 'no-body' },
    { type: 'nack', id: 'bad-sig' },
    { type: 'nack', id: 'bad-at' },
    { type: 'nack', id: 'float-at' },
  ]);
  await env.client.stop();
});

test('認証の前の deliver・知らない type・JSON でない文は読み飛ばす(閉じない)', async () => {
  const env = setup();
  env.client.start();
  await settle();
  const ws = env.world.last();
  ws.serverOpen();
  await settle();
  deliver(ws, { id: 'early' });
  await settle();
  assert.equal(env.delivered.length, 0);
  assert.equal(ws.sent.length, 1, 'auth だけ');
  ws.serverSend(JSON.stringify({ type: 'auth-ok' }));
  ws.serverSend(JSON.stringify({ type: 'future-type', x: 1 }));
  ws.serverSend('not json');
  ws.serverSend(new Uint8Array([1]).buffer);
  await settle();
  assert.equal(env.client.state().state, 'connected');
  assert.equal(ws.closedWith, null);
  await env.client.stop();
});

test('同時の配り: 先に答えが出た順に、正しい番号で ack を返す', async () => {
  const gates = new Map();
  const env = setup({
    onDeliver: (envelope) => new Promise((resolve) => gates.set(envelope.id, resolve)),
  });
  const ws = await connect(env);
  deliver(ws, { id: 'first' });
  deliver(ws, { id: 'second' });
  await settle();
  gates.get('second')(true);
  await settle();
  gates.get('first')(false);
  await settle();
  assert.deepEqual(ws.json().slice(1), [{ type: 'ack', id: 'second' }, { type: 'nack', id: 'first' }]);
  await env.client.stop();
});

test('張り直し: 1 秒から倍々・上は 30 秒・0〜25% のばらつき・auth-ok で 1 秒に戻す', async () => {
  const env = setup();
  env.client.start();
  await settle();
  const expected = [1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000];
  for (const [n, base] of expected.entries()) {
    env.world.last().serverFail();
    await settle();
    const s = env.client.state();
    assert.equal(s.state, 'waiting');
    assert.equal(s.lastError, 'bridge_unreachable');
    assert.equal(s.reconnects, n + 1);
    const waits = env.clock.waits();
    const wait = Math.max(...waits.filter((w) => w !== HANDSHAKE_TIMEOUT_MS));
    assert.ok(wait >= base && wait <= base * 1.25, `${n}: ${wait} は ${base} から ${base * 1.25}`);
    await env.clock.advance(wait);
    assert.equal(env.world.sockets.length, n + 2);
  }
  const ws = env.world.last();
  ws.serverOpen();
  await settle();
  ws.serverSend(JSON.stringify({ type: 'auth-ok' }));
  await settle();
  assert.equal(env.client.state().lastError, null);
  ws.serverClose(1006, '');
  await settle();
  const wait = env.clock.waits().find((w) => w >= RECONNECT_MIN_MS && w <= RECONNECT_MIN_MS * 1.25);
  assert.ok(wait, `auth-ok の後は ${RECONNECT_MIN_MS} から: ${env.clock.waits()}`);
  await env.client.stop();
});

test('認証の失敗: 理由の語で記録し、上の間隔(30 秒)から張り直す・同じ語は 1 回だけ記録', async () => {
  const schema = createSchema();
  const env = setup();
  env.client.start();
  await settle();
  for (let round = 0; round < 3; round += 1) {
    const ws = env.world.last();
    ws.serverOpen();
    await settle();
    ws.serverClose(1008, 'bridge_auth_failed');
    await settle();
    assert.equal(env.client.state().lastError, 'bridge_auth_failed');
    const wait = Math.max(...env.clock.waits());
    assert.ok(wait >= RECONNECT_MAX_MS && wait <= RECONNECT_MAX_MS * 1.25, String(wait));
    await env.clock.advance(wait);
  }
  assert.equal(env.world.sockets.length, 4, '90 秒の間に張ったのは 4 回まで');
  assert.equal(env.events.length, 1);
  const row = env.events[0];
  assert.equal(row.type, 'bridge');
  assert.equal(row.error, 'bridge_auth_failed');
  assert.ok(schema.validate('event-record', row).ok, JSON.stringify(row));
  await env.client.stop();
});

test('時刻のずれで断られたら clock_skew を記録する', async () => {
  const env = setup();
  env.client.start();
  await settle();
  const ws = env.world.last();
  ws.serverOpen();
  await settle();
  ws.serverClose(1008, 'clock_skew');
  await settle();
  assert.equal(env.client.state().lastError, 'clock_skew');
  assert.equal(env.events.at(-1).error, 'clock_skew');
  assert.ok(Math.max(...env.clock.waits()) >= RECONNECT_MAX_MS);
  await env.client.stop();
});

test('張ってから auth-ok までの上限: 開かない時は bridge_unreachable・開いて返らない時は bridge_auth_failed', async () => {
  const env = setup();
  env.client.start();
  await settle();
  await env.clock.advance(HANDSHAKE_TIMEOUT_MS);
  assert.equal(env.client.state().lastError, 'bridge_unreachable');
  assert.equal(env.world.sockets[0].closedWith?.code, 1000);
  await env.clock.advance(Math.max(...env.clock.waits()));
  const ws = env.world.last();
  ws.serverOpen();
  await settle();
  await env.clock.advance(HANDSHAKE_TIMEOUT_MS);
  assert.equal(env.client.state().lastError, 'bridge_auth_failed');
  assert.equal(ws.closedWith?.code, 1000);
  await env.client.stop();
});

test('生存の確認: 30 秒ごとに ping・10 秒 pong が無ければ閉じて張り直す', async () => {
  const env = setup();
  const ws = await connect(env);
  await env.clock.advance(PING_INTERVAL_MS - 1);
  assert.equal(ws.sent.filter((s) => s === 'ping').length, 0);
  await env.clock.advance(1);
  assert.equal(ws.sent.filter((s) => s === 'ping').length, 1);
  ws.serverSend('pong');
  await env.clock.advance(PONG_TIMEOUT_MS);
  assert.equal(env.client.state().state, 'connected');
  await env.clock.advance(PING_INTERVAL_MS - PONG_TIMEOUT_MS);
  assert.equal(ws.sent.filter((s) => s === 'ping').length, 2);
  await env.clock.advance(PONG_TIMEOUT_MS);
  assert.equal(ws.closedWith?.code, 1000);
  const s = env.client.state();
  assert.equal(s.state, 'waiting');
  assert.equal(s.lastError, 'bridge_unreachable');
  const wait = Math.max(...env.clock.waits());
  assert.ok(wait >= RECONNECT_MIN_MS && wait <= RECONNECT_MIN_MS * 1.25, String(wait));
  await env.client.stop();
});

test('差し込み口の生成が投げても、bridge_unreachable で張り直しへ回る', async () => {
  let calls = 0;
  const world = socketWorld();
  class Flaky extends world.FakeWebSocket {
    constructor(url) {
      calls += 1;
      if (calls === 1) throw new TypeError('bad');
      super(url);
    }
  }
  const env = setup({ WebSocketImpl: Flaky });
  env.client.start();
  await settle();
  assert.equal(env.client.state().lastError, 'bridge_unreachable');
  await env.clock.advance(Math.max(...env.clock.waits()));
  assert.equal(calls, 2);
  await env.client.stop();
});

test('stop: 接続を 1000 で閉じ、stopped になり、もう張らない・2 回目の start で 2 本は張らない', async () => {
  const env = setup();
  const ws = await connect(env);
  env.client.start();
  await settle();
  assert.equal(env.world.sockets.length, 1);
  await env.client.stop();
  assert.equal(ws.closedWith?.code, 1000);
  assert.equal(env.client.state().state, 'stopped');
  await env.clock.advance(120000);
  assert.equal(env.world.sockets.length, 1);

  const env2 = setup();
  env2.client.start();
  await settle();
  env2.world.last().serverFail();
  await settle();
  assert.equal(env2.client.state().state, 'waiting');
  await env2.client.stop();
  assert.equal(env2.client.state().state, 'stopped');
  await env2.clock.advance(120000);
  assert.equal(env2.world.sockets.length, 1);
});

test('止めた後にもう一度 start できる', async () => {
  const env = setup();
  await connect(env);
  await env.client.stop();
  env.client.start();
  await settle();
  assert.equal(env.world.sockets.length, 2);
  assert.equal(env.client.state().state, 'connecting');
  await env.client.stop();
});

test('onState の受け手が投げても橋は止まらない', async () => {
  const env = setup();
  env.ctx.onState = () => {
    throw new Error('x');
  };
  const client = createBridgeClient(env.ctx);
  client.start();
  await settle();
  env.world.last().serverOpen();
  await settle();
  env.world.last().serverSend(JSON.stringify({ type: 'auth-ok' }));
  await settle();
  assert.equal(client.state().state, 'connected');
  await client.stop();
});

test('値を出さない: 鍵は送った封筒・記録・状態・知らせのどこにも出ない', async () => {
  const env = setup();
  env.client.start();
  await settle();
  let ws = env.world.last();
  ws.serverOpen();
  await settle();
  ws.serverClose(1008, 'bridge_auth_failed');
  await settle();
  await env.clock.advance(Math.max(...env.clock.waits()));
  ws = env.world.last();
  ws.serverOpen();
  await settle();
  ws.serverSend(JSON.stringify({ type: 'auth-ok' }));
  await settle();
  deliver(ws, { id: 'z' });
  await settle();
  await env.client.stop();
  const all = JSON.stringify({
    sent: env.world.sockets.map((s) => s.sent),
    events: env.events,
    states: env.states,
    state: env.client.state(),
    url: env.world.sockets.map((s) => s.url),
  });
  assert.equal(all.includes(FAKE_SECRET), false);
  assert.equal(all.includes(FAKE_SECRET.slice(0, 12)), false);
  for (const row of env.events) assert.ok(reasons.isReason(row.error), row.error);
});
