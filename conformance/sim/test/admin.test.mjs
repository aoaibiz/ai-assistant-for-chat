// 管理の画面の代わり(チャネルの作成・シークレットの受け取り・Webhook の設定)と、Webhook の検証 API・制御の HTTP・失敗の注入。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLineSim, SimError, LIMITS } from '../line-sim.mjs';
import { startEnv, makeWorld, startReceiver, request, keyPair, publicJwk, text, LOCAL, FIXED_NOW } from './support.mjs';

const refused = (reason) => (e) => e instanceof SimError && e.reason === reason;

const control = (env, method, segs, body) => request(env.origin, method, ['_sim', ...segs], { body });

test('Webhook の宛先の設定(PUT)と読み出し(GET): 通る形と断られる形', async () => {
  const env = await startEnv({ receiver: false });
  try {
    const unset = await env.api('GET', ['v2', 'bot', 'channel', 'webhook', 'endpoint']);
    assert.equal(unset.status, 404);
    assert.equal(unset.body.message, 'Webhook endpoint not found');
    const put = (endpoint) => env.api('PUT', ['v2', 'bot', 'channel', 'webhook', 'endpoint'], { body: { endpoint } });
    const good = `${'https'}:${'//'}hooks.example.com/${['line', 'in'].join('/')}`;
    assert.equal((await put(good)).status, 200);
    const got = await env.api('GET', ['v2', 'bot', 'channel', 'webhook', 'endpoint']);
    assert.deepEqual(got.body, { endpoint: good, active: true });
    const scheme = (name) => name + ':' + '/' + '/';
    for (const bad of ['', 'not a url', scheme('ftp') + 'example.com', scheme('https') + 'x'.repeat(500), 123, null, undefined]) {
      const r = await put(bad);
      assert.equal(r.status, 400, String(bad).slice(0, 30));
      assert.equal(r.body.message, 'Invalid webhook endpoint URL');
    }
    assert.equal((await env.api('GET', ['v2', 'bot', 'channel', 'webhook', 'endpoint'])).body.endpoint, good, '断った後も元の値のまま');
    assert.equal((await env.api('PUT', ['v2', 'bot', 'channel', 'webhook', 'endpoint'], { raw: 'not json', headers: { 'content-type': 'application/json' } })).status, 400);
  } finally {
    await env.stop();
  }
});

test('Webhook の利用の切と、読み出しの active に反映される。HTTPS だけに絞る設定(allowHttpEndpoint false)', async () => {
  const env = await startEnv({ receiver: false, simOptions: { allowHttpEndpoint: false } });
  try {
    const http1 = `${'http'}:${'//'}${LOCAL}:9/x`;
    const r = await env.api('PUT', ['v2', 'bot', 'channel', 'webhook', 'endpoint'], { body: { endpoint: http1 } });
    assert.equal(r.status, 400, 'HTTP の宛先は断る');
    assert.throws(() => env.sim.setWebhookEndpoint(env.channel.channelId, http1), refused('invalid_endpoint'));
    env.sim.setWebhookEndpoint(env.channel.channelId, `${'https'}:${'//'}hooks.example.com/x`);
    env.sim.setWebhookUse(env.channel.channelId, false);
    assert.equal((await env.api('GET', ['v2', 'bot', 'channel', 'webhook', 'endpoint'])).body.active, false);
  } finally {
    await env.stop();
  }
});

