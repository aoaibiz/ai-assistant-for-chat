// token の発行(v2.1)と、公開鍵の登録(管理の画面の代わり)。通る例と断られる例。
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createLineSim, SimError } from '../line-sim.mjs';
import { startEnv, keyPair, publicJwk, request, issueTokenRaw, ASSERTION_TYPE, AUDIENCE, makeJwt } from './support.mjs';

test('登録した公開鍵で署名した JWT から token が発行され、返りの形が合う', async () => {
  const env = await startEnv({ receiver: false });
  try {
    const r = await env.issue({ token_exp: 7200 });
    assert.equal(r.status, 200);
    assert.deepEqual(Object.keys(r.body).sort(), ['access_token', 'expires_in', 'key_id', 'token_type']);
    assert.equal(r.body.token_type, 'Bearer');
    assert.equal(r.body.key_id, env.kid);
    assert.equal(r.body.expires_in, 7200);
    assert.ok(r.body.access_token.length >= 40);
    assert.match(r.headers.get('x-line-request-id'), /^[0-9a-f-]{36}$/);
    const ok = await request(env.origin, 'GET', ['v2', 'bot', 'info'], { headers: { authorization: 'Bearer ' + r.body.access_token } });
    assert.equal(ok.status, 200);
  } finally {
    await env.stop();
  }
});

test('token_exp を付けない時は 30 日(上限)になる', async () => {
  const env = await startEnv({ receiver: false });
  try {
    const r = await env.issue({ token_exp: undefined });
    assert.equal(r.status, 200);
    assert.equal(r.body.expires_in, 30 * 24 * 60 * 60);
  } finally {
    await env.stop();
  }
});

test('署名の合わない JWT は 400 invalid_client(別の鍵で署名・署名の欠け・中身の改ざん)', async () => {
  const env = await startEnv({ receiver: false });
  try {
    const wrong = await env.issue({}, {}, { privateKey: keyPair(1).privateKey });
    assert.equal(wrong.status, 400);
    assert.equal(wrong.body.error, 'invalid_client');
    const unsigned = await env.issue({}, {}, { sign: false });
    assert.equal(unsigned.status, 400);
    assert.equal(unsigned.body.error, 'invalid_client');
    const jwt = env.jwt();
    const [h, p, s] = jwt.split('.');
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(p, 'base64url')), token_exp: 5 })).toString('base64url');
    const tampered = await issueTokenRaw(env.origin, { grant_type: 'client_credentials', client_assertion_type: ASSERTION_TYPE, client_assertion: [h, forged, s].join('.') });
    assert.equal(tampered.status, 400);
    assert.equal(tampered.body.error, 'invalid_client');
    assert.equal(env.sim.requests(env.channel.channelId).filter((r) => r.route === 'token' && r.status === 200).length, 1);
  } finally {
    await env.stop();
  }
});

test('登録していない kid は 404・kid が無い・形が違う JWT は 400', async () => {
  const env = await startEnv({ receiver: false });
  try {
    const unknown = await env.issue({}, {}, { kid: 'f'.repeat(32) });
    assert.equal(unknown.status, 404);
    assert.equal(unknown.body.message, 'Cannot find channel key that satisfies the conditions');
    const noKid = await env.issue({}, { kid: undefined });
    assert.equal(noKid.status, 400);
    assert.equal(noKid.body.error, 'invalid_request');
    for (const broken of ['', 'abc', 'a.b', 'a.b.c.d', '!!.!!.!!']) {
      const r = await issueTokenRaw(env.origin, { grant_type: 'client_credentials', client_assertion_type: ASSERTION_TYPE, client_assertion: broken });
      assert.equal(r.status, 400, broken);
    }
    const alg = await env.issue({}, { alg: 'HS256' });
    assert.equal(alg.status, 400);
    const typ = await env.issue({}, { typ: 'JOSE' });
    assert.equal(typ.status, 400);
  } finally {
    await env.stop();
  }
});

