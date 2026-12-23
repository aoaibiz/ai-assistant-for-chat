import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import * as reasons from '../lib/core/reasons.mjs';
import { createStore } from '../lib/core/store.mjs';
import { createClock } from '../lib/core/clock.mjs';
import { createSchema } from '../lib/core/schema.mjs';
import { mergeConfig } from '../lib/core/config.mjs';
import { createRoster } from '../lib/parts/roster.mjs';

const T0 = '2030-01-12T03:15:00.000Z';
const user = (c) => `U${c.repeat(32)}`;
const U1 = user('a');
const U2 = user('b');
const U3 = user('c');
const G1 = `C${'1'.repeat(32)}`;
const G2 = `C${'2'.repeat(32)}`;
const R1 = `R${'3'.repeat(32)}`;
const URLS = {
  store: new URL('../lib/core/store.mjs', import.meta.url).href,
  clock: new URL('../lib/core/clock.mjs', import.meta.url).href,
  schema: new URL('../lib/core/schema.mjs', import.meta.url).href,
  reasons: new URL('../lib/core/reasons.mjs', import.meta.url).href,
  roster: new URL('../lib/parts/roster.mjs', import.meta.url).href,
};

const temps = [];
after(async () => {
  for (const dir of temps) await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
});

async function make({ config = {}, storeOptions, now = T0, parts = {} } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'aafc-roster-'));
  temps.push(home);
  await writeFile(join(home, '.test-home'), '');
  const env = { AAFC_TEST_MODE: '1', AAFC_NOW: now };
  const diags = [];
  const ctx = {
    home,
    config: mergeConfig(config),
    store: createStore(home, storeOptions),
    clock: createClock({ home, env }),
    log: { diag: (level, message, fields) => diags.push({ level, message, fields }) },
    reasons,
    schema: createSchema(),
    parts: { ...parts },
    ports: {},
    secrets: {},
  };
  return { ctx, home, env, diags, roster: createRoster(ctx), schema: ctx.schema, store: ctx.store };
}

function fakeLine({ names = {}, failing = [], missing = [] } = {}) {
  const calls = [];
  return {
    calls,
    async memberProfile(type, conversationId, userId) {
      calls.push({ type, conversationId, userId });
      if (failing.includes(userId)) throw Object.assign(new Error('line_api_error'), { reason: 'line_api_error' });
      if (missing.includes(userId)) return null;
      return { displayName: names[userId] ?? `name-${userId.slice(1, 5)}` };
    },
  };
}

async function readAll(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await readAll(path)));
    else out.push(`${entry.name}\n${await readFile(path, 'utf8')}`);
  }
  return out;
}

async function rejectsWith(promise, word) {
  await assert.rejects(promise, (err) => {
    assert.equal(err.reason, word);
    return true;
  });
}

test('観測: 新しい人は行を足し、居る事にして時刻を書く。名簿は schema に合う', async () => {
  const { roster, ctx, schema } = await make();
  assert.deepEqual(await roster.observe(G1, U1), { added: true });
  const doc = await roster.get(G1);
  assert.equal(doc.schema, 'aafc-roster/1');
  assert.equal(doc.conversationId, G1);
  assert.deepEqual(doc.members[U1], { firstSeenAt: T0, lastSeenAt: T0, present: true, displayName: null });
  assert.equal(schema.validate('roster', doc).ok, true);
  assert.equal(ctx.store.exists(`state/roster/${G1}.json`), true);
});

test('観測: 2 回目は最後に見た時刻だけが進み、最初の時刻は変わらない', async () => {
  const { roster, env } = await make();
  await roster.observe(G1, U1);
  env.AAFC_NOW = '2030-01-12T04:00:00.000Z';
  assert.deepEqual(await roster.observe(G1, U1), { added: false });
  const row = (await roster.get(G1)).members[U1];
  assert.equal(row.firstSeenAt, T0);
  assert.equal(row.lastSeenAt, '2030-01-12T04:00:00.000Z');
});

