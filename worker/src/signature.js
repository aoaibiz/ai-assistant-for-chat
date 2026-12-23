// 署名(HMAC-SHA256・Base64)の計算と確かめ。Web Crypto だけを使う。
// 確かめは crypto.subtle.verify で行う(時間差の出ない比べ方)。
const encoder = new TextEncoder();

export const BRIDGE_AUTH_PREFIX = 'bridge-auth:v1:';
export const BRIDGE_AUTH_SKEW_MS = 120000;
const SIGNATURE_MAX = 100;
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

function hasKey(secret) {
  return typeof secret === 'string' && secret.length > 0;
}

async function importKey(secret, usage) {
  return crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [usage]);
}

function toBase64(bytes) {
  let text = '';
  for (const b of bytes) text += String.fromCharCode(b);
  return btoa(text);
}

function fromBase64(text) {
  if (typeof text !== 'string' || text.length === 0 || text.length > SIGNATURE_MAX || !BASE64_PATTERN.test(text)) {
    return null;
  }
  try {
    const raw = atob(text);
    const out = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i += 1) out[i] = raw.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

// 文に署名して Base64 を返す。鍵が無い時は投げる(呼ぶ側が退避に回す)。
export async function signBase64(secret, text) {
  if (!hasKey(secret)) throw new TypeError('鍵がありません');
  if (typeof text !== 'string') throw new TypeError('署名する文は文字列です');
  const key = await importKey(secret, 'sign');
  const mac = await crypto.subtle.sign('HMAC', key, encoder.encode(text));
  return toBase64(new Uint8Array(mac));
}

// 署名が合えば true。鍵が無い・署名が無い・形が違う時は false。
export async function verifyBase64(secret, text, signature) {
  if (!hasKey(secret) || typeof text !== 'string') return false;
  const expected = fromBase64(signature);
  if (!expected) return false;
  const key = await importKey(secret, 'verify');
  return crypto.subtle.verify('HMAC', key, expected, encoder.encode(text));
}

// 橋の認証の封筒を確かめる。返りは { ok: true } か { ok: false, reason }(bridge_auth_failed・clock_skew)。
export async function verifyBridgeAuth(secret, message, nowMs, skewMs = BRIDGE_AUTH_SKEW_MS) {
  if (!message || typeof message !== 'object' || message.type !== 'auth' || message.v !== 1) {
    return { ok: false, reason: 'bridge_auth_failed' };
  }
  if (!Number.isSafeInteger(message.ts) || message.ts < 0 || typeof message.sig !== 'string') {
    return { ok: false, reason: 'bridge_auth_failed' };
  }
  if (!Number.isFinite(nowMs) || Math.abs(nowMs - message.ts) > skewMs) {
    return { ok: false, reason: 'clock_skew' };
  }
  const ok = await verifyBase64(secret, `${BRIDGE_AUTH_PREFIX}${message.ts}`, message.sig);
  return ok ? { ok: true } : { ok: false, reason: 'bridge_auth_failed' };
}
