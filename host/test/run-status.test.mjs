// 命令 run と status の試験。部品は作り物の工場で差し替え、止める合図は AbortController で出す。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../lib/cli.mjs';
import { PART_DEFS, useDefaultOverrides } from '../lib/parts/app.mjs';

const T0 = '2030-01-12T03:15:00.000Z';
const T0_MS = Date.parse(T0);
const OWNER = 'U' + 'a'.repeat(32);
const GROUP = 'C' + 'b'.repeat(32);
const FAKE_BRIDGE = ['fake', 'bridge', 'value', 'Q'.repeat(12)].join('-');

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

async function newHome(t, { patch } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'aafc-run-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const home = join(root, 'home');
  const emptyParts = join(root, 'no-parts');
  await mkdir(emptyParts);
  const env = { AAFC_HOME: home, AAFC_TEST_MODE: '1', AAFC_NOW: T0 };
  assert.equal(await main(['init', '--test'], { env, stdout: sink(), stderr: sink() }), 0);
  const cfg = JSON.parse(await readFile(join(home, 'config.json'), 'utf8'));
  cfg.bridge.url = 'wss://bridge.example.com/bridge';
  cfg.line.channelId = '1234567890';
  cfg.line.assertionKid = 'kid-2030';
  if (patch) patch(cfg);
  await writeFile(join(home, 'config.json'), JSON.stringify(cfg, null, 2));
  await writeFile(join(home, 'secrets', 'bridge-shared-secret'), `${FAKE_BRIDGE}\n`, { mode: 0o600 });
  return { root, home, env, emptyParts };
}

function fakeFactories(rec, opts = {}) {
  const out = {};
  for (const def of PART_DEFS) {
    out[def.name] = (ctx) => {
      if (def.name === 'bridgeClient') {
        return {
          async start() {
            rec.calls.push('bridge.start');
            for (const s of opts.states ?? ['connecting', 'connected']) {
              rec.bridge = { state: s, since: T0, lastAuthOkAt: s === 'connected' ? T0 : null, lastError: null, reconnects: 0 };
              ctx.onState(s);
            }
          },
          async stop() {
            rec.calls.push('bridge.stop');
          },
          async state() {
            return rec.bridge;
          },
        };
      }
      if (def.name === 'handoff') {
        return {
          async start() {
            rec.calls.push('handoff.start');
          },
          async stop() {
            rec.calls.push('handoff.stop');
          },
        };
      }
      if (def.name === 'ledger') return { async reconcile() { rec.calls.push('ledger.reconcile'); } };
      if (def.name === 'delivery') return { async sweep() { rec.calls.push('delivery.sweep'); } };
      return {};
    };
  }
  return out;
}

const newRec = () => ({ calls: [], bridge: { state: 'connecting', since: T0, lastAuthOkAt: null, lastError: null, reconnects: 0 } });

// run を流す。止める合図は stop() で出す。
function startRun(h, argv, rec, opts = {}, extraEnv = {}) {
  const restore = useDefaultOverrides({ partsDir: h.emptyParts, factories: fakeFactories(rec, opts), tickMs: 5 });
  const stdout = sink();
  const stderr = sink();
  const controller = new AbortController();
  const done = main(['run', ...argv], { env: { ...h.env, ...extraEnv }, stdout, stderr, signal: controller.signal }).finally(restore);
  return { done, stdout, stderr, stop: () => controller.abort(), controller };
}

async function cli(h, argv, extraEnv = {}) {
  const stdout = sink();
  const stderr = sink();
  const code = await main(argv, { env: { ...h.env, ...extraEnv }, stdout, stderr });
  const out = stdout.text();
  const err = stderr.text();
  return { code, out, err, json: argv.includes('--json') ? JSON.parse(out.trim().split('\n').at(-1)) : null };
}

