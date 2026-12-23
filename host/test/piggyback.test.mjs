// piggyback: 待ちに入れる・読む・印を付ける・昇格の時刻・同時の書き込み・止まった書き手・流れ込む値。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, mkdir, readFile, utimes, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStore } from '../lib/core/store.mjs';
import { createSchema } from '../lib/core/schema.mjs';
import { loadConfig } from '../lib/core/config.mjs';
import { createClock } from '../lib/core/clock.mjs';
import * as reasons from '../lib/core/reasons.mjs';
import * as hmac from '../lib/core/hmac.mjs';
import { createPiggyback, PIGGYBACK_FILE } from '../lib/parts/piggyback.mjs';

const T0 = Date.UTC(2030, 0, 12, 3, 15, 0);
const OWNER = 'U' + 'a'.repeat(32);
const GROUP = 'C' + 'b'.repeat(32);
const qid = (n) => `q-20300112-031500-${String(n).padStart(6, '0')}`;

const made = [];
after(async () => {
  for (const dir of made) await rm(dir, { recursive: true, force: true });
});

async function mkHome(push = {}) {
  const home = await mkdtemp(join(tmpdir(), 'aafc-piggyback-'));
  made.push(home);
  await writeFile(join(home, '.test-home'), '');
  await writeFile(join(home, 'config.json'), JSON.stringify({ schema: 'aafc-config/1', push }));
  return home;
}

async function make(home, now = T0) {
  const store = createStore(home);
  const schema = createSchema();
  const config = await loadConfig(home, { store, schema });
  const env = { AAFC_TEST_MODE: '1', AAFC_NOW: String(now) };
  const clock = createClock({ home, env });
  const ctx = { home, config, store, clock, reasons, schema, hmac, env, ports: {}, parts: {}, secrets: {} };
  return { pb: createPiggyback(ctx), env };
}

async function rawRows(home) {
  const text = await readFile(join(home, PIGGYBACK_FILE), 'utf8');
  return text.trim().split('\n').map((l) => JSON.parse(l));
}

test('入れて読む: 宛先ごとに古い順・欄は state-files の 9 つ・番号が無ければ o- の番号を作る', async () => {
  const home = await mkHome();
  const { pb, env } = await make(home);
  await pb.enqueue({ id: qid(2), to: OWNER, kind: 'answer', text: 'b', priority: 'normal' });
  env.AAFC_NOW = String(T0 + 1000);
  const row = await pb.enqueue({ to: OWNER, kind: 'proactive', text: 'c', mentions: {}, priority: 'low' });
  await pb.enqueue({ id: qid(1), to: GROUP, kind: 'answer', text: 'a', priority: 'normal' });
  assert.match(row.id, /^o-20300112-031501-[0-9a-f]{6}$/);
  assert.deepEqual(Object.keys(row).sort(), ['id', 'kind', 'mentions', 'priority', 'queuedAt', 'sentAt', 'status', 'text', 'to']);
  assert.equal(row.mentions, null);
  assert.deepEqual((await pb.peek(OWNER)).map((r) => r.text), ['b', 'c']);
  assert.deepEqual((await pb.peek(GROUP)).map((r) => r.text), ['a']);
  assert.equal((await pb.peek()).length, 3);
});

test('断られる例: 宛先・種類・優先度・本文・番号の形が違えば store_error', async () => {
  const { pb } = await make(await mkHome());
  const bad = [
    { to: 'owner', kind: 'answer', text: 'x' },
    { to: OWNER, kind: 'other', text: 'x' },
    { to: OWNER, kind: 'answer', text: 'x', priority: 'high' },
    { to: OWNER, kind: 'answer', text: '' },
    { id: '../x', to: OWNER, kind: 'answer', text: 'x' },
  ];
  for (const b of bad) await assert.rejects(pb.enqueue(b), (e) => e.reason === 'store_error');
});

test('同じ番号: waiting なら中身を書き直し queuedAt は前のまま・送った後は入れ直さない', async () => {
  const home = await mkHome();
  const { pb, env } = await make(home);
  const first = await pb.enqueue({ id: qid(1), to: OWNER, kind: 'answer', text: '一', priority: 'normal' });
  env.AAFC_NOW = String(T0 + 60000);
  const second = await pb.enqueue({ id: qid(1), to: OWNER, kind: 'answer', text: '一\n\n二', priority: 'normal' });
  assert.equal(second.queuedAt, first.queuedAt);
  assert.deepEqual((await pb.peek(OWNER)).map((r) => r.text), ['一\n\n二']);
  await pb.markSent([qid(1)]);
  const third = await pb.enqueue({ id: qid(1), to: OWNER, kind: 'answer', text: '三', priority: 'normal' });
  assert.equal(third.status, 'sent');
  assert.deepEqual(await pb.peek(OWNER), []);
});

