// ledger: 上限の判定・予約 → 確定・戻し・残った予約の片付け・月の替わり・同時の書き込みと止まった書き手。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, mkdir, readFile, utimes, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createStore } from '../lib/core/store.mjs';
import { createSchema } from '../lib/core/schema.mjs';
import { loadConfig } from '../lib/core/config.mjs';
import { createClock } from '../lib/core/clock.mjs';
import { createLog } from '../lib/core/log.mjs';
import * as reasons from '../lib/core/reasons.mjs';
import * as hmac from '../lib/core/hmac.mjs';
import { createLedger, capFor, judge, monthKey, ledgerFile, STALE_RESERVATION_MS } from '../lib/parts/ledger.mjs';

const T0 = Date.UTC(2030, 0, 12, 3, 15, 0);
const OWNER = 'U' + 'a'.repeat(32);
const GROUP = 'C' + 'b'.repeat(32);

const made = [];
after(async () => {
  for (const dir of made) await rm(dir, { recursive: true, force: true });
});

async function mkHome(push = {}) {
  const home = await mkdtemp(join(tmpdir(), 'aafc-ledger-'));
  made.push(home);
  await writeFile(join(home, '.test-home'), '');
  await writeFile(join(home, 'config.json'), JSON.stringify({ schema: 'aafc-config/1', push }));
  return home;
}

function fakeLine({ quota = { type: 'limited', value: 200 }, totalUsage = 0 } = {}) {
  const calls = [];
  return {
    calls,
    state: { quota, totalUsage },
    async quota() {
      calls.push('quota');
      if (this.state.quota instanceof Error) throw this.state.quota;
      return { ...this.state.quota, value: this.state.quota.value ?? null };
    },
    async consumption() {
      calls.push('consumption');
      return { totalUsage: this.state.totalUsage };
    },
  };
}

async function makeLedger(home, { now = T0, line = fakeLine() } = {}) {
  const store = createStore(home);
  const schema = createSchema();
  const config = await loadConfig(home, { store, schema });
  const env = { AAFC_TEST_MODE: '1', AAFC_NOW: String(now) };
  const clock = { ...createClock({ home, env }), sleep: async () => {} };
  const log = createLog({ store, clock, schema, stderr: { write: () => {} }, home });
  const ctx = { home, config, store, clock, log, reasons, schema, hmac, env, ports: {}, parts: { lineClient: line }, secrets: {} };
  return { ledger: createLedger(ctx), ctx, env, line, store };
}

async function readLedger(home, month) {
  return JSON.parse(await readFile(join(home, ledgerFile(month)), 'utf8'));
}

test('上限: LINE の上限 × capRatio の切り捨て・selfCap が先・none で selfCap が無ければ読めない', () => {
  const doc = (quota) => ({ quota, used: 0, reserved: [], lineUsage: { totalUsage: null } });
  assert.equal(capFor(doc({ type: 'limited', value: 200 }), {}), 180);
  assert.equal(capFor(doc({ type: 'limited', value: 200 }), { capRatio: 0.5 }), 100);
  assert.equal(capFor(doc({ type: 'limited', value: 1000 }), { capRatio: 0.29 }), 290);
  assert.equal(capFor(doc({ type: 'limited', value: 200 }), { selfCap: 10 }), 10);
  assert.equal(capFor(doc({ type: 'none', value: null }), {}), null);
  assert.equal(capFor(doc({ type: 'none', value: null }), { selfCap: 50 }), 50);
  assert.equal(capFor(doc({ type: 'unknown', value: null }), {}), null);
});

