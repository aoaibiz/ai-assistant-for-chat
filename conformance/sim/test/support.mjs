// 模擬の試験の共通部品。関数を出すだけで、試験は含まない(node --test が読んでも何も流れない)。
import crypto from 'node:crypto';
import http from 'node:http';
import { createLineSim } from '../line-sim.mjs';

export const AUDIENCE = 'https://api.line.me/';
export const ASSERTION_TYPE = ['urn', 'ietf', 'params', 'oauth', 'client-assertion-type', 'jwt-bearer'].join(':');
export const LOCAL = ['127', '0', '0', '1'].join('.');
/** 試験の時計の起点(固定)。時刻は sim.advance で進める。 */
export const FIXED_NOW = Date.UTC(2030, 0, 7, 0, 0, 0);

/** 経路を区切りから組み立てる(絶対 path の形をファイルに書かない)。 */
export const url = (origin, ...segs) => origin + '/' + segs.join('/');

/** 作り物の ID(文字を組み立てる)。 */
export const fakeUser = (c = 'a') => 'U' + c.repeat(32);
export const fakeGroup = (c = 'a') => 'C' + c.repeat(32);
export const fakeRoom = (c = 'a') => 'R' + c.repeat(32);

const pairs = [];
export function keyPair(n = 0) {
  while (pairs.length <= n) pairs.push(crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }));
  return pairs[n];
}

/** 登録する公開鍵(kid を入れない・RS256・sig)。 */
export function publicJwk(pair = keyPair(0)) {
  return { ...pair.publicKey.export({ format: 'jwk' }), alg: 'RS256', use: 'sig' };
}

export function b64(obj) {
  return Buffer.from(JSON.stringify(obj)).toString('base64url');
}

/** JWT を作る。claims と header は、作り物の破れを入れるために上書きできる。 */
export function makeJwt({ privateKey, kid, claims = {}, header = {}, nowS, sign = true }) {
  const h = b64({ alg: 'RS256', typ: 'JWT', kid, ...header });
  const p = b64({ exp: nowS + 1800, token_exp: 3600, ...claims });
  const sig = sign ? crypto.sign('RSA-SHA256', Buffer.from(h + '.' + p), privateKey).toString('base64url') : 'AAAA';
  return h + '.' + p + '.' + sig;
}

export async function request(origin, method, segs, { body, headers = {}, raw } = {}) {
  const init = { method, headers: { ...headers } };
  if (raw !== undefined) init.body = raw;
  else if (body !== undefined) {
    init.body = JSON.stringify(body);
    init.headers['content-type'] = init.headers['content-type'] || 'application/json';
  }
  const res = await fetch(url(origin, ...segs), init);
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, body: json, headers: res.headers, text };
}

export async function issueTokenRaw(origin, form) {
  return request(origin, 'POST', ['oauth2', 'v2.1', 'token'], {
    raw: new URLSearchParams(form).toString(),
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
  });
}

/** Webhook の受け取り役の代わり。署名を確かめて、届いた物を溜める。 */
export async function startReceiver(sim, channelId, { status = 200, hangMs = 0 } = {}) {
  const got = [];
  let current = status;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const want = crypto.createHmac('sha256', sim.channelSecret(channelId)).update(raw).digest('base64');
      got.push({ signatureOk: want === req.headers['x-line-signature'], headers: req.headers, raw, body: JSON.parse(raw) });
      setTimeout(() => res.writeHead(current).end('{}'), hangMs);
    });
  });
  await new Promise((ok) => server.listen(0, LOCAL, ok));
  const base = `${'http'}:${'//'}${LOCAL}:${server.address().port}`;
  return {
    got,
    url: base + '/' + ['hook', 'x'].join('/'),
    last: () => got[got.length - 1],
    events: () => got.flatMap((g) => g.body.events),
    setStatus: (s) => {
      current = s;
    },
    async stop() {
      server.closeAllConnections();
      await new Promise((ok) => server.close(ok));
    },
  };
}

/**
 * 模擬と、チャネル・公開鍵・token・受け取り役の代わりを一式 起こす。
 * 返す env.stop() で全部止める。opts.useWebhook を false にすると Webhook の利用は切のまま。
 */
export async function startEnv({ seed = 'env-1', useWebhook = true, allowJoinGroups = true, receiver = true, simOptions = {} } = {}) {
  const sim = createLineSim({ seed, clock: () => FIXED_NOW, ...simOptions });
  const { origin } = await sim.start();
  const channel = sim.createChannel({ useWebhook, allowJoinGroups });
  const pair = keyPair(0);
  const { kid } = sim.registerPublicKey(channel.channelId, publicJwk(pair));
  const env = { sim, origin, channel, pair, kid, token: null, hook: null };
  env.jwt = (claims = {}, header = {}, opts = {}) =>
    makeJwt({ privateKey: opts.privateKey || pair.privateKey, kid: opts.kid || kid, claims: { iss: channel.channelId, sub: channel.channelId, aud: AUDIENCE, ...claims }, header, nowS: Math.floor(sim.now() / 1000), sign: opts.sign });
  env.issue = async (claims = {}, header = {}, opts = {}) =>
    issueTokenRaw(origin, { grant_type: 'client_credentials', client_assertion_type: ASSERTION_TYPE, client_assertion: env.jwt(claims, header, opts) });
  env.refresh = async () => {
    env.token = (await env.issue({ token_exp: 30 * 24 * 60 * 60 })).body.access_token;
  };
  await env.refresh();
  env.auth = (extra = {}) => ({ authorization: 'Bearer ' + env.token, ...extra });
  env.api = (method, segs, opts = {}) => request(origin, method, segs, { ...opts, headers: { ...env.auth(), ...(opts.headers || {}) } });
  env.reply = (replyToken, messages) => env.api('POST', ['v2', 'bot', 'message', 'reply'], { body: { replyToken, messages } });
  env.push = (to, messages, headers = {}) => env.api('POST', ['v2', 'bot', 'message', 'push'], { body: { to, messages }, headers });
  if (receiver) {
    env.hook = await startReceiver(sim, channel.channelId);
    const set = await env.api('PUT', ['v2', 'bot', 'channel', 'webhook', 'endpoint'], { body: { endpoint: env.hook.url } });
    if (set.status !== 200) throw new Error('endpoint could not be set');
  }
  env.stop = async () => {
    if (env.hook) await env.hook.stop();
    await sim.stop();
  };
  return env;
}

/** 持ち主・みどりさん・佐藤さんと、グループ「週末の予定」を作る(模擬の世界の定番)。 */
export function makeWorld(env) {
  const { sim, channel } = env;
  const owner = sim.createUser({ displayName: '持ち主' }).userId;
  const midori = sim.createUser({ displayName: 'みどり' }).userId;
  const sato = sim.createUser({ displayName: '佐藤' }).userId;
  const group = sim.createGroup({ name: '週末の予定', members: [owner, midori] }).chatId;
  return { owner, midori, sato, group, channelId: channel.channelId };
}

export const text = (t) => ({ type: 'text', text: t });
export const mentionOf = (userId) => ({ type: 'mention', mentionee: { type: 'user', userId } });
export const mentionAll = () => ({ type: 'mention', mentionee: { type: 'all' } });
export const textV2 = (t, substitution) => ({ type: 'textV2', text: t, substitution });