test('印: sent と promoted は sentAt つき・dropped は sentAt なし・waiting 以外からは変えない', async () => {
  const home = await mkHome();
  const { pb } = await make(home);
  for (const n of [1, 2, 3]) await pb.enqueue({ id: qid(n), to: OWNER, kind: 'answer', text: `t${n}`, priority: 'normal' });
  await pb.markSent([qid(1)]);
  await pb.markPromoted([qid(2)]);
  await pb.markDropped([qid(3)]);
  await pb.markDropped([qid(1)]);
  await pb.markSent([]);
  const latest = new Map((await rawRows(home)).map((r) => [r.id, r]));
  assert.equal(latest.get(qid(1)).status, 'sent');
  assert.equal(latest.get(qid(1)).sentAt, new Date(T0).toISOString());
  assert.equal(latest.get(qid(2)).status, 'promoted');
  assert.equal(latest.get(qid(3)).status, 'dropped');
  assert.equal(latest.get(qid(3)).sentAt, null);
  assert.equal((await rawRows(home)).length, 6);
});

test('昇格の時刻: normal だけ・promoteAfterHours ちょうどで昇格・1 ミリ秒前は待ち', async () => {
  const home = await mkHome({ promoteAfterHours: 2 });
  const { pb, env } = await make(home);
  await pb.enqueue({ id: qid(1), to: OWNER, kind: 'answer', text: 'n', priority: 'normal' });
  await pb.enqueue({ id: qid(2), to: OWNER, kind: 'answer', text: 'l', priority: 'low' });
  await pb.enqueue({ id: qid(3), to: OWNER, kind: 'answer', text: 'u', priority: 'urgent' });
  env.AAFC_NOW = String(T0 + 2 * 3600000 - 1);
  assert.deepEqual(await pb.duePromotions(), []);
  env.AAFC_NOW = String(T0 + 2 * 3600000);
  assert.deepEqual((await pb.duePromotions()).map((r) => r.id), [qid(1)]);
});

test('流れ込む値: 記号・改行・長い文・波かっこ・メンションの形はそのまま往復する', async () => {
  const home = await mkHome();
  const { pb } = await make(home);
  const backslash = String.fromCharCode(92);
  const text = `{名前}"${backslash}\n\t<script>&'${'長'.repeat(5000)}{{x}}🙂`;
  const mentions = { midori: { userId: 'U' + 'c'.repeat(32) }, all: { all: true } };
  await pb.enqueue({ id: qid(1), to: GROUP, kind: 'answer', text, mentions, priority: 'low' });
  const [row] = await pb.peek(GROUP);
  assert.equal(row.text, text);
  assert.deepEqual(row.mentions, mentions);
  const lines = (await readFile(join(home, PIGGYBACK_FILE), 'utf8')).split('\n').filter(Boolean);
  assert.equal(lines.length, 1);
});

test('同時の書き込み: 2 つの部品から 40 行を同時に入れ、同時に印を付けても、行が欠けず重ならない', async () => {
  const home = await mkHome();
  const a = await make(home);
  const b = await make(home);
  await Promise.all(Array.from({ length: 40 }, (_, i) => (i % 2 ? a : b).pb.enqueue({ id: qid(i), to: OWNER, kind: 'answer', text: `t${i}`, priority: 'normal' })));
  assert.equal((await a.pb.peek(OWNER)).length, 40);
  await Promise.all([a.pb.markSent(Array.from({ length: 20 }, (_, i) => qid(i))), b.pb.markSent(Array.from({ length: 20 }, (_, i) => qid(i + 10)))]);
  const rows = await rawRows(home);
  assert.equal(rows.length, 40 + 30, '同じ番号の印は 1 回だけ');
  assert.equal((await b.pb.peek(OWNER)).length, 10);
});

test('止まった書き手の錠は古さで外して書ける', async () => {
  const home = await mkHome();
  const lockDir = join(home, 'state', 'locks', 'piggyback.lock');
  await mkdir(lockDir, { recursive: true });
  await writeFile(join(lockDir, 'owner.json'), '{}');
  const old = new Date(Date.now() - 120000);
  await utimes(join(lockDir, 'owner.json'), old, old);
  const { pb } = await make(home);
  await pb.enqueue({ id: qid(1), to: OWNER, kind: 'answer', text: 'x', priority: 'normal' });
  assert.equal((await pb.peek(OWNER)).length, 1);
});
