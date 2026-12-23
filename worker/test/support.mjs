// 試験の道具: Workers の実行環境の作り物。Request・Response・crypto.subtle は Node.js の物を使い、
// Workers にだけ在る物(WebSocketPair・自動応答の組・101 の Response・Durable Object の state と名前空間・Queue)を小さく作る。
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setImmediate as tick } from 'node:timers/promises';

const NodeResponse = globalThis.Response;
const ORIGIN = 'https://example.com/';
const OPEN = 1;
const CLOSED = 3;

// Workers の Response は 101 と webSocket を受ける。
class WorkersResponse extends NodeResponse {
  #upgrade = false;
  #socket = null;

  constructor(body, init = {}) {
    if (init && init.status === 101) {
      super(null, { headers: init.headers, status: 200 });
      this.#upgrade = true;
      this.#socket = init.webSocket ?? null;
    } else {
      super(body, init);
    }
  }

  // Node.js の Response の作りの途中(この class の欄ができる前)にも読まれるので、欄の有無を先に見る。
  get status() {
    return #upgrade in this && this.#upgrade ? 101 : super.status;
  }

  get webSocket() {
    return #socket in this ? this.#socket : null;
  }
}

class FakeRequestResponsePair {
  constructor(request, response) {
    this.request = request;
    this.response = response;
  }
}

// 本体の側の端。試験はこの端で送り、受けた物を messages に貯める。
class ClientEnd {
  constructor() {
    this.readyState = OPEN;
    this.server = null;
    this.messages = [];
    this.closed = null;
    this.listeners = { message: new Set(), close: new Set() };
  }

  addEventListener(type, fn) {
    this.listeners[type]?.add(fn);
  }

  removeEventListener(type, fn) {
    this.listeners[type]?.delete(fn);
  }

  send(data) {
    if (this.readyState !== OPEN) throw new Error('socket is not open');
    this.server.fromClient(data);
  }

  close(code = 1000, reason = '') {
    if (this.readyState !== OPEN) return;
    this.readyState = CLOSED;
    this.closed = { code, reason };
    this.server.clientClosed(code, reason);
  }

  receive(data) {
    if (this.readyState !== OPEN) return;
    this.messages.push(data);
    for (const fn of this.listeners.message) fn({ data });
  }

  serverClosed(code, reason) {
    if (this.readyState !== OPEN) return;
    this.readyState = CLOSED;
    this.closed = { code, reason };
    for (const fn of this.listeners.close) fn({ code, reason });
  }

  json() {
    return this.messages.filter((m) => m !== 'pong').map((m) => JSON.parse(m));
  }
}

// 橋の側の端(Durable Object が acceptWebSocket で持つ)。
class ServerEnd {
  constructor(client) {
    this.readyState = OPEN;
    this.client = client;
    this.state = null;
    this.attachment = null;
    this.closedWith = null;
  }

  send(data) {
    if (this.readyState !== OPEN) throw new Error('socket is not open');
    this.client.receive(data);
  }

  close(code = 1000, reason = '') {
    if (this.readyState !== OPEN) return;
    this.readyState = CLOSED;
    this.closedWith = { code, reason };
    this.client.serverClosed(code, reason);
  }

  serializeAttachment(value) {
    this.attachment = structuredClone(value);
  }

  deserializeAttachment() {
    return this.attachment === null ? null : structuredClone(this.attachment);
  }

  fromClient(data) {
    if (this.readyState !== OPEN || !this.state) return;
    this.state.messageFrom(this, data);
  }

  clientClosed(code, reason) {
    if (this.readyState !== OPEN) return;
    this.readyState = CLOSED;
    this.state?.closedFrom(this, code, reason);
  }
}

class FakeWebSocketPair {
  constructor() {
    const client = new ClientEnd();
    const server = new ServerEnd(client);
    client.server = server;
    this[0] = client;
    this[1] = server;
  }
}

// Durable Object の state(WebSocket の休止の API の部分)。
export class FakeState {
  constructor() {
    this.sockets = [];
    this.autoResponse = null;
    this.object = null;
    this.work = new Set();
    this.autoResponses = 0;
    this.messageCalls = 0;
  }

  acceptWebSocket(ws) {
    ws.state = this;
    this.sockets.push(ws);
  }

