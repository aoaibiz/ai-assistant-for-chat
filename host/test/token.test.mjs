// token: JWT の欄と期限・控えと出し直しの時刻(AAFC_NOW)・発行の失敗・予備の環境変数・値を出さない事。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, mkdir, readFile, readdir, stat, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync, verify as rsaVerify } from 'node:crypto';
import { createStore } from '../lib/core/store.mjs';
import { createSchema } from '../lib/core/schema.mjs';
import { loadConfig } from '../lib/core/config.mjs';
import { createClock } from '../lib/core/clock.mjs';
import { createLog } from '../lib/core/log.mjs';
import * as reasons from '../lib/core/reasons.mjs';
import * as hmac from '../lib/core/hmac.mjs';
import { createLineSim } from '../../conformance/sim/line-sim.mjs';
import { createLineClient } from '../lib/parts/line-client.mjs';
import { createToken, ENV_NAME, CACHE_FILE, REFRESH_MARGIN_MS } from '../lib/parts/token.mjs';

const T0 = Date.UTC(2030, 0, 12, 3, 15, 0);
const PAIR = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = PAIR.privateKey.export({ format: 'pem', type: 'pkcs8' });
const FAKE_ENV_VALUE = ['fake', 'channel', 'access', 'value', 'Z'.repeat(12)].join('_');

let sim;
let origin;
let channel;
let kid;
const made = [];

after(async () => {
  for (const dir of made) await rm(dir, { recursive: true, force: true });
});

async function mkHome({ withKey = true, line } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'aafc-token-'));
  made.push(home);
  await writeFile(join(home, '.test-home'), '');
  await writeFile(join(home, 'config.json'), JSON.stringify({ schema: 'aafc-config/1', line: line ?? { channelId: channel.channelId, assertionKid: kid, apiBase: origin } }));
  if (withKey) {
    await mkdir(join(home, 'secrets'), { mode: 0o700 });
    await writeFile(join(home, 'secrets', 'assertion-private-key.pem'), PEM, { mode: 0o600 });
  }
  return home;
}

async function makeToken(home, { env = {}, fetchImpl } = {}) {
  const store = createStore(home);
  const schema = createSchema();
  const config = await loadConfig(home, { store, schema });
  const envObj = { AAFC_TEST_MODE: '1', AAFC_NOW: String(sim.now()), ...env };
  const clock = { ...createClock({ home, env: envObj }), sleep: async () => {} };
  const errs = [];
  const log = createLog({ store, clock, schema, stderr: { write: (s) => errs.push(String(s)) }, home });
  const ctx = { home, config, store, clock, log, reasons, schema, hmac, env: envObj, ports: { fetchImpl: fetchImpl ?? ((...a) => globalThis.fetch(...a)) }, parts: {}, secrets: {} };
  ctx.parts.token = createToken(ctx);
  ctx.parts.lineClient = createLineClient(ctx);
  return { ctx, token: ctx.parts.token, env: envObj, errs, log };
}

function tokenIssues() {
  return sim.requests(channel.channelId).filter((r) => r.route === 'token' && r.status === 200).length;
}

function decode(part) {
  return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
}

async function allFiles(dir, out = []) {
  for (const name of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, name.name);
    if (name.isDirectory()) await allFiles(p, out);
    else out.push(p);
  }
  return out;
}

before(async () => {
  sim = createLineSim({ seed: 'token', clock: () => T0 });
  ({ origin } = await sim.start());
  channel = sim.createChannel();
  ({ kid } = sim.registerPublicKey(channel.channelId, { ...PAIR.publicKey.export({ format: 'jwk' }), alg: 'RS256', use: 'sig' }));
});

after(async () => {
  await sim.stop();
});

test('JWT の欄: ヘッダーは RS256・JWT・kid、中身は iss=sub=チャネル ID・aud・exp は 30 分 以内・token_exp は 30 日・署名が公開鍵で合う', async () => {
  const home = await mkHome();
  const { token } = await makeToken(home);
  const jwt = await token.buildAssertion();
  const [h, p, s] = jwt.split('.');
  assert.deepEqual(decode(h), { alg: 'RS256', typ: 'JWT', kid });
  const body = decode(p);
  const nowS = Math.floor(sim.now() / 1000);
  assert.equal(body.iss, channel.channelId);
  assert.equal(body.sub, channel.channelId);
  assert.equal(body.aud, 'https://api.line.me/');
  assert.ok(body.exp > nowS && body.exp - nowS <= 30 * 60, 'exp は 30 分 以内');
  assert.equal(body.token_exp, 30 * 24 * 60 * 60);
  assert.ok(rsaVerify('sha256', Buffer.from(`${h}.${p}`), PAIR.publicKey, Buffer.from(s, 'base64url')));
});

test('JWT を組めない: kid が無ければ config_invalid・秘密鍵が無ければ secret_missing', async () => {
  const noKid = await mkHome({ line: { channelId: channel.channelId, apiBase: origin } });
  await assert.rejects((await makeToken(noKid)).token.buildAssertion(), (e) => e.reason === 'config_invalid');
  const noKey = await mkHome({ withKey: false });
  await assert.rejects((await makeToken(noKey)).token.buildAssertion(), (e) => e.reason === 'secret_missing');
});