test('Webhook の検証 API: OK・相手が 500・つながらない・時間切れ・宛先が無い・形の違う宛先', async () => {
  const env = await startEnv({ receiver: false, simOptions: { webhookTimeoutMs: 300 } });
  let hook = null;
  try {
    const test = (body = {}) => env.api('POST', ['v2', 'bot', 'channel', 'webhook', 'test'], { body });
    const none = await test();
    assert.equal(none.status, 404);
    hook = await startReceiver(env.sim, env.channel.channelId);
    env.sim.setWebhookEndpoint(env.channel.channelId, hook.url);
    const ok = await test();
    assert.equal(ok.status, 200);
    assert.deepEqual(Object.keys(ok.body).sort(), ['detail', 'reason', 'statusCode', 'success', 'timestamp']);
    assert.deepEqual([ok.body.success, ok.body.statusCode, ok.body.reason], [true, 200, 'OK']);
    assert.equal(typeof ok.body.timestamp, 'string');
    assert.equal(hook.last().signatureOk, true);
    assert.deepEqual(hook.last().body, { destination: env.channel.botUserId, events: [] });
    const other = await startReceiver(env.sim, env.channel.channelId, { status: 500 });
    const err = await test({ endpoint: other.url });
    assert.deepEqual([err.body.success, err.body.statusCode, err.body.reason], [false, 500, 'ERROR_STATUS_CODE']);
    await other.stop();
    const down = await test({ endpoint: other.url });
    assert.deepEqual([down.body.success, down.body.reason], [false, 'COULD_NOT_CONNECT']);
    const slow = await startReceiver(env.sim, env.channel.channelId, { hangMs: 1500 });
    const late = await test({ endpoint: slow.url });
    assert.deepEqual([late.body.success, late.body.reason], [false, 'REQUEST_TIMEOUT']);
    await slow.stop();
    assert.equal((await test({ endpoint: 'nope' })).status, 400);
    assert.equal(env.sim.eventLog(env.channel.channelId).length, 0, '検証は出来事に数えない');
  } finally {
    if (hook) await hook.stop();
    await env.stop();
  }
});