test('判定: max(used + 予約, LINE の実数) + 人数 <= selfCap(ちょうどは通り、1 つ越えは断る)', () => {
  const base = { quota: { type: 'limited', value: 200 }, used: 170, reserved: [{ recipients: 5 }], lineUsage: { totalUsage: 100 } };
  assert.deepEqual(judge(base, 5, {}), { ok: true, reason: null, remaining: 5 });
  assert.equal(judge(base, 6, {}).reason, 'push_cap_reached');
  const lineHigher = { ...base, lineUsage: { totalUsage: 178 } };
  assert.equal(judge(lineHigher, 2, {}).ok, true);
  assert.equal(judge(lineHigher, 3, {}).reason, 'push_cap_reached');
  assert.equal(judge({ ...base, quota: { type: 'unknown', value: null } }, 1, {}).reason, 'push_quota_unknown');
});

test('上限が読めない時: selfCap が無ければ予約できない(push_quota_unknown)・selfCap が在ればそれで数える', async () => {
  const a = await makeLedger(await mkHome());
  assert.deepEqual(await a.ledger.canPush(1), { ok: false, reason: 'push_quota_unknown', remaining: null });
  await assert.rejects(a.ledger.reserve({ to: OWNER, kind: 'proactive', recipients: 1 }), (e) => e.reason === 'push_quota_unknown');
  const b = await makeLedger(await mkHome({ selfCap: 2 }));
  assert.equal((await b.ledger.canPush(2)).ok, true);
  assert.equal((await b.ledger.canPush(3)).reason, 'push_cap_reached');
});