test('発行と控え: 1 回だけ発行し、控えは持ち主だけの権限・別の部品も控えを使う・残り 24 時間を切ったら出し直す', async () => {
  const home = await mkHome();
  const before = tokenIssues();
  const a = await makeToken(home);
  const first = await a.token.getAccessToken();
  assert.equal(await a.token.getAccessToken(), first);
  assert.equal(tokenIssues(), before + 1);
  const cache = JSON.parse(await readFile(join(home, CACHE_FILE), 'utf8'));
  assert.equal(cache.schema, 'aafc-token-cache/1');
  assert.equal(cache.keyId, kid);
  assert.equal(Date.parse(cache.expiresAt) - sim.now(), 30 * 24 * 3600 * 1000);
  if (process.platform !== 'win32') {
    assert.equal((await stat(join(home, CACHE_FILE))).mode & 0o777, 0o600);
    assert.equal((await stat(join(home, 'secrets'))).mode & 0o777, 0o700);
  }
  const b = await makeToken(home);
  assert.equal(await b.token.getAccessToken(), first);
  assert.equal(tokenIssues(), before + 1);
  const state = await b.token.cacheState();
  assert.deepEqual(state, { source: 'assertion', cached: true, expiresAt: cache.expiresAt });

  const justBefore = Date.parse(cache.expiresAt) - REFRESH_MARGIN_MS - 1000;
  b.env.AAFC_NOW = String(justBefore);
  assert.equal(await b.token.getAccessToken(), first);
  assert.equal(tokenIssues(), before + 1);

  const crossed = Date.parse(cache.expiresAt) - REFRESH_MARGIN_MS + 1000;
  b.env.AAFC_NOW = new Date(crossed).toISOString();
  const offset = crossed - sim.now();
  sim.advance(offset);
  const second = await b.token.getAccessToken();
  assert.notEqual(second, first);
  assert.equal(tokenIssues(), before + 2);
  const cache2 = JSON.parse(await readFile(join(home, CACHE_FILE), 'utf8'));
  assert.equal(Date.parse(cache2.issuedAt), crossed);
});

test('2 つの部品が同時に求めても、発行は錠の中の 1 回だけ', async () => {
  const home = await mkHome();
  const before = tokenIssues();
  const [x, y] = await Promise.all([makeToken(home), makeToken(home)]);
  const got = await Promise.all([x.token.getAccessToken(), y.token.getAccessToken(), x.token.getAccessToken()]);
  assert.equal(new Set(got).size, 1);
  assert.equal(tokenIssues(), before + 1);
});

test('発行の失敗は token_issue_failed(5xx・登録していない kid)で、控えを書かない', async () => {
  const home = await mkHome();
  sim.failNext({ route: 'token', status: 500 });
  const a = await makeToken(home);
  await assert.rejects(a.token.getAccessToken(), (e) => e.reason === 'token_issue_failed');
  const wrongKid = await mkHome({ line: { channelId: channel.channelId, assertionKid: 'f'.repeat(32), apiBase: origin } });
  const b = await makeToken(wrongKid);
  await assert.rejects(b.token.getAccessToken(), (e) => e.reason === 'token_issue_failed');
  const noKidHome = await mkHome({ line: { channelId: channel.channelId, apiBase: origin } });
  await assert.rejects((await makeToken(noKidHome)).token.getAccessToken(), (e) => e.reason === 'token_issue_failed' && String(e.detail).includes('config_invalid'));
  await assert.rejects(readFile(join(wrongKid, CACHE_FILE)), (e) => e.code === 'ENOENT');
});

test('秘密鍵が無い時だけ環境変数の token を使う・どちらも無ければ token_issue_failed', async () => {
  const noKey = await mkHome({ withKey: false });
  const a = await makeToken(noKey, { env: { [ENV_NAME]: FAKE_ENV_VALUE } });
  assert.equal(await a.token.getAccessToken(), FAKE_ENV_VALUE);
  assert.deepEqual(await a.token.cacheState(), { source: 'env', cached: false, expiresAt: null });
  const withKey = await mkHome();
  const b = await makeToken(withKey, { env: { [ENV_NAME]: FAKE_ENV_VALUE } });
  assert.notEqual(await b.token.getAccessToken(), FAKE_ENV_VALUE);
  const none = await makeToken(await mkHome({ withKey: false }));
  await assert.rejects(none.token.getAccessToken(), (e) => e.reason === 'token_issue_failed');
  assert.deepEqual(await none.token.cacheState(), { source: 'none', cached: false, expiresAt: null });
});

test('JWT・token・秘密鍵は log に伏せる値として登録され、出力と置き場の記録に出ない', async () => {
  const home = await mkHome();
  const a = await makeToken(home, { env: { [ENV_NAME]: FAKE_ENV_VALUE } });
  const jwt = await a.token.buildAssertion();
  const value = await a.token.getAccessToken();
  const line = a.log.redact(`a ${jwt} b ${value} c ${PEM} d ${FAKE_ENV_VALUE}`);
  for (const secret of [jwt, value, PEM.trim(), FAKE_ENV_VALUE]) assert.equal(line.includes(secret), false);
  a.log.diag('info', 'probe', { v: value });
  assert.equal(a.errs.join('').includes(value), false);
  for (const file of await allFiles(home)) {
    if (file.includes(join(home, 'secrets'))) continue;
    const text = await readFile(file, 'utf8');
    for (const secret of [jwt, value]) assert.equal(text.includes(secret), false, file);
  }
});
