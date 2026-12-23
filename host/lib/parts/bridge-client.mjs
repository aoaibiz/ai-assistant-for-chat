// 橋の客: 受け取り役の /bridge へ WebSocket を自分から張り続け、認証し、
// 届いた deliver の封筒を onDeliver へ渡して ack か nack を返す。切れたら張り直す。
// 封筒と決まりは spec/bridge-protocol.md、口は spec/cli.md の付録「部品の口」。

export const RECONNECT_MIN_MS = 1000;
export const RECONNECT_MAX_MS = 30000;
export const JITTER_RATIO = 0.25;
export const PING_INTERVAL_MS = 30000;
export const PONG_TIMEOUT_MS = 10000;
// 張ってから auth-ok までの上限。過ぎたら閉じて張り直す。
export const HANDSHAKE_TIMEOUT_MS = 15000;
export const STATES = Object.freeze(['connecting', 'authenticating', 'connected', 'waiting', 'stopped']);

const OPEN = 1;
const ID_MAX = 100;
const AUTH_ERRORS = new Set(['bridge_auth_failed', 'clock_skew']);

function validUrl(value) {
  if (typeof value !== 'string' || value.length === 0) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'wss:' || url.protocol === 'ws:';
  } catch {
    return false;
  }
}

function sendQuietly(ws, text) {
  try {
    if (ws.readyState === OPEN) ws.send(text);
  } catch {
    // 送れない接続は、閉じの知らせで張り直しに回る。
  }
}

function closeQuietly(ws, code, reason) {
  try {
    ws.close(code, reason);
  } catch {
    // 閉じ終わっている接続は、そのままでよい。
  }
}

// 張りの 1 回が終わった理由を、理由の語にする。
function closeReason({ opened, authed, code, reason }) {
  if (!opened) return 'bridge_unreachable';
  if (!authed) {
    if (code === 1008) return reason === 'clock_skew' ? 'clock_skew' : 'bridge_auth_failed';
    return 'bridge_unreachable';
  }
  if (code === 1008) return 'bridge_auth_failed';
  return null;
}

