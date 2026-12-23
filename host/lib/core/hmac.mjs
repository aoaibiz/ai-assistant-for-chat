// 署名と乱数。Webhook と橋の封筒の HMAC-SHA256(Base64)・時間差の出ない比べ方・橋の認証の文。
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';

export const BRIDGE_AUTH_PREFIX = 'bridge-auth:v1:';
export const BRIDGE_AUTH_SKEW_MS = 120000;

function keyOf(secret) {
  if (typeof secret === 'string' && secret.length > 0) return Buffer.from(secret, 'utf8');
  if (Buffer.isBuffer(secret) && secret.length > 0) return secret;
  throw new TypeError('鍵が空か、形が違います');
}

export function hmacSha256Base64(secret, text) {
  if (typeof text !== 'string') throw new TypeError('署名する文は文字列です');
  return createHmac('sha256', keyOf(secret)).update(text, 'utf8').digest('base64');
}

// 長さが違っても同じ手間で比べてから false を返す。
export function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  if (left.length !== right.length) {
    timingSafeEqual(right, right);
    return false;
  }
  return timingSafeEqual(left, right);
}

export function verifySignature(secret, text, signature) {
  if (typeof signature !== 'string' || signature.length === 0) return false;
  if (typeof text !== 'string') return false;
  return safeEqual(hmacSha256Base64(secret, text), signature);
}

export function bridgeAuthMessage(secret, ts) {
  if (!Number.isInteger(ts) || ts < 0) throw new TypeError('ts は 0 以上の整数(ms)です');
  return { type: 'auth', v: 1, ts, sig: hmacSha256Base64(secret, `${BRIDGE_AUTH_PREFIX}${ts}`) };
}

// 返りは { ok: true } か { ok: false, reason }。reason は bridge_auth_failed か clock_skew。
export function verifyBridgeAuth(secret, message, nowMs, skewMs = BRIDGE_AUTH_SKEW_MS) {
  if (!message || typeof message !== 'object' || message.type !== 'auth' || message.v !== 1) {
    return { ok: false, reason: 'bridge_auth_failed' };
  }
  if (!Number.isInteger(message.ts) || typeof message.sig !== 'string') {
    return { ok: false, reason: 'bridge_auth_failed' };
  }
  if (!Number.isFinite(nowMs) || Math.abs(nowMs - message.ts) > skewMs) {
    return { ok: false, reason: 'clock_skew' };
  }
  if (!verifySignature(secret, `${BRIDGE_AUTH_PREFIX}${message.ts}`, message.sig)) {
    return { ok: false, reason: 'bridge_auth_failed' };
  }
  return { ok: true };
}

export function sha256Hex(text) {
  return createHash('sha256').update(String(text), 'utf8').digest('hex');
}

export function randomHex(bytes) {
  return randomBytes(bytes).toString('hex');
}

export function randomBase64(bytes) {
  return randomBytes(bytes).toString('base64');
}

export function newRetryKey() {
  return randomUUID();
}