async function fingerprint(dir) {
  const out = [];
  async function walk(d, rel) {
    for (const name of (await readdir(d)).sort()) {
      const abs = join(d, name);
      const st = await stat(abs);
      const r = rel ? `${rel}/${name}` : name;
      if (st.isDirectory()) {
        out.push(`d ${r}`);
        await walk(abs, r);
      } else {
        out.push(`f ${r} ${st.mtimeMs} ${createHash('sha256').update(await readFile(abs)).digest('hex')}`);
      }
    }
  }
  await walk(dir, '');
  return out.join('\n');
}

async function seedStateForStop(home) {
  await mkdir(join(home, 'state', 'push-ledger'), { recursive: true });
  const entry = (n) => ({ key: `0000000${n}-0000-4000-8000-00000000000${n}`, at: T0, to: OWNER, kind: 'answer', recipients: 1 });
  const ledger = { schema: 'aafc-push-ledger/1', month: '2030-01', quota: { type: 'limited', value: 200, fetchedAt: T0 }, selfCap: 180, used: 3, reserved: [entry(1), entry(2)], lineUsage: { totalUsage: 3, fetchedAt: T0 }, capReached: false, entries: [] };
  await writeFile(join(home, 'state', 'push-ledger', '2030-01.json'), JSON.stringify(ledger));
  const rows = [
    { id: 'q-20300112-031500-aaaaaa', to: OWNER, kind: 'answer', text: 'a', mentions: null, priority: 'normal', status: 'waiting', queuedAt: T0, sentAt: null },
  ];
  await writeFile(join(home, 'state', 'piggyback.jsonl'), `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);
}

test('run --json: started → bridge → stopped(flushed)。1 行に 1 つの JSON で、止める合図で 0', async (t) => {
  const h = await newHome(t);
  await seedStateForStop(h.home);
  const run = startRun(h, ['--json'], newRec());
  await until(() => run.stdout.text().includes('"connected"'));
  assert.ok(existsSync(join(h.home, 'state', 'locks', 'run.lock')));
  run.stop();
  assert.equal(await run.done, 0, run.stderr.text());
  const events = run.stdout.text().trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(events[0], { ok: true, command: 'run', event: 'started' });
  assert.deepEqual(events.filter((e) => e.event === 'bridge').map((e) => e.state), ['connecting', 'connected']);
  for (const e of events.filter((x) => x.event === 'bridge')) assert.deepEqual(Object.keys(e), ['ok', 'command', 'event', 'state']);
  assert.deepEqual(events.at(-1), { ok: true, command: 'run', event: 'stopped', flushed: { reservations: 2, waiting: 1 } });
  assert.equal(events.filter((e) => e.event === 'stopped').length, 1);
  assert.ok(!existsSync(join(h.home, 'state', 'locks', 'run.lock')), '終わったら錠を外す');
  const status = JSON.parse(await readFile(join(h.home, 'state', 'status.json'), 'utf8'));
  assert.equal(status.stoppedAt, T0);
});

test('run の人向けの出力: 常駐を始めました・橋: <状態>・常駐を止めました(予約 n・待ち n)', async (t) => {
  const h = await newHome(t);
  await seedStateForStop(h.home);
  const rec = newRec();
  const run = startRun(h, [], rec);
  await until(() => run.stdout.text().includes('橋: connected'));
  run.stop();
  assert.equal(await run.done, 0);
  assert.equal(run.stdout.text(), '常駐を始めました\n橋: connecting\n橋: connected\n常駐を止めました(予約 2・待ち 1)\n');
  assert.equal(run.stderr.text(), '');
  assert.deepEqual(rec.calls.filter((c) => !c.startsWith('delivery')), ['ledger.reconcile', 'handoff.start', 'bridge.start', 'bridge.stop', 'handoff.stop']);
});

test('止める合図が先に来ていても、始めて止めて 0 で終わる(予約 0・待ち 0)', async (t) => {
  const h = await newHome(t);
  const restore = useDefaultOverrides({ partsDir: h.emptyParts, factories: fakeFactories(newRec()), tickMs: 5 });
  t.after(restore);
  const controller = new AbortController();
  controller.abort();
  const stdout = sink();
  const code = await main(['run'], { env: h.env, stdout, stderr: sink(), signal: controller.signal });
  assert.equal(code, 0);
  assert.equal(stdout.text(), '常駐を始めました\n橋: connecting\n橋: connected\n常駐を止めました(予約 0・待ち 0)\n');
});

test('2 つ目の run は already_running(4)・next は status。1 つ目は止まらない', async (t) => {
  const h = await newHome(t);
  const first = startRun(h, ['--json'], newRec());
  await until(() => first.stdout.text().includes('"connected"'));
  const second = await new Promise((resolve) => {
    const run = startRun(h, ['--json'], newRec());
    run.done.then((code) => resolve({ code, out: run.stdout.text(), err: run.stderr.text() }));
  });
  assert.equal(second.code, 4);
  const j = JSON.parse(second.out.trim());
  assert.deepEqual(j, { ok: false, command: 'run', reason: 'already_running', exit: 4, next: 'node host/bin/aafc.mjs status', detail: 'lock run' });
  const status = JSON.parse(await readFile(join(h.home, 'state', 'status.json'), 'utf8'));
  assert.equal(status.stoppedAt, null, '1 つ目の記録は上書きされない');
  const human = await new Promise((resolve) => {
    const run = startRun(h, [], newRec());
    run.done.then((code) => resolve({ code, out: run.stdout.text(), err: run.stderr.text() }));
  });
  assert.match(human.err, /^断りました: already_running\n意味: .+\n詳しく: lock run\n次: node host\/bin\/aafc\.mjs status\n$/);
  first.stop();
  assert.equal(await first.done, 0);
});

test('run の断り: 設定が足りない config_invalid(4)・鍵が無い secret_missing(4)・置き場が無い home_missing(3)・引数の誤り(2)', async (t) => {
  const h = await newHome(t, { patch: (c) => { c.bridge.url = null; } });
  let r = await cli(h, ['run', '--json']);
  assert.equal(r.code, 4);
  assert.equal(r.json.reason, 'config_invalid');
  assert.equal(r.json.next, 'node host/bin/aafc.mjs doctor --stage 3');

  const g = await newHome(t);
  await rm(join(g.home, 'secrets', 'bridge-shared-secret'));
  r = await cli(g, ['run', '--json']);
  assert.equal(r.code, 4);
  assert.equal(r.json.reason, 'secret_missing');
  assert.ok(!existsSync(join(g.home, 'state', 'locks', 'run.lock')));

  r = await cli(h, ['run', '--json'], { AAFC_HOME: join(h.root, 'nowhere') });
  assert.equal(r.code, 3);
  assert.equal(r.json.reason, 'home_missing');
  assert.ok(!existsSync(join(h.root, 'nowhere')), '置き場を作らない');

  r = await cli(h, ['run', 'extra', '--json']);
  assert.equal(r.code, 2);
  r = await cli(h, ['run', '--bogus', '--json']);
  assert.equal(r.code, 2);
});

test('起動に失敗した run: 理由の語を出し、detail の秘密は伏せ、錠と状態を片付ける', async (t) => {
  const h = await newHome(t);
  const evil = `x ${FAKE_BRIDGE} y`;
  const rec = newRec();
  const restore = useDefaultOverrides({ partsDir: h.emptyParts, factories: { ...fakeFactories(rec), handoff: (ctx) => ({ async start() { throw new ctx.reasons.ReasonError('store_error', evil); }, async stop() {} }) }, tickMs: 5 });
  t.after(restore);
  const stdout = sink();
  const stderr = sink();
  const code = await main(['run', '--json'], { env: h.env, stdout, stderr });
  assert.equal(code, 3);
  const j = JSON.parse(stdout.text().trim());
  assert.equal(j.reason, 'store_error');
  assert.equal(j.detail.includes(FAKE_BRIDGE), false);
  assert.match(j.detail, /\[伏せた値\]/);
  assert.equal((stdout.text() + stderr.text()).includes(FAKE_BRIDGE), false);
  assert.ok(!existsSync(join(h.home, 'state', 'locks', 'run.lock')));
  assert.equal(JSON.parse(await readFile(join(h.home, 'state', 'status.json'), 'utf8')).bridge.state, 'stopped');
});

test('run は橋の鍵を出力のどこにも出さない', async (t) => {
  const h = await newHome(t);
  const run = startRun(h, ['--json'], newRec());
  await until(() => run.stdout.text().includes('"connected"'));
  run.stop();
  await run.done;
  assert.equal((run.stdout.text() + run.stderr.text()).includes(FAKE_BRIDGE), false);
  assert.equal((await readFile(join(h.home, 'state', 'status.json'), 'utf8')).includes(FAKE_BRIDGE), false);
});

test('止まった常駐の古い錠(30 秒より古い)は外して起動できる', async (t) => {
  const h = await newHome(t);
  const lock = join(h.home, 'state', 'locks', 'run.lock');
  await mkdir(lock, { recursive: true });
  const owner = join(lock, 'owner.json');
  await writeFile(owner, JSON.stringify({ pid: 999999, token: 'dead', at: '2030-01-01T00:00:00.000Z' }));
  const old = new Date(Date.now() - 120000);
  await utimes(owner, old, old);
  const run = startRun(h, ['--json'], newRec());
  await until(() => run.stdout.text().includes('"connected"'));
  run.stop();
  assert.equal(await run.done, 0);
});

// ---- status ----

async function seedStatus(h, { running = true, bridge = 'connected', stopped = false } = {}) {
  await mkdir(join(h.home, 'state'), { recursive: true });
  const status = {
    schema: 'aafc-status/1',
    pid: 4242,
    startedAt: new Date(T0_MS - 600000).toISOString(),
    updatedAt: new Date(T0_MS - (running ? 5000 : 120000)).toISOString(),
    stoppedAt: stopped ? new Date(T0_MS - 1000).toISOString() : null,
    bridge: { state: bridge, since: T0, lastAuthOkAt: T0, lastError: null },
  };
  await writeFile(join(h.home, 'state', 'status.json'), JSON.stringify(status));
}

test('status(止まっている・何も無い置き場): 数は 0、橋は unknown、案内の行が付く', async (t) => {
  const h = await newHome(t);
  const j = (await cli(h, ['status', '--json'])).json;
  assert.deepEqual(Object.keys(j), ['ok', 'command', 'running', 'bridge', 'owner', 'openQuestions', 'openTasks', 'waitingPiggyback', 'deliveryRetrying', 'push']);
  assert.deepEqual(j.deliveryRetrying, { count: 0, oldestAt: null });
  assert.deepEqual(j.push, { month: '2030-01', used: 0, reserved: 0, selfCap: null, lineUsage: null });
  assert.equal(j.running, false);
  assert.equal(j.bridge, 'unknown');
  assert.equal(j.owner, false);
  const r = await cli(h, ['status']);
  assert.equal(r.code, 0);
  assert.equal(r.out, '常駐: 止まっている\n橋: unknown\n持ち主: 未登録\n開いている質問: 0\n開いている手番: 0\n相乗りの待ち: 0\n届け直し中の答え: 0\n今月の Push: 0/-(予約 0)\n次: node host/bin/aafc.mjs run\n');
});

test('status(動いている): 橋の状態・持ち主・数・今月の Push。案内の行は出ない', async (t) => {
  const h = await newHome(t, { patch: (c) => { c.push = { ...c.push, selfCap: 150 }; } });
  await seedStatus(h);
  await writeFile(join(h.home, 'state', 'access.json'), JSON.stringify({ schema: 'aafc-access/1', rev: 1, owner: OWNER, users: [OWNER], groups: [], rooms: [], candidates: [] }));
  const entry = (n, recipients) => ({ key: `0000000${n}-0000-4000-8000-00000000000${n}`, at: T0, to: OWNER, kind: 'answer', recipients });
  await mkdir(join(h.home, 'state', 'push-ledger'), { recursive: true });
  await writeFile(join(h.home, 'state', 'push-ledger', '2030-01.json'), JSON.stringify({ schema: 'aafc-push-ledger/1', month: '2030-01', quota: { type: 'limited', value: 200, fetchedAt: T0 }, selfCap: 180, used: 42, reserved: [entry(1, 2), entry(2, 3)], lineUsage: { totalUsage: 50, fetchedAt: T0 }, capReached: false, entries: [] }));
  const rows = [
    { id: 'q-20300112-031500-aaaaaa', status: 'waiting', text: 'a' },
    { id: 'q-20300112-031500-aaaaaa', status: 'sent', text: 'a' },
    { id: 'q-20300112-031501-bbbbbb', status: 'waiting', text: 'b' },
    { id: 'q-20300112-031502-cccccc', status: 'promoted', text: 'c' },
  ];
  await writeFile(join(h.home, 'state', 'piggyback.jsonl'), `${rows.map((r) => JSON.stringify(r)).join('\n')}\nbroken\n`);
  const j = (await cli(h, ['status', '--json'])).json;
  assert.equal(j.running, true);
  assert.equal(j.bridge, 'connected');
  assert.equal(j.owner, true);
  assert.equal(j.waitingPiggyback, 1);
  assert.deepEqual(j.push, { month: '2030-01', used: 42, reserved: 5, selfCap: 180, lineUsage: 50 });
  const r = await cli(h, ['status']);
  assert.equal(r.out, '常駐: 動いている\n橋: connected\n持ち主: 登録済み\n開いている質問: 0\n開いている手番: 0\n相乗りの待ち: 1\n届け直し中の答え: 0\n今月の Push: 42/180(予約 5)\n');
});

test('status: 届け直し中の答え(届け直しの行が在り、確定の行が無い答え)の数と最古の時刻。確定した答えは数えない', async (t) => {
  const h = await newHome(t);
  const row = (id, status, at, reason = null) => ({ id, kind: 'answer', conversationId: OWNER, status, via: null, at, reason, mergedInto: null, recipients: null, usedPeople: [], mentionCount: 0, retryKey: null });
  const rows = [
    row('q-20300112-031500-aaaaaa', 'retrying', '2030-01-12T03:00:00.000Z', 'store_error'),
    row('q-20300112-031500-aaaaaa', 'retrying', '2030-01-12T03:10:00.000Z', 'store_error'),
    row('q-20300112-031501-bbbbbb', 'retrying', '2030-01-12T02:00:00.000Z', 'internal_error'),
    row('q-20300112-031501-bbbbbb', 'delivered', '2030-01-12T02:30:00.000Z'),
    row('q-20300112-031502-cccccc', 'retrying', '2030-01-12T03:05:00.000Z', 'store_error'),
  ];
  await writeFile(join(h.home, 'state', 'deliveries.jsonl'), `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);
  const j = (await cli(h, ['status', '--json'])).json;
  assert.deepEqual(j.deliveryRetrying, { count: 2, oldestAt: '2030-01-12T03:00:00.000Z' });
  const r = await cli(h, ['status']);
  assert.ok(r.out.includes('\n届け直し中の答え: 2(最古 2030-01-12T03:00:00.000Z)\n'), r.out);
});

