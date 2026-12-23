// 組み立て(parts/app.mjs)の試験。部品は作り物の工場で差し替え、置き場は試験用の物を使う。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../lib/cli.mjs';
import { PART_DEFS, createApp, useDefaultOverrides } from '../lib/parts/app.mjs';

const START_ISO = '2030-01-12T03:15:00.000Z';
const FAKE_BRIDGE_SECRET = ['bridge', 'fake', 'value', 'J'.repeat(12)].join('-');
const FAKE_ENV_TOKEN = ['env', 'token', 'fake', 'M'.repeat(14)].join('_');
const ORDER = ['mention', 'piggyback', 'lineClient', 'token', 'ledger', 'context', 'access', 'people', 'handoff', 'delivery', 'intake', 'bridgeClient'];

function sink() {
  const chunks = [];
  return { write: (s) => chunks.push(String(s)), text: () => chunks.join('') };
}

async function until(fn, ms = 10000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) assert.fail('時間内に条件が満ちなかった');
    await new Promise((r) => setTimeout(r, 5));
  }
}

async function newHome(t, { config = {}, removeKey = false, removeBridge = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'aafc-app-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const home = join(root, 'home');
  const env = { AAFC_HOME: home };
  const init = await main(['init', '--test'], { env, stdout: sink(), stderr: sink() });
  assert.equal(init, 0);
  const cfg = JSON.parse(await readFile(join(home, 'config.json'), 'utf8'));
  cfg.bridge.url = 'wss://bridge.example.com/bridge';
  cfg.line.channelId = '1234567890';
  cfg.line.assertionKid = 'kid-2030';
  for (const [k, v] of Object.entries(config)) cfg[k] = v;
  await writeFile(join(home, 'config.json'), JSON.stringify(cfg, null, 2));
  await writeFile(join(home, 'secrets', 'bridge-shared-secret'), `${FAKE_BRIDGE_SECRET}\n`, { mode: 0o600 });
  if (removeKey) await rm(join(home, 'secrets', 'assertion-private-key.pem'));
  if (removeBridge) await rm(join(home, 'secrets', 'bridge-shared-secret'));
  return { home, root };
}

function fakeFactories(rec, opts = {}) {
  const out = {};
  for (const def of PART_DEFS) {
    out[def.name] = (ctx) => {
      rec.order.push(def.name);
      rec.ctx[def.name] = ctx;
      rec.partsAtBuild[def.name] = Object.keys(ctx.parts);
      if (opts.failBuild === def.name) throw new Error('build failed');
      switch (def.name) {
        case 'bridgeClient':
          rec.onDeliver = ctx.onDeliver;
          rec.onState = ctx.onState;
          return {
            async start() {
              rec.calls.push('bridge.start');
              if (opts.failBridgeStart) throw ctx.reasons.ReasonError ? new ctx.reasons.ReasonError('bridge_unreachable') : new Error('x');
              rec.bridge = { state: 'connected', since: START_ISO, lastAuthOkAt: START_ISO, lastError: null, reconnects: 0 };
              ctx.onState('connected');
            },
            async stop() {
              rec.calls.push('bridge.stop');
              rec.bridge = { ...rec.bridge, state: 'stopped' };
            },
            async state() {
              return rec.bridge;
            },
          };
        case 'intake':
          return {
            async handleEnvelope(envelope) {
              rec.envelopes.push(envelope);
              if (opts.intakeThrows) throw Object.assign(new Error('boom'), { detail: FAKE_BRIDGE_SECRET });
              return { ack: opts.ack ?? true, reason: null, results: [] };
            },
          };
        case 'handoff':
          return {
            async start() {
              rec.calls.push('handoff.start');
              if (opts.failHandoffStart) throw new Error('handoff failed');
            },
            async stop() {
              rec.calls.push('handoff.stop');
            },
          };
        case 'ledger':
          return {
            async reconcile() {
              rec.calls.push('ledger.reconcile');
              if (opts.reconcileThrows) throw new Error('reconcile failed');
            },
          };
        case 'delivery':
          return {
            async sweep() {
              rec.calls.push('delivery.sweep');
              rec.sweeps += 1;
            },
          };
        default:
          return {};
      }
    };
  }
  return out;
}

function newRec() {
  return { order: [], ctx: {}, partsAtBuild: {}, calls: [], envelopes: [], sweeps: 0, bridge: { state: 'connecting', since: START_ISO, lastAuthOkAt: null, lastError: null, reconnects: 0 } };
}

function testEnv(home, extra = {}) {
  return { AAFC_HOME: home, AAFC_TEST_MODE: '1', AAFC_NOW: START_ISO, ...extra };
}

async function startApp(t, home, rec, { env = testEnv(home), opts = {}, extra = {} } = {}) {
  const stderr = sink();
  const app = createApp(home, { env, factories: fakeFactories(rec, opts), stderr, tickMs: 5, ...extra });
  t.after(() => app.stop().catch(() => {}));
  return { svc: app, env, stderr };
}

test('工場は決まった順に呼ばれ、工場の中では ctx.parts がまだ空', async (t) => {
  const { home } = await newHome(t);
  const rec = newRec();
  const { svc: app } = await startApp(t, home, rec);
  await app.start();
  assert.deepEqual(rec.order, ORDER);
  assert.deepEqual(PART_DEFS.map((d) => d.name), ORDER);
  for (const name of ORDER) assert.deepEqual(rec.partsAtBuild[name], ORDER.slice(0, ORDER.indexOf(name)), name);
  assert.deepEqual(Object.keys(app.parts), ORDER);
  assert.equal(rec.ctx.intake.parts, app.parts);
});

test('橋の鍵は intake と bridgeClient だけに渡り、秘密鍵は誰にも渡らない', async (t) => {
  const { home } = await newHome(t);
  const rec = newRec();
  const { svc: app } = await startApp(t, home, rec);
  await app.start();
  for (const name of ORDER) {
    const secrets = rec.ctx[name].secrets;
    if (name === 'intake' || name === 'bridgeClient') assert.deepEqual(secrets, { bridge: FAKE_BRIDGE_SECRET });
    else assert.deepEqual(secrets, {}, name);
  }
  assert.ok(!JSON.stringify(Object.values(rec.ctx).map((c) => c.secrets)).includes('PRIVATE KEY'));
  assert.equal(typeof rec.ctx.bridgeClient.onDeliver, 'function');
  assert.equal(rec.ctx.intake.onDeliver, undefined);
});

test('ctx の芯: config は凍結・home と芯の道具が揃っている', async (t) => {
  const { home } = await newHome(t, { config: { style: { direct: 'formal', group: 'formal' } } });
  const rec = newRec();
  const { svc: app } = await startApp(t, home, rec);
  await app.start();
  const ctx = rec.ctx.access;
  assert.equal(ctx.home, home);
  assert.ok(Object.isFrozen(ctx.config) && Object.isFrozen(ctx.config.line));
  assert.equal(ctx.config.style.direct, 'formal');
  assert.equal(ctx.config.line.apiBase, 'https://api.line.me');
  for (const key of ['store', 'clock', 'log', 'reasons', 'schema', 'hmac', 'ports', 'parts']) assert.ok(ctx[key], key);
  for (const key of ['fetchImpl', 'WebSocketImpl', 'spawnImpl']) assert.equal(typeof ctx.ports[key], 'function', key);
});

test('起動の順: 錠 → 控えの突き合わせ → handoff → 橋。状態の記録が出来る', async (t) => {
  const { home } = await newHome(t);
  const rec = newRec();
  const { svc: app, env } = await startApp(t, home, rec);
  await app.start();
  assert.deepEqual(rec.calls.slice(0, 3), ['ledger.reconcile', 'handoff.start', 'bridge.start']);
  assert.ok(existsSync(join(home, 'state', 'locks', 'run.lock')));
  const status = JSON.parse(await readFile(join(home, 'state', 'status.json'), 'utf8'));
  assert.equal(status.schema, 'aafc-status/1');
  assert.equal(status.pid, process.pid);
  assert.equal(status.startedAt, START_ISO);
  assert.equal(status.stoppedAt, null);
  assert.equal(status.bridge.state, 'connected');
  assert.ok(env.AAFC_NOW);
});

test('2 つ目の常駐は already_running。1 つ目は無傷で、止めた後なら起動できる', async (t) => {
  const { home } = await newHome(t);
  const recA = newRec();
  const recB = newRec();
  const a = await startApp(t, home, recA);
  const b = await startApp(t, home, recB);
  await a.svc.start();
  await assert.rejects(b.svc.start(), (err) => err.reason === 'already_running');
  assert.deepEqual(recB.calls, [], '2 つ目は部品の起動まで進まない');
  const status = JSON.parse(await readFile(join(home, 'state', 'status.json'), 'utf8'));
  assert.equal(status.stoppedAt, null);
  assert.ok(existsSync(join(home, 'state', 'locks', 'run.lock')));
  await a.svc.stop();
  assert.ok(!existsSync(join(home, 'state', 'locks', 'run.lock')));
  const c = await startApp(t, home, newRec());
  await c.svc.start();
  await c.svc.stop();
});

test('同じ app に start を 2 回 続けて呼んでも 1 回だけ起動する', async (t) => {
  const { home } = await newHome(t);
  const rec = newRec();
  const { svc: app } = await startApp(t, home, rec);
  await Promise.all([app.start(), app.start()]);
  assert.equal(rec.calls.filter((c) => c === 'bridge.start').length, 1);
  await app.start();
  assert.equal(rec.calls.filter((c) => c === 'bridge.start').length, 1);
});

test('止める: 予約と待ちの数を返し、部品を止め、stoppedAt を書き、錠を外す。2 回目も同じ答え', async (t) => {
  const { home } = await newHome(t);
  const rec = newRec();
  const { svc: app } = await startApp(t, home, rec);
  await app.start();
  await mkdir(join(home, 'state', 'push-ledger'), { recursive: true });
  const ledger = { schema: 'aafc-push-ledger/1', month: '2030-01', used: 3, reserved: [{ id: 'o-20300112-031500-aaaaaa', recipients: 1 }, { id: 'o-20300112-031501-bbbbbb', recipients: 2 }] };
  await writeFile(join(home, 'state', 'push-ledger', '2030-01.json'), JSON.stringify(ledger));
  const rows = [
    { id: 'q-20300112-031500-aaaaaa', status: 'waiting', text: 'a' },
    { id: 'q-20300112-031500-aaaaaa', status: 'sent', text: 'a' },
    { id: 'q-20300112-031501-bbbbbb', status: 'waiting', text: 'b' },
    { id: 'q-20300112-031502-cccccc', status: 'waiting', text: 'c' },
  ];
  await writeFile(join(home, 'state', 'piggyback.jsonl'), `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);
  const flushed = await app.stop();
  assert.deepEqual(flushed, { reservations: 2, waiting: 2 });
  assert.deepEqual(rec.calls.slice(-2), ['bridge.stop', 'handoff.stop']);
  const status = JSON.parse(await readFile(join(home, 'state', 'status.json'), 'utf8'));
  assert.equal(status.stoppedAt, START_ISO);
  assert.equal(status.bridge.state, 'stopped');
  assert.ok(!existsSync(join(home, 'state', 'locks', 'run.lock')));
  assert.deepEqual(await app.stop(), { reservations: 2, waiting: 2 });
  assert.equal(rec.calls.filter((c) => c === 'bridge.stop').length, 1);
});

test('起動していない app の stop は 0 と 0 で、何も書かない', async (t) => {
  const { home } = await newHome(t);
  const { svc: app } = await startApp(t, home, newRec());
  assert.deepEqual(await app.stop(), { reservations: 0, waiting: 0 });
  assert.ok(!existsSync(join(home, 'state', 'status.json')));
});

test('設定が足りなければ config_invalid。錠も状態の記録も残さない', async (t) => {
  const { home } = await newHome(t);
  const cfg = JSON.parse(await readFile(join(home, 'config.json'), 'utf8'));
  cfg.line.channelId = null;
  await writeFile(join(home, 'config.json'), JSON.stringify(cfg));
  const rec = newRec();
  const { svc: app } = await startApp(t, home, rec);
  await assert.rejects(app.start(), (err) => err.reason === 'config_invalid');
  assert.deepEqual(rec.order, []);
  assert.ok(!existsSync(join(home, 'state', 'locks', 'run.lock')));
  assert.ok(!existsSync(join(home, 'state', 'status.json')));
});

test('橋の鍵が無い・秘密鍵が無い時は secret_missing。環境の token が在れば秘密鍵は要らない', async (t) => {
  const a = await newHome(t, { removeBridge: true });
  const x = await startApp(t, a.home, newRec());
  await assert.rejects(x.svc.start(), (err) => err.reason === 'secret_missing');

  const b = await newHome(t, { removeKey: true });
  const y = await startApp(t, b.home, newRec());
  await assert.rejects(y.svc.start(), (err) => err.reason === 'secret_missing');
  assert.ok(!existsSync(join(b.home, 'state', 'locks', 'run.lock')));

  const rec = newRec();
  const z = await startApp(t, b.home, rec, { env: testEnv(b.home, { LINE_CHANNEL_ACCESS_TOKEN: FAKE_ENV_TOKEN }) });
  await z.svc.start();
  assert.ok(rec.calls.includes('bridge.start'));
  assert.equal(z.svc.ctx.log.redact(`x ${FAKE_ENV_TOKEN} y`).includes(FAKE_ENV_TOKEN), false);
});

test('部品のファイルが無ければ internal_error(part_missing)で、錠を外す', async (t) => {
  const { home, root } = await newHome(t);
  const empty = join(root, 'no-parts');
  await mkdir(empty);
  const app = createApp(home, { env: testEnv(home), partsDir: empty, stderr: sink() });
  t.after(() => app.stop().catch(() => {}));
  await assert.rejects(app.start(), (err) => err.reason === 'internal_error' && /part_missing mention\.mjs/.test(err.detail));
  assert.ok(!existsSync(join(home, 'state', 'locks', 'run.lock')));
});

test('部品の工場が落ちたら起動を止める。理由の語は出し、錠は外れる', async (t) => {
  const { home } = await newHome(t);
  const rec = newRec();
  const { svc: app } = await startApp(t, home, rec, { opts: { failBuild: 'access' } });
  await assert.rejects(app.start(), (err) => err.reason === 'internal_error');
  assert.ok(!existsSync(join(home, 'state', 'locks', 'run.lock')));
});

test('控えの突き合わせが落ちても起動する。handoff が落ちたら橋は起こさず、錠と状態を片付ける', async (t) => {
  const { home } = await newHome(t);
  const rec = newRec();
  const { svc: app, stderr } = await startApp(t, home, rec, { opts: { reconcileThrows: true } });
  await app.start();
  assert.ok(rec.calls.includes('bridge.start'));
  assert.match(stderr.text(), /ledger reconcile failed/);
  await app.stop();

  const rec2 = newRec();
  const b = await startApp(t, home, rec2, { opts: { failHandoffStart: true } });
  await assert.rejects(b.svc.start(), (err) => err.reason === 'internal_error');
  assert.ok(!rec2.calls.includes('bridge.start'));
  assert.ok(rec2.calls.includes('handoff.stop'));
  assert.ok(!existsSync(join(home, 'state', 'locks', 'run.lock')));
  const status = JSON.parse(await readFile(join(home, 'state', 'status.json'), 'utf8'));
  assert.ok(status.stoppedAt);
});

test('橋が落ちた時は先に起こした handoff を止めて錠を外す', async (t) => {
  const { home } = await newHome(t);
  const rec = newRec();
  const { svc: app } = await startApp(t, home, rec, { opts: { failBridgeStart: true } });
  await assert.rejects(app.start(), (err) => err.reason === 'bridge_unreachable');
  assert.ok(rec.calls.includes('handoff.stop'));
  assert.ok(!existsSync(join(home, 'state', 'locks', 'run.lock')));
});

test('橋から届いた封筒は intake に渡り、ack は intake の答えのまま。投げられたら false', async (t) => {
  const { home } = await newHome(t);
  const rec = newRec();
  const { svc: app, stderr } = await startApp(t, home, rec);
  await app.start();
  assert.equal(await rec.onDeliver({ body: '{"events":[]}', signature: 'sig-1' }), true);
  assert.deepEqual(rec.envelopes, [{ body: '{"events":[]}', signature: 'sig-1' }]);
  await app.stop();

  const rec2 = newRec();
  const b = await startApp(t, home, rec2, { opts: { ack: false } });
  await b.svc.start();
  assert.equal(await rec2.onDeliver({ body: 'x', signature: 'y' }), false);
  await b.svc.stop();

  const rec3 = newRec();
  const c = await startApp(t, home, rec3, { opts: { intakeThrows: true } });
  await c.svc.start();
  assert.equal(await rec3.onDeliver({ body: 'x', signature: 'y' }), false);
  assert.equal(c.stderr.text().includes(FAKE_BRIDGE_SECRET), false, '例外の詳細に橋の鍵が在っても出ない');
  assert.equal(stderr.text().includes(FAKE_BRIDGE_SECRET), false);
});

test('橋の状態の変化は聞き手に届き、状態の記録に写る', async (t) => {
  const { home } = await newHome(t);
  const rec = newRec();
  const { svc: app } = await startApp(t, home, rec);
  const seen = [];
  const off = app.onBridgeState((s) => seen.push(s));
  await app.start();
  assert.deepEqual(seen, ['connected']);
  rec.bridge = { ...rec.bridge, state: 'waiting', lastError: 'bridge_unreachable' };
  rec.onState('waiting');
  await until(async () => JSON.parse(await readFile(join(home, 'state', 'status.json'), 'utf8')).bridge.state === 'waiting');
  const status = JSON.parse(await readFile(join(home, 'state', 'status.json'), 'utf8'));
  assert.equal(status.bridge.lastError, 'bridge_unreachable');
  off();
  rec.onState('connected');
  assert.deepEqual(seen, ['connected', 'waiting']);
  await app.stop();
});

test('見回りは 1 分ごと(起動の直後には流さない)。状態の記録は 30 秒ごとに書き直す', async (t) => {
  const { home } = await newHome(t);
  const rec = newRec();
  const { svc: app, env } = await startApp(t, home, rec);
  await app.start();
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(rec.sweeps, 0);
  env.AAFC_NOW = '2030-01-12T03:15:31.000Z';
  await until(async () => JSON.parse(await readFile(join(home, 'state', 'status.json'), 'utf8')).updatedAt === '2030-01-12T03:15:31.000Z');
  assert.equal(rec.sweeps, 0, '30 秒では見回りは流れない');
  env.AAFC_NOW = '2030-01-12T03:16:01.000Z';
  await until(() => rec.sweeps === 1);
  env.AAFC_NOW = '2030-01-12T03:17:02.000Z';
  await until(() => rec.sweeps === 2);
  await app.stop();
  const after = rec.sweeps;
  env.AAFC_NOW = '2030-01-12T03:20:00.000Z';
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(rec.sweeps, after, '止めた後は流れない');
});

test('状態の記録が書けなかった時は、30 秒を待たずに次の刻みで書き直す', async (t) => {
  const { home } = await newHome(t);
  const rec = newRec();
  const { svc: app, env, stderr } = await startApp(t, home, rec);
  await app.start();
  const statusFile = join(home, 'state', 'status.json');
  // 状態の記録の置き場を dir にして、置き換えを失敗させる。
  await rm(statusFile, { force: true });
  await mkdir(join(statusFile, 'block'), { recursive: true });
  env.AAFC_NOW = '2030-01-12T03:15:31.000Z';
  await until(() => stderr.text().includes('status write failed'));
  await rm(statusFile, { recursive: true, force: true });
  await until(async () => {
    const text = await readFile(statusFile, 'utf8').catch(() => null);
    return text !== null && JSON.parse(text).updatedAt === '2030-01-12T03:15:31.000Z';
  }, 3000);
  await app.stop();
});

test('試験の時刻(AAFC_NOW)が止まっていても、経った時間が 1 分を越えれば見回りが流れる', async (t) => {
  const { home } = await newHome(t);
  const rec = newRec();
  let mono = 1000;
  const { svc: app } = await startApp(t, home, rec, { extra: { monotonicNow: () => mono } });
  await app.start();
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(rec.sweeps, 0, '起動の直後には流さない');
  mono += 30000;
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(rec.sweeps, 0, '30 秒では流れない');
  mono += 30001;
  await until(() => rec.sweeps === 1);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(rec.sweeps, 1, '1 分に 1 回');
  await app.stop();
});

test('見回りが落ちても常駐は続き、記録には理由の語だけが出る', async (t) => {
  const { home } = await newHome(t);
  const rec = newRec();
  const { svc: app, env, stderr } = await startApp(t, home, rec);
  await app.start();
  app.parts.delivery.sweep = async () => {
    throw Object.assign(new Error(FAKE_BRIDGE_SECRET), { reason: 'store_error', detail: FAKE_BRIDGE_SECRET });
  };
  env.AAFC_NOW = '2030-01-12T03:16:30.000Z';
  await until(() => /sweep failed/.test(stderr.text()));
  assert.equal(stderr.text().includes(FAKE_BRIDGE_SECRET), false);
  env.AAFC_NOW = '2030-01-12T03:18:30.000Z';
  await until(() => /sweep failed/.test(stderr.text()) && stderr.text().split('sweep failed').length > 2);
  assert.ok(existsSync(join(home, 'state', 'locks', 'run.lock')));
});

test('登録した値は log が伏せる。橋の鍵と、環境の token', async (t) => {
  const { home } = await newHome(t);
  const rec = newRec();
  const { svc: app } = await startApp(t, home, rec, { env: testEnv(home, { LINE_CHANNEL_ACCESS_TOKEN: FAKE_ENV_TOKEN }) });
  await app.start();
  const text = app.ctx.log.redact(`a ${FAKE_BRIDGE_SECRET} b ${FAKE_ENV_TOKEN} c`);
  assert.equal(text.includes(FAKE_BRIDGE_SECRET), false);
  assert.equal(text.includes(FAKE_ENV_TOKEN), false);
});

test('assemble(lenient)は足りない物があっても作れた分だけ返し、起動しない', async (t) => {
  const { home, root } = await newHome(t, { removeBridge: true });
  const app = createApp(home, { env: testEnv(home), partsDir: join(root, 'none'), stderr: sink() });
  const ctx = await app.assemble({ lenient: true });
  assert.equal(ctx.home, home);
  assert.deepEqual(Object.keys(ctx.parts), []);
  assert.ok(!existsSync(join(home, 'state', 'locks', 'run.lock')));
  assert.ok(!existsSync(join(home, 'state', 'status.json')));
});

test('命令の側から差し替える口 useDefaultOverrides は戻せる', async (t) => {
  const { home } = await newHome(t);
  const rec = newRec();
  const restore = useDefaultOverrides({ factories: fakeFactories(rec), tickMs: 5 });
  const app = createApp(home, { env: testEnv(home), stderr: sink() });
  t.after(() => app.stop().catch(() => {}));
  await app.start();
  assert.deepEqual(rec.order, ORDER);
  await app.stop();
  restore();
  const plain = createApp(home, { env: testEnv(home), partsDir: join(home, 'none'), stderr: sink() });
  await assert.rejects(plain.start(), (err) => err.reason === 'internal_error');
});

test('置き場の中は絶対 path を漏らさない: 状態の記録に home の path が入らない', async (t) => {
  const { home } = await newHome(t);
  const { svc: app } = await startApp(t, home, newRec());
  await app.start();
  await app.stop();
  const text = await readFile(join(home, 'state', 'status.json'), 'utf8');
  assert.equal(text.includes(home), false);
  const names = await readdir(join(home, 'state'));
  assert.ok(names.includes('status.json'));
});
