// 受け取り役(Cloudflare Worker)。LINE の Webhook の署名を確かめ、橋へ流す。
// 橋へ届かない時は Queue へ退避し、待ち時間つきで再送する。契約は spec/webhook-receiver.md。
// 200 を返すのは、本体の ack が返ったか、Queue へ送れた後だけ。両方 失敗したら 503 を返す。
// 秘密は LINE_CHANNEL_SECRET と BRIDGE_SHARED_SECRET の 2 つだけ。body と秘密を記録に出さない。
import { verifyBase64 } from './signature.js';
import { BridgeObject, isWebSocketUpgrade } from './bridge-object.js';

// 入口のモジュールが export してよいのは、処理の受け手と Durable Object の class だけ。
export { BridgeObject };

const BRIDGE_NAME = 'main';
// Durable Object の中の経路。名前の部分は使われず、外へは出ない。
const DELIVER_URL = 'https://example.com/deliver';
const RETRY_BASE_SECONDS = 30;
const RETRY_MAX_SECONDS = 600;
// worker/wrangler.jsonc の max_retries と同じ値(試験で照らす)。
const MAX_RETRIES = 100;

// 再送の待ち: 30 秒から倍々、上は 600 秒。attempts は 1 から数える配達の回数。
function retryDelaySeconds(attempts) {
  const n = Number.isSafeInteger(attempts) && attempts > 0 ? attempts : 1;
  return Math.min(RETRY_MAX_SECONDS, RETRY_BASE_SECONDS * 2 ** Math.min(n - 1, 10));
}

function textResponse(status, text) {
  return new Response(text, { status, headers: { 'content-type': 'text/plain; charset=utf-8' } });
}

// 記録は理由の語と数だけ(body・ヘッダー・秘密を入れない)。
function record(outcome, fields = {}) {
  console.log(JSON.stringify({ outcome, ...fields }));
}

function bridgeOf(env) {
  return env.BRIDGE.get(env.BRIDGE.idFromName(BRIDGE_NAME));
}

// 橋へ流す。橋が 200(本体の ack)を返した時だけ true。返りの本文は読み切る(接続を残さない)。
async function forward(env, body, receivedAt) {
  try {
    const res = await bridgeOf(env).fetch(DELIVER_URL, {
      method: 'POST',
      headers: { 'content-type': 'text/plain; charset=utf-8', 'x-received-at': String(receivedAt) },
      body,
    });
    await res.arrayBuffer();
    return res.status === 200;
  } catch {
    return false;
  }
}

// 橋へ流し、届かなければ Queue へ送る。どちらかで預けられた時だけ true。
async function forwardOrQueue(env, body, receivedAt) {
  if (await forward(env, body, receivedAt)) return true;
  try {
    await env.EVENT_QUEUE.send({ receivedAt, body });
    return true;
  } catch {
    record('bridge_unreachable', { status: 503 });
    return false;
  }
}

async function handleWebhook(request, env, ctx) {
  const body = await request.text();
  const ok = await verifyBase64(env.LINE_CHANNEL_SECRET, body, request.headers.get('x-line-signature'));
  if (!ok) {
    record('signature_invalid');
    return textResponse(401, 'signature_invalid');
  }
  let payload;
  try {
    payload = JSON.parse(body);
  } catch {
    return textResponse(400, 'bad request');
  }
  if (!payload || typeof payload !== 'object' || !Array.isArray(payload.events)) {
    return textResponse(200, 'ok');
  }
  // 流しは waitUntil にも渡す(返りを待つ相手が先に切れても、流しを最後まで続ける)。
  const handed = forwardOrQueue(env, body, Date.now());
  ctx.waitUntil(handed);
  return (await handed) ? textResponse(200, 'ok') : textResponse(503, 'bridge_unreachable');
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/health') {
      return request.method === 'GET' ? textResponse(200, 'ok') : textResponse(404, 'not found');
    }
    if (url.pathname === '/webhook') {
      return request.method === 'POST' ? handleWebhook(request, env, ctx) : textResponse(404, 'not found');
    }
    if (url.pathname === '/bridge') {
      if (!isWebSocketUpgrade(request)) return textResponse(426, 'upgrade required');
      return bridgeOf(env).fetch(request);
    }
    return textResponse(404, 'not found');
  },

  // Queue の受け手: 橋へ流し、届けば ack。届かなければ待ち時間つきで再送。使い切ったら数だけ記録して捨てる。
  async queue(batch, env) {
    for (const message of batch.messages) {
      const item = message.body;
      if (!item || typeof item !== 'object' || typeof item.body !== 'string') {
        message.ack();
        record('internal_error', { dropped: 1 });
        continue;
      }
      const receivedAt = Number.isSafeInteger(item.receivedAt) ? item.receivedAt : Date.now();
      if (await forward(env, item.body, receivedAt)) {
        message.ack();
        continue;
      }
      if (message.attempts > MAX_RETRIES) {
        message.ack();
        record('bridge_unreachable', { dropped: 1, attempts: message.attempts });
        continue;
      }
      message.retry({ delaySeconds: retryDelaySeconds(message.attempts) });
    }
  },
};