test('status: 古い記録・止めた記録は止まっている。止めた記録の橋は stopped', async (t) => {
  const h = await newHome(t);
  await seedStatus(h, { running: false });
  let j = (await cli(h, ['status', '--json'])).json;
  assert.equal(j.running, false);
  assert.equal(j.bridge, 'unknown');
  await seedStatus(h, { stopped: true, bridge: 'stopped' });
  j = (await cli(h, ['status', '--json'])).json;
  assert.equal(j.running, false);
  assert.equal(j.bridge, 'stopped');
  await seedStatus(h, { running: true, bridge: 'waiting' });
  j = (await cli(h, ['status', '--json'])).json;
  assert.equal(j.bridge, 'waiting');
  await writeFile(join(h.home, 'state', 'status.json'), '{ broken');
  const r = await cli(h, ['status', '--json']);
  assert.equal(r.json.running, false, '壊れた記録は止まっていると見る');
});

test('status: 開いている質問は 閉じていない・答えが無い物。手番は閉じていない物', async (t) => {
  const h = await newHome(t);
  const q = (id, closedAt) => ({ schema: 'aafc-question/1', id, kind: 'question', closedAt });
  const files = {
    'q-20300112-030000-000001': null,
    'q-20300112-030000-000002': null,
    'q-20300112-030000-000003': null,
    'q-20300112-030000-000004': T0,
    'q-20300112-030000-000005': null,
  };
  await mkdir(join(h.home, 'state', 'questions'), { recursive: true });
  for (const [id, closedAt] of Object.entries(files)) await writeFile(join(h.home, 'state', 'questions', `${id}.json`), JSON.stringify(q(id, closedAt)));
  await writeFile(join(h.home, 'state', 'questions', 'note.txt'), 'x');
  await writeFile(join(h.home, 'state', 'questions', 'q-broken.json'), '{ not json');
  await mkdir(join(h.home, 'state', 'answers', 'consumed'), { recursive: true });
  await writeFile(join(h.home, 'state', 'answers', 'q-20300112-030000-000002.json'), '{}');
  await writeFile(join(h.home, 'state', 'answers', 'consumed', 'q-20300112-030000-000003.json'), '{}');
  await mkdir(join(h.home, 'state', 'tasks'), { recursive: true });
  const task = (id, closedAt) => JSON.stringify({ schema: 'aafc-task/1', id, kind: 'task', closedAt });
  await writeFile(join(h.home, 'state', 'tasks', 't-20300112-030000-000001.json'), task('t-20300112-030000-000001', null));
  await writeFile(join(h.home, 'state', 'tasks', 't-20300112-030000-000002.json'), task('t-20300112-030000-000002', T0));
  const j = (await cli(h, ['status', '--json'])).json;
  assert.equal(j.openQuestions, 2, '1 と 5 だけ(2 は答え済み・3 は取り込み済み・4 は閉じた)');
  assert.equal(j.openTasks, 1);
  const r = await cli(h, ['status']);
  assert.match(r.out, /開いている質問: 2\n開いている手番: 1\n/);
});