test('観測: 出た人が話したら、居る事に戻る', async () => {
  const { roster } = await make();
  await roster.observe(G1, U1);
  await roster.left(G1, [U1]);
  assert.equal((await roster.get(G1)).members[U1].present, false);
  await roster.observe(G1, U1);
  assert.equal((await roster.get(G1)).members[U1].present, true);
});

test('断られる例: 形の違う ID は usage_invalid で、置き場に何も書かない', async () => {
  const { roster, home } = await make();
  await rejectsWith(roster.observe(G1, 'U123'), 'usage_invalid');
  await rejectsWith(roster.observe(G1, G1), 'usage_invalid');
  await rejectsWith(roster.observe(U1, U2), 'usage_invalid');
  await rejectsWith(roster.observe('../x', U2), 'usage_invalid');
  await rejectsWith(roster.observe(G1, undefined), 'usage_invalid');
  assert.deepEqual(await readdir(home), ['.test-home']);
});

test('人が入った出来事: 行を足し、既に居る人は居る事にする。形の違う ID は読み飛ばす', async () => {
  const { roster } = await make();
  assert.deepEqual(await roster.join(G1, [U1, U2, U1, 'not-an-id', 12]), { changed: true, userIds: [U1, U2] });
  const doc = await roster.get(G1);
  assert.deepEqual(Object.keys(doc.members).sort(), [U1, U2]);
  assert.equal(doc.members[U2].present, true);
  assert.deepEqual(await roster.join(G1, 'x'), { changed: false, userIds: [] });
  assert.deepEqual(await roster.join(G1, []), { changed: false, userIds: [] });
});

test('人が出た出来事: 行は残して present だけを false に。名簿に居ない人は足さない', async () => {
  const { roster } = await make();
  await roster.join(G1, [U1, U2]);
  assert.deepEqual(await roster.left(G1, [U1, U3]), { changed: true });
  const doc = await roster.get(G1);
  assert.equal(doc.members[U1].present, false);
  assert.equal(doc.members[U1].firstSeenAt, T0);
  assert.equal(doc.members[U2].present, true);
  assert.equal(Object.hasOwn(doc.members, U3), false);
  assert.deepEqual(await roster.left(G1, [U1]), { changed: false });
});

test('変わらない時は書かない: 名簿が無い会話で人が出ても、ファイルを作らない', async () => {
  const { roster, ctx } = await make();
  assert.deepEqual(await roster.left(R1, [U1]), { changed: false });
  assert.equal(ctx.store.exists(`state/roster/${R1}.json`), false);
  assert.equal(await roster.get(R1), null);
  assert.equal(await roster.knows(R1), false);
  await roster.join(R1, [U1]);
  assert.equal(await roster.knows(R1), true);
});

test('本文は受け取らない: 余分な引数や欄を渡しても、置き場のどこにも書かれない', async () => {
  const { roster, home } = await make();
  const marker = 'SECRET-BODY-TEXT-ZZZ';
  await roster.observe(G1, U1, marker, { text: marker });
  await roster.join(G1, [U2], marker);
  const files = (await readAll(home)).join('\n');
  assert.equal(files.includes(marker), false);
  const doc = await roster.get(G1);
  for (const row of Object.values(doc.members)) {
    assert.deepEqual(Object.keys(row).sort(), ['displayName', 'firstSeenAt', 'lastSeenAt', 'present']);
  }
  assert.deepEqual(Object.keys(doc).sort(), ['conversationId', 'members', 'schema', 'updatedAt']);
});