test('iss と sub が同じでチャネル ID と合う事・aud が公式の値である事', async () => {
  const env = await startEnv({ receiver: false });
  try {
    const issMismatch = await env.issue({ iss: '1'.repeat(10), sub: '1'.repeat(10) });
    assert.equal(issMismatch.status, 400);
    assert.equal(issMismatch.body.error, 'invalid_client');
    assert.equal(issMismatch.body.error_description, 'iss and clientId of key do not match');
    const subMismatch = await env.issue({ sub: '2'.repeat(10) });
    assert.equal(subMismatch.status, 400);
    const aud = await env.issue({ aud: 'https://example.com/' });
    assert.equal(aud.status, 400);
    const noAud = await env.issue({ aud: undefined });
    assert.equal(noAud.status, 400);
    assert.equal(AUDIENCE, 'https://api.line.me/');
  } finally {
    await env.stop();
  }
});

test('期限: 30 分を越える JWT・期限切れの JWT・30 日を越える token_exp は 400', async () => {
  const env = await startEnv({ receiver: false });
  try {
    const nowS = Math.floor(env.sim.now() / 1000);
    const edge = await env.issue({ exp: nowS + 1800 });
    assert.equal(edge.status, 200);
    const tooLong = await env.issue({ exp: nowS + 1801 });
    assert.equal(tooLong.status, 400);
    const longer = await env.issue({ exp: nowS + 7200 });
    assert.equal(longer.status, 400);
    const expired = await env.issue({ exp: nowS - 1 });
    assert.equal(expired.status, 400);
    const noExp = await env.issue({ exp: 'soon' });
    assert.equal(noExp.status, 400);
    const withIat = await env.issue({ iat: nowS - 3000, exp: nowS + 600 });
    assert.equal(withIat.status, 400, 'iat から数えて 30 分を越える');
    for (const bad of [0, -1, 30 * 24 * 60 * 60 + 1, 1.5, 'x']) {
      const r = await env.issue({ token_exp: bad });
      assert.equal(r.status, 400, String(bad));
    }
    const top = await env.issue({ token_exp: 30 * 24 * 60 * 60 });
    assert.equal(top.status, 200);
  } finally {
    await env.stop();
  }
});

test('時刻を進めると、期限の切れた JWT は断られ、token は期限で 401 になる', async () => {
  const env = await startEnv({ receiver: false });
  try {
    const jwt = env.jwt();
    env.sim.advance(31 * 60 * 1000);
    const late = await issueTokenRaw(env.origin, { grant_type: 'client_credentials', client_assertion_type: ASSERTION_TYPE, client_assertion: jwt });
    assert.equal(late.status, 400);
    const short = await env.issue({ token_exp: 60 });
    assert.equal(short.status, 200);
    const probe = (t) => request(env.origin, 'GET', ['v2', 'bot', 'info'], { headers: { authorization: 'Bearer ' + t } });
    assert.equal((await probe(short.body.access_token)).status, 200);
    env.sim.advance(61 * 1000);
    assert.equal((await probe(short.body.access_token)).status, 401);
  } finally {
    await env.stop();
  }
});

test('grant_type と client_assertion_type が違えば 400', async () => {
  const env = await startEnv({ receiver: false });
  try {
    const jwt = env.jwt();
    const a = await issueTokenRaw(env.origin, { grant_type: 'password', client_assertion_type: ASSERTION_TYPE, client_assertion: jwt });
    assert.equal(a.status, 400);
    assert.equal(a.body.error, 'unsupported_grant_type');
    const b = await issueTokenRaw(env.origin, { grant_type: 'client_credentials', client_assertion_type: 'other', client_assertion: jwt });
    assert.equal(b.status, 400);
    const c = await issueTokenRaw(env.origin, { grant_type: 'client_credentials', client_assertion_type: ASSERTION_TYPE });
    assert.equal(c.status, 400);
    const d = await request(env.origin, 'POST', ['oauth2', 'v2.1', 'token'], { raw: '' });
    assert.equal(d.status, 400);
  } finally {
    await env.stop();
  }
});