test('status は読むだけ: 置き場の中は変わらず、設定が壊れていても答える', async (t) => {
  const h = await newHome(t);
  await seedStatus(h);
  const before = await fingerprint(h.home);
  await cli(h, ['status']);
  await cli(h, ['status', '--json']);
  assert.equal(await fingerprint(h.home), before);
  await writeFile(join(h.home, 'config.json'), '{ broken');
  const r = await cli(h, ['status', '--json']);
  assert.equal(r.code, 0);
  assert.equal(r.json.running, true);
});

test('status: 置き場が無ければ home_missing(3)。引数の誤りは 2。月は設定の時差で決まる', async (t) => {
  const h = await newHome(t);
  const gone = await cli(h, ['status', '--json'], { AAFC_HOME: join(h.root, 'nowhere') });
  assert.equal(gone.code, 3);
  assert.equal(gone.json.reason, 'home_missing');
  assert.equal(gone.json.next, 'node host/bin/aafc.mjs init');
  assert.equal((await cli(h, ['status', 'x', '--json'])).code, 2);
  const edge = await cli(h, ['status', '--json'], { AAFC_NOW: '2030-01-31T16:00:00.000Z' });
  assert.equal(edge.json.push.month, '2030-02', '既定の時差 +9 時間で、UTC の 1 月 31 日 16 時は 2 月');
  const utc = await newHome(t, { patch: (c) => { c.push = { ...c.push, monthUtcOffsetMinutes: 0 }; } });
  const same = await cli(utc, ['status', '--json'], { AAFC_NOW: '2030-01-31T16:00:00.000Z' });
  assert.equal(same.json.push.month, '2030-01');
});