  getWebSockets() {
    return this.sockets.filter((s) => s.readyState === OPEN);
  }

  setWebSocketAutoResponse(pair) {
    this.autoResponse = pair ?? null;
  }

  track(promise) {
    const p = Promise.resolve(promise);
    this.work.add(p);
    p.finally(() => this.work.delete(p)).catch(() => {});
    return p;
  }

  messageFrom(ws, data) {
    if (this.autoResponse && typeof data === 'string' && data === this.autoResponse.request) {
      this.autoResponses += 1;
      ws.send(this.autoResponse.response);
      return;
    }
    this.messageCalls += 1;
    this.track(this.object.webSocketMessage(ws, data));
  }

  closedFrom(ws, code, reason) {
    this.track(this.object.webSocketClose(ws, code, reason, true));
  }
}

// Durable Object の名前空間。同じ名前には同じ物を返す。evict は休止から起き直した形を作る。
export class FakeNamespace {
  constructor(Klass, env) {
    this.Klass = Klass;
    this.env = env;
    this.instances = new Map();
    this.fetches = 0;
    this.responses = [];
  }

  idFromName(name) {
    return { name: String(name), toString: () => String(name) };
  }

  instance(name = 'main') {
    let entry = this.instances.get(name);
    if (!entry) {
      const state = new FakeState();
      state.object = new this.Klass(state, this.env);
      entry = { state };
      this.instances.set(name, entry);
    }
    return entry;
  }

  evict(name = 'main') {
    const entry = this.instance(name);
    entry.state.object = new this.Klass(entry.state, this.env);
    return entry.state.object;
  }

  get(id) {
    const entry = this.instance(id.name);
    return {
      fetch: async (input, init) => {
        this.fetches += 1;
        const request = input instanceof Request && init === undefined ? input : new Request(input, init);
        const response = await entry.state.object.fetch(request);
        this.responses.push(response);
        return response;
      },
    };
  }
}

export function createQueue() {
  const sent = [];
  let failNext = 0;
  return {
    sent,
    failNextSend(times = 1) {
      failNext = times;
    },
    async send(body) {
      if (failNext > 0) {
        failNext -= 1;
        throw new Error('queue send failed');
      }
      sent.push(structuredClone(body));
    },
  };
}

export function queueMessage(body, attempts = 1) {
  return {
    id: `m-${attempts}`,
    timestamp: new Date(0),
    body: structuredClone(body),
    attempts,
    acked: false,
    retried: null,
    ack() {
      this.acked = true;
    },
    retry(options = {}) {
      this.retried = { ...options };
    },
  };
}

export function createExecutionContext() {
  const tasks = [];
  return {
    tasks,
    waitUntil(promise) {
      tasks.push(Promise.resolve(promise));
    },
    async drain() {
      await Promise.all(tasks);
    },
  };
}

// 作り物の鍵は文字を分けて組み立てる。
export const LINE_SECRET = ['line', 'channel', 'secret', 'Q'.repeat(10)].join('-');
export const BRIDGE_SECRET = ['bridge', 'shared', 'secret', 'Z'.repeat(10)].join('-');

export function sign(secret, text) {
  return createHmac('sha256', Buffer.from(secret, 'utf8')).update(text, 'utf8').digest('base64');
}

export function authMessage(secret, ts) {
  return JSON.stringify({ type: 'auth', v: 1, ts, sig: sign(secret, `bridge-auth:v1:${ts}`) });
}

export async function flush(state, rounds = 20) {
  for (let i = 0; i < rounds; i += 1) {
    if (state && state.work.size > 0) await Promise.all([...state.work]);
    await tick();
  }
}

export function installRuntime() {
  globalThis.Response = WorkersResponse;
  globalThis.WebSocketPair = FakeWebSocketPair;
  globalThis.WebSocketRequestResponsePair = FakeRequestResponsePair;
}

export function captureConsole() {
  const lines = [];
  const saved = {};
  for (const name of ['log', 'error', 'warn', 'info', 'debug']) saved[name] = console[name];
  for (const name of Object.keys(saved)) {
    console[name] = (...parts) => lines.push(parts.map((p) => (typeof p === 'string' ? p : JSON.stringify(p))).join(' '));
  }
  return {
    lines,
    text: () => lines.join('\n'),
    restore() {
      Object.assign(console, saved);
    },
  };
}

