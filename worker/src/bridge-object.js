// 橋(Durable Object)。本体の側から張られた WebSocket を休止(Hibernation)の API で持ち、
// 認証した最新の 1 本へ Webhook の body を deliver の封筒で渡し、ack を待つ。
// 封筒の形は spec/bridge-protocol.md。
import { signBase64, verifyBridgeAuth } from './signature.js';

export const ACK_TIMEOUT_MS = 10000;
export const CLOSE_POLICY = 1008;
export const CLOSE_REPLACED = 1000;
const OPEN = 1;
const ID_MAX = 100;

function textResponse(status, text) {
  return new Response(text, { status, headers: { 'content-type': 'text/plain; charset=utf-8' } });
}

export function isWebSocketUpgrade(request) {
  return (request.headers.get('upgrade') ?? '').toLowerCase() === 'websocket';
}

function attachmentOf(ws) {
  try {
    const value = ws.deserializeAttachment();
    return value && typeof value === 'object' ? value : {};
  } catch {
    return {};
  }
}

function closeQuietly(ws, code, reason) {
  try {
    ws.close(code, reason);
  } catch {
    // 閉じ終わっている接続は、そのままでよい。
  }
}

function sendableCloseCode(code) {
  return code === 1000 || (code >= 3000 && code <= 4999);
}

export class BridgeObject {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    // 番号 → { resolve, timer, connId }。ack を待つ間だけ持つ(待つ間は休止しない)。
    this.pending = new Map();
    // 文字列 ping に pong を返す自動応答。橋を起こさない。
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === '/bridge') return this.accept(request);
    if (url.pathname === '/deliver' && request.method === 'POST') return this.deliver(request);
    return textResponse(404, 'not found');
  }

  accept(request) {
    if (!isWebSocketUpgrade(request)) return textResponse(426, 'upgrade required');
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ authed: false, connId: crypto.randomUUID() });
    return new Response(null, { status: 101, webSocket: client });
  }

  // 認証済みの接続のうち、一番 新しく認証した物。
  latestAuthed() {
    let best = null;
    let bestAt = -1;
    for (const ws of this.ctx.getWebSockets()) {
      if (ws.readyState !== OPEN) continue;
      const a = attachmentOf(ws);
      if (a.authed !== true) continue;
      const at = Number.isFinite(a.authedAt) ? a.authedAt : 0;
      if (at >= bestAt) {
        best = { ws, connId: a.connId };
        bestAt = at;
      }
    }
    return best;
  }

  async deliver(request) {
    const body = await request.text();
    const target = this.latestAuthed();
    if (!target) return textResponse(503, 'bridge_unreachable');
    const header = Number(request.headers.get('x-received-at'));
    const receivedAt = Number.isSafeInteger(header) && header >= 0 ? header : Date.now();
    const signature = await signBase64(this.env.BRIDGE_SHARED_SECRET, body);
    const id = crypto.randomUUID();
    const acked = new Promise((resolve) => {
      const timer = setTimeout(() => this.settle(id, false), ACK_TIMEOUT_MS);
      this.pending.set(id, { resolve, timer, connId: target.connId });
    });
    try {
      target.ws.send(JSON.stringify({ type: 'deliver', id, body, signature, receivedAt }));
    } catch {
      this.settle(id, false);
    }
    const ok = await acked;
    return ok ? textResponse(200, 'ok') : textResponse(503, 'bridge_unreachable');
  }

  settle(id, ok) {
    const entry = this.pending.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.pending.delete(id);
    entry.resolve(ok);
  }

  failPendingFor(connId) {
    for (const [id, entry] of this.pending) {
      if (entry.connId === connId) this.settle(id, false);
    }
  }

  async webSocketMessage(ws, message) {
    if (typeof message !== 'string') {
      closeQuietly(ws, CLOSE_POLICY, 'bridge_auth_failed');
      return;
    }
    if (message === 'ping') {
      ws.send('pong');
      return;
    }
    let msg;
    try {
      msg = JSON.parse(message);
    } catch {
      msg = null;
    }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg) || typeof msg.type !== 'string') {
      closeQuietly(ws, CLOSE_POLICY, 'bridge_auth_failed');
      return;
    }
    if (msg.type === 'auth') {
      await this.authenticate(ws, msg);
      return;
    }
    const state = attachmentOf(ws);
    if (state.authed !== true) {
      closeQuietly(ws, CLOSE_POLICY, 'bridge_auth_failed');
      return;
    }
    if (msg.type === 'ack' || msg.type === 'nack') {
      if (typeof msg.id !== 'string' || msg.id.length === 0 || msg.id.length > ID_MAX) {
        closeQuietly(ws, CLOSE_POLICY, 'bridge_auth_failed');
        return;
      }
      const entry = this.pending.get(msg.id);
      if (entry && entry.connId === state.connId) this.settle(msg.id, msg.type === 'ack');
    }
    // 認証の後の知らない type は読み飛ばす。
  }

  async authenticate(ws, msg) {
    const result = await verifyBridgeAuth(this.env.BRIDGE_SHARED_SECRET, msg, Date.now());
    if (!result.ok) {
      closeQuietly(ws, CLOSE_POLICY, result.reason);
      return;
    }
    const state = attachmentOf(ws);
    for (const other of this.ctx.getWebSockets()) {
      const o = attachmentOf(other);
      if (o.connId === state.connId || o.authed !== true) continue;
      this.failPendingFor(o.connId);
      closeQuietly(other, CLOSE_REPLACED, 'replaced');
    }
    ws.serializeAttachment({ authed: true, connId: state.connId, authedAt: Date.now() });
    ws.send(JSON.stringify({ type: 'auth-ok' }));
  }

  async webSocketClose(ws, code, reason) {
    this.failPendingFor(attachmentOf(ws).connId);
    if (sendableCloseCode(code)) closeQuietly(ws, code, reason);
  }

  async webSocketError(ws) {
    this.failPendingFor(attachmentOf(ws).connId);
    closeQuietly(ws, 1011, 'error');
  }
}