test('表示名: 取って時刻つきで名簿に置く。23 時間 後は取り直さず、25 時間 後は取り直す', async () => {
  const line = fakeLine({ names: { [U1]: 'みどり' } });
  const { roster, env } = await make({ parts: { lineClient: line } });
  await roster.observe(G1, U1);
  const first = await roster.resolveNames({ type: 'group', id: G1 }, [U1]);
  assert.equal(first.get(U1), 'みどり');
  assert.deepEqual(line.calls, [{ type: 'group', conversationId: G1, userId: U1 }]);
  assert.deepEqual((await roster.get(G1)).members[U1].displayName, { value: 'みどり', fetchedAt: T0 });

  env.AAFC_NOW = '2030-01-13T02:15:00.000Z';
  assert.equal((await roster.resolveNames({ type: 'group', id: G1 }, [U1])).get(U1), 'みどり');
  assert.equal(line.calls.length, 1);

  env.AAFC_NOW = '2030-01-13T04:15:00.000Z';
  assert.equal((await roster.resolveNames({ type: 'group', id: G1 }, [U1])).get(U1), 'みどり');
  assert.equal(line.calls.length, 2);
  assert.equal((await roster.get(G1)).members[U1].displayName.fetchedAt, '2030-01-13T04:15:00.000Z');
});

test('表示名: 寿命ちょうどは生きていて、1 ミリ秒 過ぎたら取り直す。寿命は retention.lineProfileHours', async () => {
  const line = fakeLine();
  const { roster, env } = await make({ config: { retention: { lineProfileHours: 2 } }, parts: { lineClient: line } });
  await roster.join(R1, [U1]);
  await roster.resolveNames({ type: 'room', id: R1 }, [U1]);
  assert.deepEqual(line.calls[0], { type: 'room', conversationId: R1, userId: U1 });
  env.AAFC_NOW = '2030-01-12T05:15:00.000Z';
  await roster.resolveNames({ type: 'room', id: R1 }, [U1]);
  assert.equal(line.calls.length, 1);
  env.AAFC_NOW = '2030-01-12T05:15:00.001Z';
  await roster.resolveNames({ type: 'room', id: R1 }, [U1]);
  assert.equal(line.calls.length, 2);
});

test('表示名: プロフィールが取れない時は名前なしで進み、過ぎた控えを落とす', async () => {
  const line = fakeLine({ names: { [U1]: 'みどり' } });
  const { roster, env, diags } = await make({ parts: { lineClient: line } });
  await roster.observe(G1, U1);
  await roster.resolveNames({ type: 'group', id: G1 }, [U1]);
  env.AAFC_NOW = '2030-01-14T03:15:00.000Z';
  line.memberProfile = async () => {
    throw Object.assign(new Error('x'), { reason: 'line_api_error' });
  };
  const names = await roster.resolveNames({ type: 'group', id: G1 }, [U1]);
  assert.equal(names.get(U1), null);
  assert.equal((await roster.get(G1)).members[U1].displayName, null);
  assert.deepEqual(diags.map((d) => d.fields), [{ reason: 'line_api_error' }]);
});

test('表示名: 404(null)と部品が無い時は null。取れなかった人は少しの間 取り直さない', async () => {
  const line = fakeLine({ missing: [U1] });
  const { roster, env } = await make({ parts: { lineClient: line } });
  await roster.observe(G1, U1);
  assert.equal((await roster.resolveNames({ type: 'group', id: G1 }, [U1])).get(U1), null);
  assert.equal((await roster.resolveNames({ type: 'group', id: G1 }, [U1])).get(U1), null);
  assert.equal(line.calls.length, 1);
  env.AAFC_NOW = '2030-01-12T03:30:00.000Z';
  await roster.resolveNames({ type: 'group', id: G1 }, [U1]);
  assert.equal(line.calls.length, 2);

  const bare = await make();
  await bare.roster.observe(G1, U1);
  assert.equal((await bare.roster.resolveNames({ type: 'group', id: G1 }, [U1])).get(U1), null);
});

test('表示名: 出た人と名簿に居ない人は取りに行かない', async () => {
  const line = fakeLine();
  const { roster } = await make({ parts: { lineClient: line } });
  await roster.join(G1, [U1, U2]);
  await roster.left(G1, [U2]);
  const names = await roster.resolveNames({ type: 'group', id: G1 }, [U1, U2, U3]);
  assert.deepEqual([...names.keys()], [U1, U2, U3]);
  assert.equal(names.get(U2), null);
  assert.equal(names.get(U3), null);
  assert.deepEqual(line.calls.map((c) => c.userId), [U1]);
});