export function readText(relative) {
  return readFileSync(new URL(relative, import.meta.url), 'utf8');
}

// 行の頭が // の注釈の行を外して JSON として読む(wrangler.jsonc)。
export function readJsonc(relative) {
  const text = readText(relative)
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n');
  return JSON.parse(text);
}

installRuntime();

const { default: worker, BridgeObject } = await import('../src/index.js');
export { worker, BridgeObject };

function webhookInit(body, { signature, secret, headers = {} } = {}, worldSecret = LINE_SECRET) {
  if (secret === undefined) secret = worldSecret;
  const sig = signature === undefined ? sign(secret, body) : signature;
  const h = { 'content-type': 'application/json', ...headers };
  if (sig !== null) h['x-line-signature'] = sig;
  return { method: 'POST', headers: h, body };
}

// 受け取り役の 1 揃い: env・名前空間・Queue・実行の文脈。
// 鍵を undefined で渡すと「入っていない」形になる(既定の鍵へ戻さない)。
export function createWorld(options = {}) {
  const lineSecret = 'lineSecret' in options ? options.lineSecret : LINE_SECRET;
  const bridgeSecret = 'bridgeSecret' in options ? options.bridgeSecret : BRIDGE_SECRET;
  const queue = createQueue();
  const env = { LINE_CHANNEL_SECRET: lineSecret, BRIDGE_SHARED_SECRET: bridgeSecret, EVENT_QUEUE: queue };
  const ns = new FakeNamespace(BridgeObject, env);
  env.BRIDGE = ns;
  const world = {
    env,
    ns,
    queue,
    get state() {
      return ns.instance('main').state;
    },
    async request(path, init = {}) {
      const ctx = createExecutionContext();
      const res = await worker.fetch(new Request(new URL(path, ORIGIN), init), env, ctx);
      return { res, ctx };
    },
    async webhook(body, options = {}) {
      return world.request('/webhook', webhookInit(body, options, lineSecret));
    },
    // 返りを待たずに Webhook を送る。返り(response)は、本体の ack か Queue への送りが済むまで解けない。
    webhookPending(body, options = {}) {
      const ctx = createExecutionContext();
      let settled = false;
      const response = worker.fetch(new Request(new URL('/webhook', ORIGIN), webhookInit(body, options, lineSecret)), env, ctx);
      response.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      return { response, ctx, settled: () => settled };
    },
    // 本体の側の接続を 1 本 張る。auth が真なら認証まで済ませる。
    async connect({ auth = true, ts = Date.now(), secret = bridgeSecret } = {}) {
      const { res } = await world.request('/bridge', { headers: { upgrade: 'websocket' } });
      if (res.status !== 101) throw new Error(`upgrade failed: ${res.status}`);
      const host = res.webSocket;
      if (auth) {
        host.send(authMessage(secret, ts));
        await flush(world.state);
      }
      return host;
    },
    async runQueue(messages) {
      await worker.queue({ queue: 'ai-assistant-for-chat-events', messages }, env, createExecutionContext());
    },
  };
  return world;
}

// 本体の側に最初の deliver が届くまで待つ(橋の署名は別の thread で作られるので、回数でなく届いた事で待つ)。
export function firstDeliver(host) {
  const seen = host.json().find((m) => m.type === 'deliver');
  if (seen) return Promise.resolve(seen);
  return new Promise((resolve) => {
    const on = ({ data }) => {
      if (data === 'pong') return;
      const msg = JSON.parse(data);
      if (msg.type !== 'deliver') return;
      host.removeEventListener('message', on);
      resolve(msg);
    };
    host.addEventListener('message', on);
  });
}

// 本体の側が deliver に自動で答える(ack・nack・無言)。
export function autoAnswer(host, world, mode = 'ack') {
  host.addEventListener('message', ({ data }) => {
    if (data === 'pong') return;
    const msg = JSON.parse(data);
    if (msg.type !== 'deliver' || mode === 'silent') return;
    queueMicrotask(() => {
      if (host.readyState === OPEN) host.send(JSON.stringify({ type: mode, id: msg.id }));
    });
  });
}

export function webhookBody(events = [{ type: 'message', webhookEventId: 'ev-1', timestamp: 1893456000000 }]) {
  return JSON.stringify({ destination: 'U' + 'a'.repeat(32), events });
}
