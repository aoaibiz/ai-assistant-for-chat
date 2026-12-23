// チャネルアクセストークンの自己発行(spec/token.md・spec/cli.md 付録 A.2 token)。
// 秘密鍵で RS256 の JWT を作り、発行の口から token v2.1 を受け、期限つきで控える。
// JWT・token・秘密鍵は、返りの値のほかには出さない(log に伏せる値として登録する)。
import { createPrivateKey, sign as rsaSign } from 'node:crypto';

export const KEY_FILE = 'secrets/assertion-private-key.pem';
export const CACHE_FILE = 'secrets/channel-access-token.json';
export const CACHE_SCHEMA = 'aafc-token-cache/1';
export const AUDIENCE = 'https://api.line.me/';
export const JWT_LIFETIME_S = 25 * 60;
export const TOKEN_LIFETIME_S = 30 * 24 * 60 * 60;
export const REFRESH_MARGIN_MS = 24 * 60 * 60 * 1000;
// 予備の環境変数の名前(値ではない)。
export const ENV_NAME = ['LINE', 'CHANNEL', 'ACCESS', 'TOKEN'].join('_');
const ISO = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,3})?Z$/;

function b64url(value) {
  return Buffer.from(value).toString('base64url');
}

export function createToken(ctx) {
  const R = ctx.reasons;
  const env = ctx.env ?? process.env;
  let memCache = null;

  function remember(value) {
    ctx.log?.addSecret?.(value);
    return value;
  }

  // 予備の環境変数の値は、使わない時も伏せる値として先に登録する。
  if (typeof env?.[ENV_NAME] === 'string' && env[ENV_NAME].trim().length > 0) remember(env[ENV_NAME]);

  async function readKey() {
    const given = ctx.secrets?.assertionPrivateKey;
    if (typeof given === 'string' && given.length > 0) return remember(given);
    const text = await ctx.store.readText(KEY_FILE);
    if (typeof text !== 'string' || text.trim().length === 0) return null;
    return remember(text);
  }

  async function keyPresent() {
    const given = ctx.secrets?.assertionPrivateKey;
    if (typeof given === 'string' && given.length > 0) return true;
    return ctx.store.exists(KEY_FILE);
  }

  function envValue() {
    const value = typeof env?.[ENV_NAME] === 'string' ? env[ENV_NAME].trim() : '';
    return value.length > 0 ? remember(value) : null;
  }

  function cacheUsable(entry) {
    if (!entry || entry.schema !== CACHE_SCHEMA) return false;
    if (typeof entry.accessToken !== 'string' || entry.accessToken.length === 0) return false;
    if (typeof entry.expiresAt !== 'string' || !ISO.test(entry.expiresAt)) return false;
    return true;
  }

  function fresh(entry) {
    return cacheUsable(entry) && Date.parse(entry.expiresAt) - ctx.clock.nowMs() > REFRESH_MARGIN_MS;
  }

  async function readCache() {
    let entry = null;
    try {
      entry = await ctx.store.readJson(CACHE_FILE);
    } catch {
      entry = null;
    }
    if (!cacheUsable(entry)) return null;
    remember(entry.accessToken);
    return entry;
  }

  // JWT を組む。鍵が無ければ secret_missing、設定が欠けていれば config_invalid。
  async function buildAssertion() {
    const channelId = ctx.config?.line?.channelId;
    const kid = ctx.config?.line?.assertionKid;
    if (typeof channelId !== 'string' || channelId.length === 0) R.fail('config_invalid', 'line.channelId required');
    if (typeof kid !== 'string' || kid.length === 0) R.fail('config_invalid', 'line.assertionKid required');
    const pem = await readKey();
    if (pem === null) R.fail('secret_missing', KEY_FILE);
    let key;
    try {
      key = createPrivateKey(pem);
    } catch {
      R.fail('secret_missing', `${KEY_FILE} unreadable`);
    }
    const nowS = Math.floor(ctx.clock.nowMs() / 1000);
    const header = { alg: 'RS256', typ: 'JWT', kid };
    const payload = { iss: channelId, sub: channelId, aud: AUDIENCE, exp: nowS + JWT_LIFETIME_S, token_exp: TOKEN_LIFETIME_S };
    const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
    const signature = rsaSign('sha256', Buffer.from(input, 'utf8'), key).toString('base64url');
    return remember(`${input}.${signature}`);
  }

  async function issueAndStore() {
    let jwt;
    try {
      jwt = await buildAssertion();
    } catch (err) {
      throw new R.ReasonError('token_issue_failed', err?.reason ? `${err.reason} ${err.detail ?? ''}`.trim() : 'assertion');
    }
    const issued = await ctx.parts.lineClient.issueToken(jwt);
    if (!issued || typeof issued.accessToken !== 'string' || issued.accessToken.length === 0 || !Number.isInteger(issued.expiresIn)) {
      R.fail('token_issue_failed', 'token response');
    }
    remember(issued.accessToken);
    const nowMs = ctx.clock.nowMs();
    const entry = {
      schema: CACHE_SCHEMA,
      accessToken: issued.accessToken,
      expiresAt: new Date(nowMs + issued.expiresIn * 1000).toISOString(),
      keyId: typeof issued.keyId === 'string' ? issued.keyId : null,
      issuedAt: new Date(nowMs).toISOString(),
    };
    await ctx.store.writeJson(CACHE_FILE, entry, { secret: true });
    return entry;
  }

  // token を返す。控えの残りが 24 時間を切ったら、錠 token の中で出し直す。
  async function getAccessToken() {
    if (await keyPresent()) {
      if (fresh(memCache)) return memCache.accessToken;
      const cached = await readCache();
      if (fresh(cached)) {
        memCache = cached;
        return cached.accessToken;
      }
      const entry = await ctx.store.withLock('token', async () => {
        const again = await readCache();
        if (fresh(again)) return again;
        return issueAndStore();
      });
      memCache = entry;
      return entry.accessToken;
    }
    const fromEnv = envValue();
    if (fromEnv) return fromEnv;
    return R.fail('token_issue_failed', 'secret_missing');
  }

  async function cacheState() {
    if (await keyPresent()) {
      const cached = fresh(memCache) ? memCache : await readCache();
      return { source: 'assertion', cached: fresh(cached), expiresAt: cacheUsable(cached) ? cached.expiresAt : null };
    }
    if (envValue()) return { source: 'env', cached: false, expiresAt: null };
    return { source: 'none', cached: false, expiresAt: null };
  }

  return Object.freeze({ getAccessToken, buildAssertion, cacheState });
}