test('表示名: 同時に 12 人ぶんを取り直す(並びは崩れず、全員の控えが残る)', async () => {
  const line = fakeLine();
  const { roster } = await make({ parts: { lineClient: line } });
  const ids = Array.from({ length: 12 }, (_, i) => user(i.toString(16)));
  await roster.join(G1, ids);
  const names = await roster.resolveNames({ type: 'group', id: G1 }, ids);
  assert.equal(names.size, 12);
  assert.equal(line.calls.length, 12);
  const doc = await roster.get(G1);
  assert.equal(ids.every((id) => doc.members[id].displayName?.value === `name-${id.slice(1, 5)}`), true);
});

test('表示名: 記号・改行・波かっこ・長い名前は、そのまま(長い物は 200 字で切って)控える', async () => {
  const tricky = '佐藤 "さん" {x} {{y}}\n2 行目 \\ / 🍎';
  const long = 'あ'.repeat(300);
  const line = fakeLine({ names: { [U1]: tricky, [U2]: long } });
  const { roster } = await make({ parts: { lineClient: line } });
  await roster.join(G1, [U1, U2]);
  const names = await roster.resolveNames({ type: 'group', id: G1 }, [U1, U2]);
  assert.equal(names.get(U1), tricky);
  assert.equal(names.get(U2).length, 200);
  const doc = await roster.get(G1);
  assert.equal(doc.members[U1].displayName.value, tricky);
  assert.equal(doc.members[U2].displayName.value.length, 200);
});

test('表示名を落とす: 全部の名簿の控えを消し、行(ID と時刻と居る/出た)は残す', async () => {
  const line = fakeLine();
  const { roster } = await make({ parts: { lineClient: line } });
  await roster.join(G1, [U1, U2]);
  await roster.join(G2, [U1]);
  await roster.resolveNames({ type: 'group', id: G1 }, [U1, U2]);
  await roster.resolveNames({ type: 'group', id: G2 }, [U1]);
  assert.deepEqual(await roster.dropNames(U1), { rosters: 2, dropped: 2 });
  const g1 = await roster.get(G1);
  assert.equal(g1.members[U1].displayName, null);
  assert.equal(g1.members[U1].present, true);
  assert.equal(g1.members[U1].firstSeenAt, T0);
  assert.notEqual(g1.members[U2].displayName, null);
  assert.deepEqual(await roster.dropNames(U1), { rosters: 2, dropped: 0 });
  assert.deepEqual(await roster.dropNames(U3), { rosters: 0, dropped: 0 });
});

test('会話の一覧と名前の索引: 同じ人が複数の名簿に居る時は、新しい控えの名前', async () => {
  const line = fakeLine({ names: { [U1]: '古い名前' } });
  const { roster, env } = await make({ parts: { lineClient: line } });
  await roster.join(G1, [U1]);
  await roster.join(G2, [U1]);
  await roster.left(G2, [U1]);
  await roster.resolveNames({ type: 'group', id: G1 }, [U1]);
  env.AAFC_NOW = '2030-01-12T04:00:00.000Z';
  await roster.join(G2, [U1]);
  line.memberProfile = async () => ({ displayName: '新しい名前' });
  await roster.resolveNames({ type: 'group', id: G2 }, [U1]);
  assert.deepEqual(await roster.conversationsOf(U1), [
    { conversationId: G1, present: true },
    { conversationId: G2, present: true },
  ]);
  assert.equal((await roster.nameIndex()).get(U1), '新しい名前');
  assert.deepEqual(await roster.conversationsOf('x'), []);
});

test('索引と会話の一覧は、過ぎた控えを返さない', async () => {
  const line = fakeLine();
  const { roster, env } = await make({ parts: { lineClient: line } });
  await roster.join(G1, [U1]);
  await roster.resolveNames({ type: 'group', id: G1 }, [U1]);
  assert.equal((await roster.nameIndex()).size, 1);
  env.AAFC_NOW = '2030-01-14T00:00:00.000Z';
  assert.equal((await roster.nameIndex()).size, 0);
  assert.equal(roster.nameOf((await roster.get(G1)).members[U1]), null);
});