test('シークレットの受け取り: 作業用の置き場の中にだけ 0600 で書く・戻り値と記録に値を出さない・外へ出る指定は断る', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'line-sim-test-'));
  const sim = createLineSim({ seed: 'secret-1', workDir: dir, clock: () => FIXED_NOW });
  const { origin } = await sim.start();
  try {
    const ch = sim.createChannel();
    const secret = sim.channelSecret(ch.channelId);
    const out = sim.writeChannelSecretFile(ch.channelId, path.join('keys', 'channel-secret.txt'));
    assert.deepEqual(out, { file: 'keys/channel-secret.txt' });
    const full = path.join(dir, 'keys', 'channel-secret.txt');
    assert.equal(fs.readFileSync(full, 'utf8'), secret);
    if (process.platform !== 'win32') assert.equal(fs.statSync(full).mode & 0o777, 0o600);
    assert.equal(JSON.stringify(out).includes(secret), false);
    const viaHttp = await request(origin, 'POST', ['_sim', 'channels', ch.channelId, 'secret-file'], { body: { file: 'again.txt' } });
    assert.equal(viaHttp.status, 200);
    assert.equal(viaHttp.text.includes(secret), false);
    assert.equal(fs.readFileSync(path.join(dir, 'again.txt'), 'utf8'), secret);
    for (const bad of ['../outside.txt', path.join('a', '..', '..', 'outside.txt'), '.', '', path.resolve(os.tmpdir(), 'outside.txt'), 5]) {
      assert.throws(() => sim.writeChannelSecretFile(ch.channelId, bad), (e) => e instanceof SimError && ['path_outside_workdir', 'bad_argument'].includes(e.reason), String(bad));
    }
    assert.equal(fs.existsSync(path.join(os.tmpdir(), 'outside.txt')), false);
    for (const read of [sim.describeChannel(ch.channelId), sim.describeSim(), sim.requests(), sim.sent()]) assert.equal(JSON.stringify(read).includes(secret), false);
    const info = await request(origin, 'GET', ['_sim', 'channels', ch.channelId]);
    assert.equal(info.text.includes(secret), false);
  } finally {
    await sim.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('作業用の置き場を渡さなければ模擬が一時の置き場を作り、止めると消す。渡した置き場は消さない', async () => {
  const own = createLineSim({ seed: 's1' });
  await own.start();
  const made = own.ensureWorkDir();
  assert.equal(fs.existsSync(made), true);
  await own.stop();
  assert.equal(fs.existsSync(made), false);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'line-sim-test-'));
  const given = createLineSim({ seed: 's2', workDir: dir });
  await given.start();
  given.ensureWorkDir();
  await given.stop();
  assert.equal(fs.existsSync(dir), true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('返りの Date の見出しは模擬の時計(実の時刻ではない)', async () => {
  const env = await startEnv({ receiver: false });
  try {
    const res = await fetch(new URL('_sim/info', env.origin + '/'));
    assert.equal(Date.parse(res.headers.get('date')), Math.floor(env.sim.now() / 1000) * 1000);
    assert.equal(Date.parse(res.headers.get('date')), Math.floor(FIXED_NOW / 1000) * 1000);
    await res.arrayBuffer();
  } finally {
    await env.stop();
  }
});

test('チャネルの作成でシークレットを外から渡せる(32 字の 16 進だけ)。渡さなければ作る', () => {
  const sim = createLineSim({ seed: 'admin-2' });
  const given = 'ab'.repeat(16);
  const a = sim.createChannel({ secret: given });
  assert.equal(sim.channelSecret(a.channelId), given);
  const b = sim.createChannel({});
  assert.notEqual(sim.channelSecret(b.channelId), given);
  assert.match(sim.channelSecret(b.channelId), /^[0-9a-f]{32}$/);
  for (const bad of ['AB'.repeat(16), 'ab'.repeat(15), 'zz'.repeat(16), 123]) {
    assert.throws(() => sim.createChannel({ secret: bad }), refused('bad_argument'), String(bad));
  }
});

test('チャネルの管理: 2 つ作れて互いに別の ID・シークレット。上限の設定は形を検査する', () => {
  const sim = createLineSim({ seed: 'admin-1' });
  const a = sim.createChannel({ displayName: '甲' });
  const b = sim.createChannel({ displayName: '乙' });
  assert.notEqual(a.channelId, b.channelId);
  assert.notEqual(sim.channelSecret(a.channelId), sim.channelSecret(b.channelId));
  assert.equal(sim.describeChannel(a.channelId).displayName, '甲');
  assert.deepEqual(sim.describeChannel(a.channelId).quota, { type: 'limited', value: 200 });
  assert.equal(sim.describeChannel(a.channelId).useWebhook, false, 'Webhook の利用は既定で切(実機と同じ)');
  assert.equal(sim.describeChannel(a.channelId).allowJoinGroups, false, 'グループ参加の許可は既定で切(実機と同じ)');
  assert.throws(() => sim.setQuota(a.channelId, { type: 'limited' }), refused('bad_argument'));
  assert.throws(() => sim.setQuota(a.channelId, { type: 'limited', value: -1 }), refused('bad_argument'));
  assert.throws(() => sim.setQuota(a.channelId, { type: 'limited', value: 1.5 }), refused('bad_argument'));
  assert.throws(() => sim.setQuota(a.channelId, { type: 'free' }), refused('bad_argument'));
  assert.throws(() => sim.channelSecret('0000000000'), refused('unknown_channel'));
  assert.throws(() => sim.setWebhookUse('0000000000', true), refused('unknown_channel'));
  assert.deepEqual(sim.setQuota(a.channelId, { type: 'limited', value: 0 }), { type: 'limited', value: 0 });
});

test('制御の HTTP: 健康・情報・チャネルの作成と読み出し・世界を動かす・記録を読む(全部 JSON)', async () => {
  const env = await startEnv({ receiver: false });
  try {
    assert.deepEqual((await control(env, 'GET', ['health'])).body, { ok: true, alive: true });
    const info = await control(env, 'GET', ['info']);
    assert.equal(info.body.origin, env.origin);
    const made = await control(env, 'POST', ['channels'], { displayName: '丙', allowJoinGroups: true });
    assert.equal(made.status, 200);
    const id = made.body.channelId;
    assert.equal((await control(env, 'GET', ['channels', id])).body.allowJoinGroups, true);
    const user = (await control(env, 'POST', ['users'], { displayName: '丁' })).body.userId;
    const mate = (await control(env, 'POST', ['users'], { displayName: '戊' })).body.userId;
    const group = (await control(env, 'POST', ['groups'], { name: '会', members: [user, mate] })).body.chatId;
    assert.equal((await control(env, 'GET', ['chats', group])).body.members.length, 2);
    assert.equal((await control(env, 'POST', ['channels', id, 'invite-bot'], { chatId: group })).status, 200);
    assert.equal((await control(env, 'POST', ['say'], { chatId: group, userId: user, parts: [{ mention: 'bot' }, ' はい'] })).status, 200);
    assert.equal((await control(env, 'POST', ['channels', id, 'remove-bot'], { chatId: group })).status, 200);
    assert.equal((await control(env, 'PUT', ['channels', id, 'quota'], { type: 'limited', value: 5 })).body.value, 5);
    assert.equal((await control(env, 'PUT', ['channels', id, 'webhook-use'], { on: true })).body.useWebhook, true);
    assert.equal((await control(env, 'PUT', ['channels', id, 'allow-join-groups'], { on: false })).body.allowJoinGroups, false);
    assert.equal((await control(env, 'PUT', ['channels', id, 'api-availability'], { name: 'groupSummary', available: false })).status, 200);
    assert.equal((await control(env, 'GET', ['channels', id, 'events'])).body.events.length, 3);
    assert.deepEqual((await control(env, 'GET', ['channels', id, 'sent'])).body.sent, []);
    assert.equal((await control(env, 'GET', ['channels', id, 'usage'])).body.totalUsage, 0);
    assert.deepEqual((await control(env, 'GET', ['channels', id, 'requests'])).body.requests, []);
    assert.equal((await control(env, 'POST', ['advance'], { ms: 1000 })).status, 200);
    const jwk = publicJwk(keyPair(1));
    assert.match((await control(env, 'POST', ['channels', id, 'keys'], { jwk })).body.kid, /^[0-9a-f]{32}$/);
  } finally {
    await env.stop();
  }
});

test('制御の HTTP の断り: 理由の名前つき。知らない口は 404・JSON でない本文は 400・知らない相手は 404・制御の呼び出しは要求の記録に残さない', async () => {
  const env = await startEnv({ receiver: false });
  try {
    const before = env.sim.requests().length;
    const nope = await control(env, 'GET', ['nothing']);
    assert.equal(nope.status, 404);
    assert.equal(nope.body.error, 'unknown_route');
    const badJson = await request(env.origin, 'POST', ['_sim', 'users'], { raw: '{oops', headers: { 'content-type': 'application/json' } });
    assert.equal(badJson.status, 400);
    assert.equal(badJson.body.error, 'bad_argument');
    const arr = await request(env.origin, 'POST', ['_sim', 'users'], { raw: '[1]' });
    assert.equal(arr.status, 400);
    const ch = await control(env, 'GET', ['channels', '0000000000']);
    assert.equal(ch.status, 404);
    assert.equal(ch.body.error, 'unknown_channel');
    const join = await control(env, 'POST', ['channels', env.channel.channelId, 'invite-bot'], { chatId: 'x' });
    assert.equal(join.status, 404);
    env.sim.setAllowJoinGroups(env.channel.channelId, false);
    const w = makeWorld(env);
    const refusal = await control(env, 'POST', ['channels', env.channel.channelId, 'invite-bot'], { chatId: w.group });
    assert.equal(refusal.status, 409);
    assert.equal(refusal.body.error, 'join_not_allowed');
    assert.equal(env.sim.requests().length, before);
  } finally {
    await env.stop();
  }
});

test('失敗の注入: 経路・状態・回数・遅れを指定でき、clearFailures で消える。形の違う指定は断る', async () => {
  const env = await startEnv({ receiver: false });
  try {
    const w = makeWorld(env);
    await env.sim.inviteBot(w.channelId, w.group);
    env.sim.failNext({ route: 'quota', status: 429, times: 2 });
    const probe = () => env.api('GET', ['v2', 'bot', 'message', 'quota']);
    assert.equal((await probe()).status, 429);
    assert.equal((await probe()).status, 429);
    assert.equal((await probe()).status, 200);
    env.sim.failNext({ route: 'botInfo', status: 503, times: 5 });
    env.sim.clearFailures();
    assert.equal((await env.api('GET', ['v2', 'bot', 'info'])).status, 200);
    env.sim.failNext({ route: 'botInfo', status: 500, hangMs: 150 });
    const t0 = Date.now();
    assert.equal((await env.api('GET', ['v2', 'bot', 'info'])).status, 500);
    assert.ok(Date.now() - t0 >= 140, '遅れてから失敗を返す');
    assert.throws(() => env.sim.failNext({}), refused('bad_argument'));
    assert.throws(() => env.sim.failNext({ route: '' }), refused('bad_argument'));
    const viaHttp = await control(env, 'POST', ['fail-next'], { route: 'quota', status: 502 });
    assert.equal(viaHttp.status, 200);
    assert.equal((await probe()).status, 502);
    assert.equal((await control(env, 'POST', ['clear-failures'])).status, 200);
  } finally {
    await env.stop();
  }
});

test('API の本文: 大きすぎる本文は 413・JSON でない本文は 400・Content-Type が JSON でなければ 400', async () => {
  const env = await startEnv({ receiver: false });
  try {
    const w = makeWorld(env);
    await env.sim.inviteBot(w.channelId, w.group);
    const big = await env.api('POST', ['v2', 'bot', 'message', 'push'], { raw: JSON.stringify({ to: w.group, messages: [text('x'.repeat(2 * 1024 * 1024 + 10))] }), headers: { 'content-type': 'application/json' } });
    assert.equal(big.status, 413);
    const bad = await env.api('POST', ['v2', 'bot', 'message', 'push'], { raw: '{', headers: { 'content-type': 'application/json' } });
    assert.equal(bad.status, 400);
    const plain = await env.api('POST', ['v2', 'bot', 'message', 'push'], { raw: JSON.stringify({ to: w.group, messages: [text('ok')] }), headers: { 'content-type': 'text/plain' } });
    assert.equal(plain.status, 400, 'Content-Type が JSON でなければ断る');
    const ok = await env.api('POST', ['v2', 'bot', 'message', 'push'], { raw: JSON.stringify({ to: w.group, messages: [text('ok')] }), headers: { 'content-type': 'application/json; charset=utf-8' } });
    assert.equal(ok.status, 200);
  } finally {
    await env.stop();
  }
});

test('出す定数: 返信の窓・再送の鍵の保持・token の上限などが公式の値で、書き換えられない', () => {
  assert.deepEqual({ ...LIMITS }, {
    replyWindowMs: 60000,
    retryKeyKeepMs: 86400000,
    jwtLifetimeMaxS: 1800,
    tokenLifetimeMaxS: 2592000,
    tokensPerChannelMax: 30,
    textMax: 5000,
    messagesMax: 5,
    mentionsMax: 20,
  });
  assert.throws(() => {
    'use strict';
    LIMITS.messagesMax = 6;
  });
});

test('止めた後は つながらない。止めるのは何度でも安全', async () => {
  const sim = createLineSim({ seed: 'stop-1' });
  const { origin } = await sim.start();
  await assert.rejects(sim.start(), refused('already_started'));
  assert.equal((await request(origin, 'GET', ['_sim', 'health'])).status, 200);
  await sim.stop();
  await sim.stop();
  await assert.rejects(request(origin, 'GET', ['_sim', 'health']));
  assert.equal(sim.origin, null);
});