export function createBridgeClient(ctx) {
  const { config, clock, log, reasons, hmac } = ctx;
  const ports = ctx.ports ?? {};
  const onDeliver = typeof ctx.onDeliver === 'function' ? ctx.onDeliver : async () => false;
  const onState = typeof ctx.onState === 'function' ? ctx.onState : null;

  let current = { state: 'stopped', since: clock.iso(), lastAuthOkAt: null, lastError: null, reconnects: 0 };
  let controller = null;
  let loopDone = null;

  function setState(next) {
    if (current.state === next) return;
    current = { ...current, state: next, since: clock.iso() };
    if (onState) {
      try {
        onState(next, snapshot());
      } catch {
        // 知らせの受け手の失敗で、橋を止めない。
      }
    }
  }

  function setError(word) {
    if (current.lastError === word) return;
    current = { ...current, lastError: word };
    if (!word || !log || typeof log.event !== 'function') return;
    Promise.resolve()
      .then(() => log.event({
        at: clock.iso(),
        type: 'bridge',
        sourceType: null,
        conversationId: null,
        userId: null,
        webhookEventId: null,
        isRedelivery: null,
        outcome: null,
        error: word,
        detail: null,
      }))
      .catch(() => {});
  }

  function snapshot() {
    return {
      state: current.state,
      since: current.since,
      lastAuthOkAt: current.lastAuthOkAt,
      lastError: current.lastError,
      reconnects: current.reconnects,
    };
  }

  async function handleDeliver(ws, msg) {
    const id = msg.id;
    if (typeof id !== 'string' || id.length === 0 || id.length > ID_MAX) return;
    const shaped = typeof msg.body === 'string'
      && typeof msg.signature === 'string'
      && Number.isSafeInteger(msg.receivedAt)
      && msg.receivedAt >= 0;
    let ok = false;
    if (shaped) {
      try {
        ok = (await onDeliver({
          type: 'deliver',
          id,
          body: msg.body,
          signature: msg.signature,
          receivedAt: msg.receivedAt,
        })) === true;
      } catch {
        ok = false;
      }
    }
    sendQuietly(ws, JSON.stringify({ type: ok ? 'ack' : 'nack', id }));
  }

  // 1 回 張り、閉じるまで待つ。返りは { authed, error }。
  function connectOnce(signal, url, secret) {
    return new Promise((resolve) => {
      const local = new AbortController();
      const both = AbortSignal.any([signal, local.signal]);
      let ws = null;
      let opened = false;
      let authed = false;
      let done = false;
      let pongWaiter = null;

      const finish = (error) => {
        if (done) return;
        done = true;
        local.abort();
        resolve({ authed, error });
      };
      const abandon = (error) => {
        if (ws) closeQuietly(ws, 1000, 'closing');
        finish(error);
      };

      const sleep = (ms) => clock.sleep(ms, { signal: both }).then(() => true, () => false);

      // 認証の後 30 秒ごとに ping。pong の待ち(10 秒)は 30 秒の間に含める。
      async function pingLoop() {
        let wait = PING_INTERVAL_MS;
        while (!done) {
          if (!(await sleep(wait)) || done) return;
          let answered = false;
          pongWaiter = () => {
            answered = true;
          };
          sendQuietly(ws, 'ping');
          if (!(await sleep(PONG_TIMEOUT_MS)) || done) return;
          pongWaiter = null;
          if (!answered) {
            abandon('bridge_unreachable');
            return;
          }
          wait = PING_INTERVAL_MS - PONG_TIMEOUT_MS;
        }
      }

      function onMessage(data) {
        if (done || typeof data !== 'string') return;
        if (data === 'pong') {
          if (pongWaiter) pongWaiter();
          return;
        }
        let msg;
        try {
          msg = JSON.parse(data);
        } catch {
          return;
        }
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'auth-ok') {
          if (authed) return;
          authed = true;
          current = { ...current, lastAuthOkAt: clock.iso() };
          setError(null);
          setState('connected');
          pingLoop();
          return;
        }
        if (msg.type === 'deliver' && authed) handleDeliver(ws, msg);
        // ほかの type は読み飛ばす。
      }

      signal.addEventListener('abort', () => abandon(null), { once: true, signal: local.signal });
      if (signal.aborted) {
        finish(null);
        return;
      }

      setState('connecting');
      try {
        ws = new ports.WebSocketImpl(url);
      } catch {
        finish('bridge_unreachable');
        return;
      }
      ws.addEventListener('open', () => {
        if (done) return;
        opened = true;
        setState('authenticating');
        let message;
        try {
          message = JSON.stringify(hmac.bridgeAuthMessage(secret, Math.trunc(clock.nowMs())));
        } catch {
          abandon('bridge_auth_failed');
          return;
        }
        sendQuietly(ws, message);
      });
      ws.addEventListener('message', (event) => onMessage(event.data));
      ws.addEventListener('close', (event) => {
        if (done) return;
        finish(closeReason({ opened, authed, code: event.code, reason: event.reason }));
      });
      ws.addEventListener('error', () => {
        // 閉じの知らせが続く。
      });

      sleep(HANDSHAKE_TIMEOUT_MS).then((elapsed) => {
        if (elapsed && !done && !authed) abandon(opened ? 'bridge_auth_failed' : 'bridge_unreachable');
      });
    });
  }

  async function loop(signal, url, secret) {
    let delay = RECONNECT_MIN_MS;
    while (!signal.aborted) {
      const result = await connectOnce(signal, url, secret);
      if (signal.aborted) break;
      if (result.authed) delay = RECONNECT_MIN_MS;
      if (result.error) setError(result.error);
      // 認証の失敗は、すぐには直らない。上の間隔から張り直す。
      if (AUTH_ERRORS.has(result.error)) delay = RECONNECT_MAX_MS;
      current = { ...current, reconnects: current.reconnects + 1 };
      setState('waiting');
      const wait = Math.round(delay * (1 + Math.random() * JITTER_RATIO));
      const waited = await clock.sleep(wait, { signal }).then(() => true, () => false);
      if (!waited) break;
      delay = Math.min(delay * 2, RECONNECT_MAX_MS);
    }
  }

  function start() {
    if (controller) return;
    const url = config?.bridge?.url;
    if (!validUrl(url)) reasons.fail('config_invalid', 'bridge.url');
    const secret = ctx.secrets?.bridge;
    if (typeof secret !== 'string' || secret.trim().length === 0) {
      reasons.fail('secret_missing', 'secrets/bridge-shared-secret');
    }
    if (typeof ports.WebSocketImpl !== 'function') reasons.fail('internal_error', 'ports.WebSocketImpl');
    controller = new AbortController();
    const signal = controller.signal;
    loopDone = loop(signal, url, secret.trim()).finally(() => setState('stopped'));
  }

  async function stop() {
    if (!controller) {
      setState('stopped');
      return;
    }
    controller.abort();
    await loopDone;
    controller = null;
    loopDone = null;
  }

  function state() {
    return snapshot();
  }

  return Object.freeze({ start, stop, state });
}