test('同時の書き込み: 30 人が同時に話しても、名簿に全員が残る', async () => {
  const { roster, schema } = await make();
  const distinct = Array.from({ length: 30 }, (_, i) => `U${i.toString(16).padStart(32, '0')}`);
  const results = await Promise.all(distinct.map((id) => roster.observe(G1, id)));
  assert.equal(results.every((r) => r.added === true), true);
  const doc = await roster.get(G1);
  assert.equal(Object.keys(doc.members).length, 30);
  assert.equal(schema.validate('roster', doc).ok, true);
});

test('同時の書き込み: 同じ人が同時に話しても、足されるのは 1 回だけ', async () => {
  const { roster } = await make();
  const results = await Promise.all(Array.from({ length: 10 }, () => roster.observe(G1, U1)));
  assert.equal(results.filter((r) => r.added).length, 1);
  assert.equal(Object.keys((await roster.get(G1)).members).length, 1);
});

test('同時の書き込み: 別の process 6 つが同じ名簿に書いても、全員が残る', async () => {
  const { home, roster } = await make();
  const dir = await mkdtemp(join(tmpdir(), 'aafc-roster-child-'));
  temps.push(dir);
  const script = join(dir, 'child.mjs');
  await writeFile(
    script,
    `import { createStore } from ${JSON.stringify(URLS.store)};
import { createClock } from ${JSON.stringify(URLS.clock)};
import { createSchema } from ${JSON.stringify(URLS.schema)};
import * as reasons from ${JSON.stringify(URLS.reasons)};
import { createRoster } from ${JSON.stringify(URLS.roster)};
const [home, conversationId, userId] = process.argv.slice(2);
const ctx = { store: createStore(home), clock: createClock({ home, env: process.env }), schema: createSchema(), reasons };
const result = await createRoster(ctx).observe(conversationId, userId);
process.stdout.write(JSON.stringify(result));
`,
  );
  const ids = Array.from({ length: 6 }, (_, i) => `U${(i + 1).toString(16).padStart(32, '0')}`);
  const runs = ids.map(
    (id) =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [script, home, G1, id], {
          env: { ...process.env, AAFC_TEST_MODE: '1', AAFC_NOW: T0 },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let out = '';
        child.stdout.on('data', (d) => (out += d));
        child.on('error', reject);
        child.on('close', (code) => resolve({ code, out }));
      }),
  );
  const done = await Promise.all(runs);
  assert.deepEqual(done.map((d) => d.code), [0, 0, 0, 0, 0, 0]);
  assert.deepEqual(Object.keys((await roster.get(G1)).members).sort(), ids);
});

test('止まった書き手: 古い錠は外して書ける。生きている錠は store_busy で、書き換えない', async () => {
  const { roster, home, ctx } = await make({ storeOptions: { limits: { lockTimeoutMs: 200, lockPollMs: 5 } } });
  const lockDir = join(home, 'state', 'locks', `roster-${G1}.lock`);
  await mkdir(lockDir, { recursive: true });
  const ownerFile = join(lockDir, 'owner.json');
  await writeFile(ownerFile, JSON.stringify({ pid: 99999999, token: 'dead', at: '2030-01-01T00:00:00.000Z' }));
  const old = new Date(Date.now() - 120000);
  await utimes(ownerFile, old, old);
  assert.deepEqual(await roster.observe(G1, U1), { added: true });

  const held = await ctx.store.acquireLock(`roster-${G1}`);
  await rejectsWith(roster.observe(G1, U2), 'store_busy');
  assert.deepEqual(Object.keys((await roster.get(G1)).members), [U1]);
  await held.release();
  assert.deepEqual(await roster.observe(G1, U2), { added: true });
});