test('予約 → 確定: used に人数を足し、entries に再送の鍵つきの 1 行。同じ鍵の確定の 2 回目は数えない', async () => {
  const home = await mkHome({ selfCap: 10 });
  const { ledger } = await makeLedger(home);
  const { key } = await ledger.reserve({ to: GROUP, kind: 'answer', recipients: 3 });
  assert.match(key, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  let doc = await readLedger(home, '2030-01');
  assert.equal(doc.reserved.length, 1);
  assert.equal(doc.used, 0);
  assert.equal((await ledger.canPush(7)).ok, true);
  assert.equal((await ledger.canPush(8)).ok, false, '予約も数える');
  const entry = await ledger.commit(key, { note: '送った\n注' });
  assert.equal(entry.retryKey, key);
  assert.equal(entry.note, '送った 注');
  await ledger.commit(key, { note: 'again' });
  doc = await readLedger(home, '2030-01');
  assert.equal(doc.used, 3);
  assert.equal(doc.entries.length, 1);
  assert.deepEqual(doc.reserved, []);
  assert.equal(createSchema().validate('push-ledger', doc).ok, true);
  // 予約に無い鍵(頭の 1 字だけを必ず違う字にする)は断る。
  const unknownKey = (key[0] === '0' ? '1' : '0') + key.slice(1);
  await assert.rejects(ledger.commit(unknownKey, {}), (e) => e.reason === 'store_error');
});

test('戻す: 予約を外し、used は変えない', async () => {
  const home = await mkHome({ selfCap: 10 });
  const { ledger } = await makeLedger(home);
  const { key } = await ledger.reserve({ to: OWNER, kind: 'proactive', recipients: 1 });
  await ledger.release(key);
  await ledger.release(key);
  const doc = await readLedger(home, '2030-01');
  assert.equal(doc.used, 0);
  assert.deepEqual(doc.reserved, []);
  assert.equal(doc.entries.length, 0);
});

test('上限に届いたら push_cap_reached で予約せず capReached が true', async () => {
  const home = await mkHome({ selfCap: 1 });
  const { ledger } = await makeLedger(home);
  const { key } = await ledger.reserve({ to: OWNER, kind: 'proactive', recipients: 1 });
  await ledger.commit(key, {});
  await assert.rejects(ledger.reserve({ to: OWNER, kind: 'proactive', recipients: 1 }), (e) => e.reason === 'push_cap_reached');
  const doc = await readLedger(home, '2030-01');
  assert.equal(doc.capReached, true);
  assert.equal(doc.reserved.length, 0);
  assert.equal((await ledger.snapshot()).capReached, true);
});

test('照合: LINE の上限と送信数を書き、上限は LINE の値 × 0.9・実数が多ければそちらで数える', async () => {
  const home = await mkHome();
  const line = fakeLine({ quota: { type: 'limited', value: 200 }, totalUsage: 179 });
  const { ledger } = await makeLedger(home, { line });
  const r = await ledger.reconcile();
  assert.deepEqual(r.quota, { type: 'limited', value: 200, fetchedAt: new Date(T0).toISOString() });
  assert.deepEqual(r.lineUsage, { totalUsage: 179, fetchedAt: new Date(T0).toISOString() });
  const snap = await ledger.snapshot();
  assert.equal(snap.selfCap, 180);
  assert.equal((await ledger.canPush(1)).ok, true);
  assert.equal((await ledger.canPush(2)).reason, 'push_cap_reached');
  line.state.quota = Object.assign(new Error('x'), { reason: 'line_api_error' });
  await assert.rejects(ledger.reconcile(), (e) => e.reason === 'line_api_error');
});

test('予約のまま止まった後の起き直り: 古い予約は送れたかが分からないので使った側に数える(注 unconfirmed)・送っている途中の予約は数えない', async () => {
  const home = await mkHome({ selfCap: 10 });
  const crashed = await makeLedger(home);
  await crashed.ledger.reserve({ to: GROUP, kind: 'answer', recipients: 4 });
  const first = await makeLedger(home);
  const live = await first.ledger.reserve({ to: OWNER, kind: 'answer', recipients: 1 });
  const later = T0 + STALE_RESERVATION_MS + 1000;
  const restarted = await makeLedger(home, { now: T0 + 1000 });
  await restarted.ledger.reconcile();
  assert.equal((await readLedger(home, '2030-01')).reserved.length, 2, '新しい予約は残す');
  first.env.AAFC_NOW = String(later);
  await first.ledger.reconcile();
  let doc = await readLedger(home, '2030-01');
  assert.equal(doc.used, 4, 'この常駐が送っている途中の予約は片付けない');
  assert.deepEqual(doc.reserved.map((r) => r.key), [live.key]);
  restarted.env.AAFC_NOW = String(later);
  await restarted.ledger.reconcile();
  doc = await readLedger(home, '2030-01');
  assert.equal(doc.used, 5);
  assert.deepEqual(doc.reserved, []);
  assert.deepEqual(doc.entries.map((e) => e.note), ['unconfirmed', 'unconfirmed']);
  await first.ledger.commit(live.key, { note: 'sent' });
  assert.equal((await readLedger(home, '2030-01')).used, 5, '片付けた後の確定は数え直さない');
});

test('月の替わり: 区切りは UTC + monthUtcOffsetMinutes・前の月の予約は前の月で確定・上限の種類は引き継ぐ', async () => {
  const home = await mkHome({ monthUtcOffsetMinutes: 540 });
  const endOfJan = Date.UTC(2030, 0, 31, 14, 59, 59, 999);
  const feb = Date.UTC(2030, 0, 31, 15, 0, 0, 0);
  assert.equal(monthKey(endOfJan, 540), '2030-01');
  assert.equal(monthKey(feb, 540), '2030-02');
  const a = await makeLedger(home, { now: endOfJan });
  await a.ledger.reconcile();
  const { key } = await a.ledger.reserve({ to: OWNER, kind: 'proactive', recipients: 1 });
  a.env.AAFC_NOW = String(feb);
  await a.ledger.commit(key, {});
  const jan = await readLedger(home, '2030-01');
  assert.equal(jan.used, 1);
  const snap = await a.ledger.snapshot();
  assert.equal(snap.month, '2030-02');
  assert.equal(snap.used, 0);
  assert.equal(snap.quota.type, 'limited');
  assert.equal(snap.selfCap, 180);
});

test('壊れた台帳は store_error で読まない(送らない側に倒す)', async () => {
  const home = await mkHome({ selfCap: 5 });
  await mkdir(join(home, 'state', 'push-ledger'), { recursive: true });
  await writeFile(join(home, ledgerFile('2030-01')), JSON.stringify({ schema: 'aafc-push-ledger/1', month: '2030-01', used: 'many' }));
  const { ledger } = await makeLedger(home);
  await assert.rejects(ledger.canPush(1), (e) => e.reason === 'store_error');
  await assert.rejects(ledger.reserve({ to: OWNER, kind: 'proactive', recipients: 1 }), (e) => e.reason === 'store_error');
});

test('止まった書き手の錠は古さで外して書ける', async () => {
  const home = await mkHome({ selfCap: 5 });
  const lockDir = join(home, 'state', 'locks', 'push-ledger.lock');
  await mkdir(lockDir, { recursive: true });
  await writeFile(join(lockDir, 'owner.json'), JSON.stringify({ pid: 1, token: 'x', at: '2030-01-01T00:00:00.000Z' }));
  const old = new Date(Date.now() - 120000);
  await utimes(join(lockDir, 'owner.json'), old, old);
  const { ledger } = await makeLedger(home);
  const { key } = await ledger.reserve({ to: OWNER, kind: 'proactive', recipients: 1 });
  await ledger.commit(key, {});
  assert.equal((await readLedger(home, '2030-01')).used, 1);
});

test('同時の書き込み: 2 つの process が同じ台帳へ予約と確定を重ねても、数えが崩れない', async () => {
  const home = await mkHome({ selfCap: 1000 });
  const N = 15;
  const base = new URL('../', import.meta.url).href;
  const code = [
    'const base = process.env.AAFC_TEST_BASE;',
    "const { createStore } = await import(base + 'lib/core/store.mjs');",
    "const { createSchema } = await import(base + 'lib/core/schema.mjs');",
    "const { loadConfig } = await import(base + 'lib/core/config.mjs');",
    "const { createClock } = await import(base + 'lib/core/clock.mjs');",
    "const reasons = await import(base + 'lib/core/reasons.mjs');",
    "const hmac = await import(base + 'lib/core/hmac.mjs');",
    "const { createLedger } = await import(base + 'lib/parts/ledger.mjs');",
    'const home = process.env.AAFC_HOME;',
    'const store = createStore(home); const schema = createSchema();',
    'const config = await loadConfig(home, { store, schema });',
    'const clock = createClock({ home, env: process.env });',
    'const ledger = createLedger({ home, config, store, clock, reasons, schema, hmac, parts: {}, ports: {} });',
    `for (let i = 0; i < ${N}; i += 1) { const { key } = await ledger.reserve({ to: '${GROUP}', kind: 'answer', recipients: 2 }); await ledger.commit(key, { note: 'child' }); }`,
    "process.stdout.write('done');",
  ].join('\n');
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], {
    env: { ...process.env, AAFC_TEST_BASE: base, AAFC_HOME: home, AAFC_TEST_MODE: '1', AAFC_NOW: String(T0) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  let err = '';
  child.stdout.on('data', (c) => (out += c));
  child.stderr.on('data', (c) => (err += c));
  const exited = new Promise((ok) => child.on('close', ok));
  const a = await makeLedger(home);
  const b = await makeLedger(home);
  await Promise.all(
    Array.from({ length: N }, async (_, i) => {
      const l = i % 2 === 0 ? a.ledger : b.ledger;
      const { key } = await l.reserve({ to: OWNER, kind: 'proactive', recipients: 1 });
      await l.commit(key, { note: 'parent' });
    }),
  );
  const code2 = await exited;
  assert.equal(code2, 0, err);
  assert.equal(out, 'done');
  const doc = await readLedger(home, '2030-01');
  assert.equal(doc.used, N * 2 + N);
  assert.equal(doc.entries.length, N * 2);
  assert.equal(new Set(doc.entries.map((e) => e.retryKey)).size, N * 2);
  assert.deepEqual(doc.reserved, []);
});