test('1 チャネルの token は 30 個まで。期限の切れた物は数えない', async () => {
  const env = await startEnv({ receiver: false });
  try {
    for (let i = 0; i < 29; i += 1) {
      const r = await env.issue({ token_exp: 120 });
      assert.equal(r.status, 200, 'token ' + i);
    }
    const over = await env.issue({ token_exp: 120 });
    assert.equal(over.status, 400);
    assert.equal(over.body.message, 'The maximum number of access tokens has already been issued');
    env.sim.advance(121 * 1000);
    const again = await env.issue({ token_exp: 120 });
    assert.equal(again.status, 200);
  } finally {
    await env.stop();
  }
});

test('公開鍵の登録: kid 入りの鍵・RSA でない鍵・2048 でない鍵・秘密の部分を含む鍵・不完全な鍵は断る', () => {
  const sim = createLineSim({ seed: 'keys-1' });
  const { channelId } = sim.createChannel();
  const good = publicJwk(keyPair(0));
  const refuse = (jwk, reason) => assert.throws(() => sim.registerPublicKey(channelId, jwk), (e) => e instanceof SimError && e.reason === reason, reason);
  refuse({ ...good, kid: 'x' }, 'jwk_has_kid');
  const ec = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ format: 'jwk' });
  refuse(ec, 'jwk_not_rsa');
  const small = crypto.generateKeyPairSync('rsa', { modulusLength: 1024 }).publicKey.export({ format: 'jwk' });
  refuse(small, 'jwk_size_invalid');
  refuse({ ...good, ...keyPair(0).privateKey.export({ format: 'jwk' }) }, 'jwk_has_private_part');
  refuse({ kty: 'RSA', n: good.n }, 'jwk_incomplete');
  refuse({ ...good, alg: 'RS512' }, 'jwk_alg_invalid');
  refuse({ ...good, use: 'enc' }, 'jwk_use_invalid');
  refuse({ ...good, key_ops: ['verify'] }, 'jwk_use_invalid');
  refuse('not an object', 'jwk_invalid');
  refuse(null, 'jwk_invalid');
  const okByOps = { ...good, key_ops: ['verify'] };
  delete okByOps.use;
  assert.match(sim.registerPublicKey(channelId, okByOps).kid, /^[0-9a-f]{32}$/);
  const first = sim.registerPublicKey(channelId, good).kid;
  const second = sim.registerPublicKey(channelId, good).kid;
  assert.notEqual(first, second);
  assert.equal(sim.describeChannel(channelId).kids.length, 3);
});

test('別のチャネルの鍵で署名した JWT は、チャネル ID が合わず断られる', async () => {
  const env = await startEnv({ receiver: false });
  try {
    const other = env.sim.createChannel();
    const k2 = env.sim.registerPublicKey(other.channelId, publicJwk(keyPair(1))).kid;
    const jwt = makeJwt({ privateKey: keyPair(1).privateKey, kid: k2, claims: { iss: env.channel.channelId, sub: env.channel.channelId, aud: AUDIENCE }, nowS: Math.floor(env.sim.now() / 1000) });
    const r = await issueTokenRaw(env.origin, { grant_type: 'client_credentials', client_assertion_type: ASSERTION_TYPE, client_assertion: jwt });
    assert.equal(r.status, 400);
    assert.equal(r.body.error_description, 'iss and clientId of key do not match');
  } finally {
    await env.stop();
  }
});

test('token の無い・壊れた Authorization の呼び出しは 401', async () => {
  const env = await startEnv({ receiver: false });
  try {
    for (const headers of [{}, { authorization: 'Bearer nope' }, { authorization: 'Basic abc' }, { authorization: 'Bearer' }]) {
      const r = await request(env.origin, 'GET', ['v2', 'bot', 'info'], { headers });
      assert.equal(r.status, 401);
      assert.ok(r.body.message);
    }
  } finally {
    await env.stop();
  }
});