test('壊れた名簿は store_error で断り、途中の一時ファイルは見ない', async () => {
  const { roster, home } = await make();
  await roster.observe(G1, U1);
  await writeFile(join(home, 'state', 'roster', `.${G1}.json.tmp-1-abcd`), '{"half":');
  assert.equal((await roster.get(G1)).members[U1].present, true);
  await writeFile(join(home, 'state', 'roster', `${G2}.json`), '{"schema":"aafc-roster/1"}');
  await rejectsWith(roster.get(G2), 'store_error');
  await rejectsWith(roster.observe(G2, U1), 'store_error');
  await writeFile(join(home, 'state', 'roster', `${R1}.json`), 'not json');
  await rejectsWith(roster.get(R1), 'store_error');
  await writeFile(join(home, 'state', 'roster', `C${'4'.repeat(32)}.json`), JSON.stringify({ schema: 'aafc-roster/1', conversationId: G1, members: {}, updatedAt: T0 }));
  await rejectsWith(roster.get(`C${'4'.repeat(32)}`), 'store_error');
});

test('部品の作り方: 要る物が無ければ TypeError。工場の中で ctx.parts を読まない', () => {
  assert.throws(() => createRoster({}), TypeError);
  assert.throws(() => createRoster(null), TypeError);
  const base = { store: {}, clock: {}, schema: {}, reasons: {} };
  const ctx = { ...base };
  Object.defineProperty(ctx, 'parts', {
    get() {
      throw new Error('工場の中で読んだ');
    },
  });
  assert.doesNotThrow(() => createRoster(ctx));
});

test('読み込む物: node: の標準だけ(ほかの部品も芯も import しない)', async () => {
  const source = await readFile(fileURLToPath(new URL('../lib/parts/roster.mjs', import.meta.url)), 'utf8');
  const specs = [...source.matchAll(/^\s*import\s[^'"]*['"]([^'"]+)['"]/gm)].map((m) => m[1]);
  assert.deepEqual(specs.filter((s) => !s.startsWith('node:')), []);
});

test('出来事の順: 出た後に届いた古い入り・同じ時刻・番号だけ違う入り・時刻の無い入りは、その人の行を戻さない。新しい入りは戻す', async () => {
  const { roster, ctx } = await make();
  const T = Date.parse('2030-01-12T03:00:00.000Z');
  const A = `01J${'A'.repeat(23)}`;
  assert.deepEqual((await roster.join(G1, [U1, U2], { at: T, eventId: A })).userIds, [U1, U2]);
  await roster.left(G1, [U1], { at: T + 1000, eventId: `01L${'B'.repeat(23)}` });
  for (const [name, order] of [
    ['古い入りの再送(同じ番号)', { at: T, eventId: A }],
    ['出たより古い入り', { at: T + 500, eventId: `01J${'C'.repeat(23)}` }],
    ['同じ時刻・番号だけ違う', { at: T + 1000, eventId: `01J${'D'.repeat(23)}` }],
    ['時刻の無い入り', { at: null, eventId: null }],
    ['順の無い呼び方', undefined],
  ]) {
    const r = await roster.join(G1, [U1], order);
    assert.deepEqual(r.userIds, [], name);
    assert.equal((await roster.get(G1)).members[U1].present, false, name);
  }
  const fresh = createRoster(ctx);
  assert.deepEqual((await fresh.join(G1, [U1], { at: T + 900, eventId: `01J${'E'.repeat(23)}` })).userIds, [], '起こし直しの後も同じ');
  assert.deepEqual((await fresh.join(G1, [U1], { at: T + 2000, eventId: `01J${'F'.repeat(23)}` })).userIds, [U1]);
  const row = (await roster.get(G1)).members[U1];
  assert.equal(row.present, true);
  assert.deepEqual(row.membership, { joinAt: T + 2000, joinEventId: `01J${'F'.repeat(23)}`, leaveAt: T + 1000, leaveEventId: `01L${'B'.repeat(23)}` });
  assert.equal((await roster.get(G1)).members[U2].present, true, 'ほかの人は変えない');
  assert.equal(ctx.schema.validate('roster', await roster.get(G1)).ok, true);
});
