import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as reasons from '../lib/core/reasons.mjs';
import { createStore } from '../lib/core/store.mjs';
import { createClock } from '../lib/core/clock.mjs';
import { createSchema } from '../lib/core/schema.mjs';
import { mergeConfig } from '../lib/core/config.mjs';
import { createPeople } from '../lib/parts/people.mjs';

const T0 = '2030-01-12T03:15:00.000Z';
const user = (c) => `U${c.repeat(32)}`;
const U1 = user('a');
const U2 = user('b');
const U3 = user('c');
const G1 = `C${'1'.repeat(32)}`;
const G2 = `C${'2'.repeat(32)}`;
const R1 = `R${'3'.repeat(32)}`;
const CLI_MD = readFileSync(new URL('../../spec/cli.md', import.meta.url), 'utf8');
const PEOPLE_SRC = fileURLToPath(new URL('../lib/parts/people.mjs', import.meta.url));

const temps = [];
after(async () => {
  for (const dir of temps) await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
});

async function make({ config = {}, storeOptions, parts = {}, now = T0 } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'aafc-people-'));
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
  return { ctx, home, env, diags, store: ctx.store, schema: ctx.schema, people: createPeople(ctx) };
}

function fakeLine({ names = {} } = {}) {
  const calls = [];
  return {
    calls,
    async memberProfile(type, conversationId, userId) {
      calls.push({ type, conversationId, userId });
      return { displayName: names[userId] ?? `name-${userId.slice(1, 5)}` };
    },
    async botInfo() {
      return { userId: user('e'), displayName: 'bot' };
    },
  };
}

function fakeHandoff({ failWith = null } = {}) {
  const calls = [];
  const open = new Map();
  return {
    calls,
    async createTask(conversation, payload) {
      calls.push({ conversation, payload });
      if (failWith) throw failWith;
      if (open.has(conversation.id)) return { id: open.get(conversation.id), created: false };
      const id = `t-20300112-031500-${calls.length.toString(16).padStart(6, '0')}`;
      open.set(conversation.id, id);
      return { id, created: true };
    },
  };
}

function fakeContext(byConversation) {
  return {
    async get(conversationId) {
      return byConversation[conversationId] ?? null;
    },
  };
}

const CONTEXT_OK = { contract: 'context-provider/1', status: 'ok', matchedBy: 'name-exact', text: '履歴の本文', messages: [{ at: T0, speaker: 'みどり', text: 'こんにちは' }] };
const group = (id) => ({ type: 'group', id });

async function readAll(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await readAll(path)));
    else out.push(`${entry.name}\n${await readFile(path, 'utf8')}`);
  }
  return out;
}

async function refuses(promise, word, { exit } = {}) {
  await assert.rejects(promise, (err) => {
    assert.equal(err.reason, word);
    assert.equal(err.exitCode, exit ?? reasons.exitFor(word));
    return true;
  });
}

const PROVIDER = { source: 'provider', conversationId: G1 };

// 観測済みの人 2 人(G1)を用意して、プロフィールを書く。
async function seeded(options) {
  const made = await make(options);
  await made.people.observe(group(G1), U1);
  await made.people.observe(group(G1), U2);
  return made;
}

test('部品の口: 付録「部品の口」の people の名前と引数の数が、実物と同じ', () => {
  const start = CLI_MD.indexOf('**people**');
  assert.ok(start >= 0);
  const rest = CLI_MD.slice(start + 2);
  const section = rest.slice(0, rest.indexOf('\n**') === -1 ? undefined : rest.indexOf('\n**'));
  const rows = section.split('\n').filter((line) => line.startsWith('| `') && !line.startsWith('| `ctx'));
  const documented = [];
  for (const row of rows) {
    const cell = row.split('|')[1];
    for (const m of cell.matchAll(/`([A-Za-z]+)\(([^`]*)\)`/g)) {
      let depth = 0;
      let count = 0;
      let seen = false;
      for (const ch of m[2]) {
        if (ch === '{') depth += 1;
        else if (ch === '}') depth -= 1;
        else if (ch === ',' && depth === 0) count += 1;
        if (!/\s/.test(ch)) seen = true;
      }
      documented.push({ name: m[1], count: seen ? count + 1 : 0, text: m[2] });
    }
  }
  assert.deepEqual(documented.map((d) => d.name), ['observe', 'memberJoined', 'memberLeft', 'blockFor', 'validateMentions', 'set', 'get', 'list', 'forget', 'ensureBuildTask', 'knowsConversation', 'conversationsOf']);
  const source = readFileSync(PEOPLE_SRC, 'utf8');
  return make().then(({ people }) => {
    for (const d of documented) {
      assert.equal(typeof people[d.name], 'function', d.name);
      assert.equal(people[d.name].length, d.count, `${d.name} の引数の数`);
      for (const key of d.text.match(/\{([^}]*)\}/)?.[1].split(',').map((k) => k.trim()) ?? []) assert.equal(source.includes(key), true, key);
    }
  });
});

test('部品の作り方: 要る物が無ければ TypeError。工場の中で ctx.parts を読まない', async () => {
  assert.throws(() => createPeople({}), TypeError);
  const { ctx } = await make();
  const { store, clock, config, schema, reasons: r } = ctx;
  for (const missing of ['store', 'clock', 'config', 'schema', 'reasons']) {
    assert.throws(() => createPeople({ store, clock, config, schema, reasons: r, [missing]: undefined }), TypeError);
  }
  const probe = { store, clock, config, schema, reasons: r };
  Object.defineProperty(probe, 'parts', {
    get() {
      throw new Error('工場の中で読んだ');
    },
  });
  assert.doesNotThrow(() => createPeople(probe));
});

test('読み込む物: node: の標準と同じ置き場の roster だけ。芯のファイルを直に読まない', () => {
  const source = readFileSync(PEOPLE_SRC, 'utf8');
  const specs = [...source.matchAll(/^\s*import\s[^'"]*['"]([^'"]+)['"]/gm)].map((m) => m[1]);
  assert.deepEqual(specs.filter((s) => !s.startsWith('node:')), ['./roster.mjs']);
  assert.equal(/Date\.now\(/.test(source), false);
});

test('観測: 初めての人は名簿に足され、seen の記録が ID と状態だけで作られる', async () => {
  const { people, store, schema } = await make();
  assert.deepEqual(await people.observe(group(G1), U1), { added: true });
  const seen = await store.readJson(`state/people/${U1}.json`);
  assert.deepEqual(seen, { schema: 'aafc-person/1', userId: U1, status: 'seen', updatedAt: T0, rev: 1 });
  assert.equal(schema.validate('person', seen).ok, true);
  const roster = await store.readJson(`state/roster/${G1}.json`);
  assert.equal(roster.members[U1].present, true);
  assert.deepEqual(await people.get(U1), seen);
});

test('観測: 2 回目は記録を作り直さず、別の会話でも同じ 1 枚。複数人トークも名簿に載る', async () => {
  const { people, env, store } = await make();
  await people.observe(group(G1), U1);
  env.AAFC_NOW = '2030-01-12T05:00:00.000Z';
  assert.deepEqual(await people.observe(group(G1), U1), { added: false });
  assert.deepEqual(await people.observe(group(G2), U1), { added: true });
  assert.deepEqual(await people.observe({ type: 'room', id: R1 }, U1), { added: true });
  const seen = await people.get(U1);
  assert.equal(seen.updatedAt, T0);
  assert.equal(seen.rev, 1);
  assert.deepEqual(await store.list('state/people'), [`${U1}.json`]);
  assert.deepEqual((await people.conversationsOf(U1)).map((c) => c.conversationId).sort(), [G1, G2, R1].sort());
});

test('観測: 1 対 1 は名簿も記録も作らない。形の違う会話と ID は、理由の語つきで何も書かない', async () => {
  const { people, home } = await make();
  assert.deepEqual(await people.observe({ type: 'user', id: U1 }, U1), { added: false });
  assert.deepEqual(await people.observe({ type: 'group', id: R1 }, U1), { added: false, reason: 'usage_invalid' });
  assert.deepEqual(await people.observe({ type: 'group', id: G1 }, 'U1'), { added: false, reason: 'usage_invalid' });
  assert.deepEqual(await people.observe(null, U1), { added: false, reason: 'usage_invalid' });
  assert.deepEqual(await people.observe(group(G1), undefined), { added: false, reason: 'usage_invalid' });
  assert.deepEqual(await people.memberJoined({ type: 'user', id: U1 }, [U1]), { changed: false, reason: 'usage_invalid' });
  assert.deepEqual(await people.memberLeft(null, [U1]), { changed: false, reason: 'usage_invalid' });
  assert.deepEqual(await readdir(home), ['.test-home']);
});

test('観測に本文を渡しても、置き場のどこにも書かれない(置き場の全部を読んで確かめる)', async () => {
  const { people, home } = await make({ parts: { lineClient: fakeLine() } });
  const marker = 'SECRET-BODY-TEXT-ZZZ';
  await people.observe({ type: 'group', id: G1, name: marker, text: marker, body: marker }, U1, marker, { text: marker });
  await people.memberJoined({ type: 'group', id: G1, text: marker }, [U2], marker);
  await people.blockFor({ source: { type: 'group', groupId: G1, userId: U1 }, message: { type: 'text', text: marker } });
  const files = (await readAll(home)).join('\n');
  assert.equal(files.includes(marker), false);
});

test('人が入った・出た出来事: 入った人は seen で名簿に載り、出た人は行を残して present が false', async () => {
  const { people, store } = await make();
  assert.deepEqual(await people.memberJoined(group(G1), [U1, U2, 'bad']), { changed: true });
  assert.equal((await people.get(U1)).status, 'seen');
  assert.equal((await people.get(U2)).status, 'seen');
  assert.deepEqual(await people.memberLeft(group(G1), [U2]), { changed: true });
  const roster = await store.readJson(`state/roster/${G1}.json`);
  assert.equal(roster.members[U2].present, false);
  assert.notEqual(await people.get(U2), null);
  assert.deepEqual(await people.memberLeft(group(G1), [U2]), { changed: false });
  assert.deepEqual(await people.memberJoined(group(G1), []), { changed: false });
});

test('書く: 根拠つきで全部の欄を書くと profiled になり、版が 1 つ進み、schema に合う', async () => {
  const { people, schema, store } = await seeded();
  const written = await people.set(
    U1,
    {
      fields: { addressAs: 'みどりさん', relationToOwner: '家族', role: '週末の予定の取りまとめ', distance: 'close', notes: ['朝は返事が早い', '猫を飼っている'], [`perConversation.${G1}`]: ['この会話では幹事'] },
      basis: { source: 'owner-said', conversationId: G1 },
    },
    { rev: 1 },
  );
  assert.equal(written.status, 'profiled');
  assert.equal(written.rev, 2);
  assert.equal(written.updatedAt, T0);
  assert.equal(written.addressAs, 'みどりさん');
  assert.deepEqual(written.notes, ['朝は返事が早い', '猫を飼っている']);
  assert.deepEqual(written.perConversation, { [G1]: { notes: ['この会話では幹事'] } });
  assert.deepEqual(
    written.basis.map((b) => [b.field, b.source, b.at, b.conversationId]),
    ['addressAs', 'relationToOwner', 'role', 'distance', 'notes', `perConversation.${G1}`].map((f) => [f, 'owner-said', T0, G1]),
  );
  assert.equal(schema.validate('person', written).ok, true);
  assert.deepEqual(await store.readJson(`state/people/${U1}.json`), written);
  assert.deepEqual(await people.get(U1), written);
});

test('書く: 根拠の出どころは 3 つ。本人の言葉は会話の ID なしでも書ける', async () => {
  const { people } = await seeded();
  const a = await people.set(U1, { fields: { addressAs: 'みどり' }, basis: { source: 'self-said' } }, { rev: 1 });
  assert.deepEqual(a.basis, [{ field: 'addressAs', source: 'self-said', at: T0, conversationId: null }]);
  const b = await people.set(U1, { fields: { role: '会計' }, basis: { source: 'owner-said', conversationId: null } }, { rev: 2 });
  assert.equal(b.basis.at(-1).source, 'owner-said');
  const c = await people.set(U1, { fields: { distance: 'formal' }, basis: { source: 'provider', conversationId: G1 } }, { rev: 3 });
  assert.equal(c.basis.at(-1).conversationId, G1);
});

test('書く: 同じ欄を書き直すと根拠の行は置き換わり、書いていない欄と根拠は残る。notes は並びごと置き換える', async () => {
  const { people, env } = await seeded();
  await people.set(U1, { fields: { addressAs: 'みどりさん', notes: ['一', '二'] }, basis: PROVIDER }, { rev: 1 });
  env.AAFC_NOW = '2030-01-12T06:00:00.000Z';
  const next = await people.set(U1, { fields: { notes: ['三'] }, basis: { source: 'self-said' } }, { rev: 2 });
  assert.deepEqual(next.notes, ['三']);
  assert.equal(next.addressAs, 'みどりさん');
  assert.deepEqual(next.basis.map((b) => [b.field, b.source, b.at]), [
    ['addressAs', 'provider', T0],
    ['notes', 'self-said', '2030-01-12T06:00:00.000Z'],
  ]);
  assert.equal(next.rev, 3);
  assert.equal(next.updatedAt, '2030-01-12T06:00:00.000Z');
});

test('消す: clear は根拠が要らず、欄を空にして根拠の行を外す。会話ごとの覚え書きは丸ごと消える', async () => {
  const { people } = await seeded();
  await people.set(U1, { fields: { addressAs: 'みどりさん', role: '会計', distance: 'close', notes: ['一'], [`perConversation.${G1}`]: ['二'] }, basis: PROVIDER }, { rev: 1 });
  const cleared = await people.set(U1, { clear: ['addressAs', 'distance', 'notes', `perConversation.${G1}`, 'addressAs'] }, { rev: 2 });
  assert.equal(cleared.addressAs, null);
  assert.equal(cleared.distance, null);
  assert.deepEqual(cleared.notes, []);
  assert.deepEqual(cleared.perConversation, {});
  assert.equal(cleared.role, '会計');
  assert.deepEqual(cleared.basis.map((b) => b.field), ['role']);
  assert.equal(cleared.rev, 3);
  assert.equal(cleared.status, 'profiled');
});

test('断られる例: 根拠の無い欄は basis_missing(出どころ無し・provider で会話の ID 無し)で、何も書かない', async () => {
  const { people, store } = await seeded();
  const before = await store.readJson(`state/people/${U1}.json`);
  await refuses(people.set(U1, { fields: { addressAs: 'みどりさん' } }, { rev: 1 }), 'basis_missing');
  await refuses(people.set(U1, { fields: { addressAs: 'みどりさん' }, basis: {} }, { rev: 1 }), 'basis_missing');
  await refuses(people.set(U1, { fields: { addressAs: 'みどりさん' }, basis: { source: null } }, { rev: 1 }), 'basis_missing');
  await refuses(people.set(U1, { fields: { addressAs: 'みどりさん' }, basis: { source: 'provider' } }, { rev: 1 }), 'basis_missing');
  await refuses(people.set(U1, { fields: { addressAs: 'みどりさん' }, basis: { source: 'provider', conversationId: null } }, { rev: 1 }), 'basis_missing');
  assert.deepEqual(await store.readJson(`state/people/${U1}.json`), before);
});

test('断られる例: 版が合わなければ rev_mismatch(終了コード 5)で、書かない', async () => {
  const { people, store } = await seeded();
  await people.set(U1, { fields: { addressAs: 'みどりさん' }, basis: PROVIDER }, { rev: 1 });
  const before = await store.readJson(`state/people/${U1}.json`);
  await refuses(people.set(U1, { fields: { role: '会計' }, basis: PROVIDER }, { rev: 1 }), 'rev_mismatch', { exit: 5 });
  await refuses(people.set(U1, { fields: { role: '会計' }, basis: PROVIDER }, { rev: 9 }), 'rev_mismatch', { exit: 5 });
  assert.deepEqual(await store.readJson(`state/people/${U1}.json`), before);
  await assert.rejects(people.set(U1, { fields: { role: '会計' }, basis: PROVIDER }, { rev: 1 }), (err) => {
    assert.equal(err.detail, 'current 2');
    return true;
  });
});

test('断られる例: 名簿に居ない ID と、観測していない人は person_unknown', async () => {
  const { people, store } = await seeded();
  const patch = { fields: { addressAs: '誰か' }, basis: PROVIDER };
  await refuses(people.set(U3, patch, { rev: 1 }), 'person_unknown');
  await refuses(people.set('U123', patch, { rev: 1 }), 'person_unknown');
  await refuses(people.set(undefined, patch, { rev: 1 }), 'person_unknown');
  // 名簿に載っていない記録の写しがあっても、名簿に居ない人には書かない。
  await store.writeJson(`state/people/${U3}.json`, { schema: 'aafc-person/1', userId: U3, status: 'seen', updatedAt: T0, rev: 1 });
  await refuses(people.set(U3, patch, { rev: 1 }), 'person_unknown');
  assert.equal(await people.get('U123'), null);
  assert.equal(await people.get(undefined), null);
});

test('断られる例: 知らない会話は conversation_unknown(根拠の会話も、会話ごとの覚え書きの会話も、消す欄の会話も)', async () => {
  const { people, store } = await seeded();
  await refuses(people.set(U1, { fields: { addressAs: 'a' }, basis: { source: 'provider', conversationId: G2 } }, { rev: 1 }), 'conversation_unknown');
  await refuses(people.set(U1, { fields: { addressAs: 'a' }, basis: { source: 'self-said', conversationId: 'x' } }, { rev: 1 }), 'conversation_unknown');
  await refuses(people.set(U1, { fields: { [`perConversation.${G2}`]: ['x'] }, basis: PROVIDER }, { rev: 1 }), 'conversation_unknown');
  await refuses(people.set(U1, { clear: [`perConversation.${G2}`] }, { rev: 1 }), 'conversation_unknown');
  // 会話の記録(access が書く)が在れば、1 対 1 の会話も知っている会話。
  await store.writeJson(`state/conversations/${U1}.json`, { schema: 'aafc-conversation/1', id: U1, type: 'user', status: 'active' });
  const ok = await people.set(U1, { fields: { [`perConversation.${U1}`]: ['1 対 1 で聞いた事'] }, basis: { source: 'self-said', conversationId: U1 } }, { rev: 1 });
  assert.deepEqual(ok.perConversation[U1].notes, ['1 対 1 で聞いた事']);
});

test('断られる例: 値の形の違い・空の patch・欄の重なりは person_invalid', async () => {
  const { people, store } = await seeded();
  const before = await store.readJson(`state/people/${U1}.json`);
  const bad = [
    { fields: { distance: 'near' }, basis: PROVIDER },
    { fields: { addressAs: '' }, basis: PROVIDER },
    { fields: { addressAs: '   ' }, basis: PROVIDER },
    { fields: { addressAs: 'あ'.repeat(101) }, basis: PROVIDER },
    { fields: { relationToOwner: 'あ'.repeat(201) }, basis: PROVIDER },
    { fields: { role: 5 }, basis: PROVIDER },
    { fields: { notes: [] }, basis: PROVIDER },
    { fields: { notes: 'text' }, basis: PROVIDER },
    { fields: { notes: ['ok', ''] }, basis: PROVIDER },
    { fields: { notes: ['あ'.repeat(501)] }, basis: PROVIDER },
    { fields: { notes: [3] }, basis: PROVIDER },
    { fields: { [`perConversation.${G1}`]: [] }, basis: PROVIDER },
    { fields: { nickname: 'x' }, basis: PROVIDER },
    { fields: { userId: U2 }, basis: PROVIDER },
    { fields: { 'perConversation.X': ['x'] }, basis: PROVIDER },
    { fields: { addressAs: 'a' }, clear: ['addressAs'], basis: PROVIDER },
    { clear: ['status'] },
    { clear: ['perConversation'] },
    { fields: {}, clear: [] },
    {},
    { fields: [], basis: PROVIDER },
    { fields: { addressAs: 'a' }, clear: 'role', basis: PROVIDER },
    { fields: { addressAs: 'a' }, basis: { source: 'guess', conversationId: G1 } },
    null,
    'text',
    [],
  ];
  for (const patch of bad) await refuses(people.set(U1, patch, { rev: 1 }), 'person_invalid');
  assert.deepEqual(await store.readJson(`state/people/${U1}.json`), before);
});

test('断られる例: 版の指定が無い・整数でない時は usage_invalid', async () => {
  const { people } = await seeded();
  const patch = { fields: { addressAs: 'a' }, basis: PROVIDER };
  for (const opts of [undefined, {}, { rev: 0 }, { rev: '1' }, { rev: 1.5 }, { rev: null }]) {
    await refuses(people.set(U1, patch, opts), 'usage_invalid');
  }
});

test('断られた時の説明に、値(本文・覚え書き・ID)を入れない', async () => {
  const { people } = await seeded();
  const secret = 'SECRET-NOTE-ZZZ';
  const errors = [];
  for (const [patch, opts] of [
    [{ fields: { notes: [secret, ''] }, basis: PROVIDER }, { rev: 1 }],
    [{ fields: { distance: secret }, basis: PROVIDER }, { rev: 1 }],
    [{ fields: { [secret]: 'x' }, basis: PROVIDER }, { rev: 1 }],
    [{ fields: { addressAs: secret }, basis: { source: secret } }, { rev: 1 }],
    [{ fields: { addressAs: secret }, basis: PROVIDER }, { rev: 7 }],
    [{ clear: [secret] }, { rev: 1 }],
  ]) {
    await people.set(U1, patch, opts).catch((err) => errors.push(err));
  }
  assert.equal(errors.length, 6);
  for (const err of errors) {
    assert.equal((err.detail ?? '').includes(secret), false);
    assert.equal((err.detail ?? '').includes(U1), false);
    assert.equal((err.detail ?? '').length <= 200, true);
  }
});

test('流れ込む値: 記号・改行・波かっこ・絵文字・長い文を、そのまま書いて、そのまま読める。上限の 1 字外は断る', async () => {
  const { people } = await seeded();
  const tricky = '"引用" \'single\' \\ / { } {{x}} <tag> & % $ \n2 行目\t🍎👨‍👩‍👧 終わり';
  const long = 'あ'.repeat(500);
  const written = await people.set(
    U1,
    { fields: { addressAs: tricky, relationToOwner: 'あ'.repeat(200), notes: [tricky, long], [`perConversation.${G1}`]: [tricky] }, basis: PROVIDER },
    { rev: 1 },
  );
  assert.equal(written.addressAs, tricky);
  assert.deepEqual(written.notes, [tricky, long]);
  const again = await people.get(U1);
  assert.deepEqual(again, written);
  await refuses(people.set(U1, { fields: { notes: [`${long}あ`] }, basis: PROVIDER }, { rev: 2 }), 'person_invalid');
  await refuses(people.set(U1, { fields: { addressAs: 'あ'.repeat(101) }, basis: PROVIDER }, { rev: 2 }), 'person_invalid');
  const hundred = await people.set(U1, { fields: { addressAs: 'あ'.repeat(100) }, basis: PROVIDER }, { rev: 2 });
  assert.equal(hundred.addressAs.length, 100);
});

test('覚え書きの上限は people.notesCap(既定 20)。会話ごとの覚え書きにも同じ上限', async () => {
  const { people } = await seeded();
  const twenty = Array.from({ length: 20 }, (_, i) => `n${i}`);
  const ok = await people.set(U1, { fields: { notes: twenty }, basis: PROVIDER }, { rev: 1 });
  assert.equal(ok.notes.length, 20);
  await refuses(people.set(U1, { fields: { notes: [...twenty, 'n20'] }, basis: PROVIDER }, { rev: 2 }), 'person_invalid');
  await refuses(people.set(U1, { fields: { [`perConversation.${G1}`]: [...twenty, 'n20'] }, basis: PROVIDER }, { rev: 2 }), 'person_invalid');

  const small = await seeded({ config: { people: { notesCap: 2 } } });
  await small.people.set(U1, { fields: { notes: ['a', 'b'] }, basis: PROVIDER }, { rev: 1 });
  await refuses(small.people.set(U1, { fields: { notes: ['a', 'b', 'c'] }, basis: PROVIDER }, { rev: 2 }), 'person_invalid');
  const none = await seeded({ config: { people: { notesCap: 0 } } });
  await refuses(none.people.set(U1, { fields: { notes: ['a'] }, basis: PROVIDER }, { rev: 1 }), 'person_invalid');
  const noNotes = await none.people.set(U1, { fields: { role: '会計' }, basis: PROVIDER }, { rev: 1 });
  assert.equal(noNotes.role, '会計');
});

test('同時の書き込み: 同じ版で 10 件 同時に書くと、通るのは 1 件だけで、残りは rev_mismatch', async () => {
  const { people } = await seeded();
  const results = await Promise.allSettled(
    Array.from({ length: 10 }, (_, i) => people.set(U1, { fields: { addressAs: `呼び方${i}` }, basis: PROVIDER }, { rev: 1 })),
  );
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  for (const r of results.filter((x) => x.status === 'rejected')) assert.equal(r.reason.reason, 'rev_mismatch');
  const now = await people.get(U1);
  assert.equal(now.rev, 2);
  assert.match(now.addressAs, /^呼び方[0-9]$/);
});

test('同時の書き込み: 観測と書き込みが重なっても、記録は壊れず、書いた中身が残る', async () => {
  const { people, schema } = await seeded();
  const tasks = [
    people.set(U1, { fields: { role: '会計' }, basis: PROVIDER }, { rev: 1 }),
    ...Array.from({ length: 12 }, () => people.observe(group(G1), U1)),
    ...Array.from({ length: 5 }, (_, i) => people.observe(group(G2), `U${(i + 1).toString(16).padStart(32, '0')}`)),
  ];
  await Promise.all(tasks);
  const now = await people.get(U1);
  assert.equal(now.role, '会計');
  assert.equal(schema.validate('person', now).ok, true);
  assert.equal((await people.list()).length, 7);
});

test('止まった書き手: 古い錠は外して書ける。生きている錠は store_busy で、記録を変えない', async () => {
  const { people, home, ctx } = await seeded({ storeOptions: { limits: { lockTimeoutMs: 200, lockPollMs: 5 } } });
  const lockDir = join(home, 'state', 'locks', `people-${U1}.lock`);
  await mkdir(lockDir, { recursive: true });
  const ownerFile = join(lockDir, 'owner.json');
  await writeFile(ownerFile, JSON.stringify({ pid: 99999999, token: 'dead', at: '2030-01-01T00:00:00.000Z' }));
  const old = new Date(Date.now() - 120000);
  await utimes(ownerFile, old, old);
  const first = await people.set(U1, { fields: { role: '会計' }, basis: PROVIDER }, { rev: 1 });
  assert.equal(first.rev, 2);

  const held = await ctx.store.acquireLock(`people-${U1}`);
  await refuses(people.set(U1, { fields: { role: '運転' }, basis: PROVIDER }, { rev: 2 }), 'store_busy');
  await refuses(people.forget(U1), 'store_busy');
  assert.equal((await people.get(U1)).role, '会計');
  await held.release();
  assert.equal((await people.set(U1, { fields: { role: '運転' }, basis: PROVIDER }, { rev: 2 })).role, '運転');
});

test('壊れた記録は store_error で断る(読み書きの途中の一時ファイルは見ない)', async () => {
  const { people, home } = await seeded();
  await writeFile(join(home, 'state', 'people', `.${U1}.json.tmp-1-abcd`), '{"half":');
  assert.equal((await people.get(U1)).status, 'seen');
  assert.equal((await people.list()).length, 2);
  await writeFile(join(home, 'state', 'people', `${U1}.json`), '{"schema":"aafc-person/1","userId":"x"}');
  await refuses(people.get(U1), 'store_error');
  await refuses(people.set(U1, { fields: { role: '会計' }, basis: PROVIDER }, { rev: 1 }), 'store_error');
  await refuses(people.list(), 'store_error');
});

test('表示名は人の記録に入らない: 名簿にだけ在り、記録のファイルを全部読んでも出ない', async () => {
  const line = fakeLine({ names: { [U1]: 'DISPLAY-NAME-ZZZ', [U2]: 'OTHER-NAME-YYY' } });
  const { people, home } = await seeded({ parts: { lineClient: line } });
  await people.set(U1, { fields: { addressAs: 'みどりさん', notes: ['猫が好き'] }, basis: PROVIDER }, { rev: 1 });
  await people.blockFor({ source: { type: 'group', groupId: G1, userId: U1 }, message: { type: 'text', text: 'x' } });
  assert.equal(line.calls.length, 2);
  const record = JSON.stringify(await people.get(U1));
  assert.equal(record.includes('DISPLAY-NAME-ZZZ'), false);
  assert.equal(Object.hasOwn(JSON.parse(record), 'displayName'), false);
  const peopleFiles = (await readAll(join(home, 'state', 'people'))).join('\n');
  assert.equal(peopleFiles.includes('DISPLAY-NAME-ZZZ'), false);
  assert.equal(peopleFiles.includes('OTHER-NAME-YYY'), false);
  const rosterFiles = (await readAll(join(home, 'state', 'roster'))).join('\n');
  assert.equal(rosterFiles.includes('DISPLAY-NAME-ZZZ'), true);
  const listed = await people.list();
  assert.equal(listed.find((p) => p.userId === U1).displayName, 'DISPLAY-NAME-ZZZ');
});

test('一覧: 利用者の ID の順。状態と会話で絞れる。表示名は名簿の生きている控えだけ', async () => {
  const line = fakeLine({ names: { [U1]: 'みどり' } });
  const { people, env } = await make({ parts: { lineClient: line } });
  await people.observe(group(G1), U2);
  await people.observe(group(G1), U1);
  await people.observe(group(G2), U3);
  await people.set(U2, { fields: { distance: 'formal' }, basis: PROVIDER }, { rev: 1 });
  assert.deepEqual((await people.list()).map((p) => p.userId), [U1, U2, U3]);
  assert.deepEqual((await people.list({ status: 'profiled' })).map((p) => p.userId), [U2]);
  assert.deepEqual((await people.list({ status: 'seen' })).map((p) => p.userId), [U1, U3]);
  assert.deepEqual((await people.list({ conversationId: G1 })).map((p) => p.userId), [U1, U2]);
  assert.deepEqual((await people.list({ conversationId: G2, status: 'profiled' })), []);
  assert.deepEqual(await people.list({ conversationId: R1 }), []);
  assert.deepEqual(await people.list({}), await people.list());
  assert.deepEqual((await people.list({ conversationId: G1 })).map((p) => p.displayName), [null, null]);
  await people.blockFor({ source: { type: 'group', groupId: G1, userId: U1 }, message: { type: 'text', text: 'x' } });
  assert.equal((await people.list({ conversationId: G1 })).find((p) => p.userId === U1).displayName, 'みどり');
  env.AAFC_NOW = '2030-01-14T00:00:00.000Z';
  assert.equal((await people.list()).every((p) => p.displayName === null), true);
});

test('断られる例: 一覧の絞りの形が違えば usage_invalid', async () => {
  const { people } = await make();
  await refuses(people.list({ status: 'done' }), 'usage_invalid');
  await refuses(people.list({ conversationId: 'x' }), 'usage_invalid');
  await refuses(people.list({ conversationId: '../x' }), 'usage_invalid');
});

test('忘れる: 記録を消し、名簿の表示名の控えも落とす。名簿の行(ID と時刻と居る/出た)は残る', async () => {
  const line = fakeLine({ names: { [U1]: 'DISPLAY-NAME-ZZZ' } });
  const { people, home, store } = await seeded({ parts: { lineClient: line } });
  await people.set(U1, { fields: { addressAs: 'みどりさん', notes: ['FORGET-ME-NOTE'] }, basis: PROVIDER }, { rev: 1 });
  await people.blockFor({ source: { type: 'group', groupId: G1, userId: U1 }, message: { type: 'text', text: 'x' } });
  assert.deepEqual(await people.forget(U1), { changed: true });
  assert.equal(await people.get(U1), null);
  assert.equal(store.exists(`state/people/${U1}.json`), false);
  const roster = await store.readJson(`state/roster/${G1}.json`);
  assert.deepEqual(roster.members[U1], { firstSeenAt: T0, lastSeenAt: T0, present: true, displayName: null });
  const files = (await readAll(home)).join('\n');
  assert.equal(files.includes('FORGET-ME-NOTE'), false);
  assert.equal(files.includes('DISPLAY-NAME-ZZZ'), false);
  assert.equal((await people.list()).some((p) => p.userId === U1), false);
  // 2 回目は消す物が無い(名簿には居るので、断らず変わらない)。
  assert.deepEqual(await people.forget(U1), { changed: false });
  assert.notEqual(await people.get(U2), null);
});

test('断られる例: 忘れる人が名簿にも記録にも居なければ person_unknown', async () => {
  const { people } = await seeded();
  await refuses(people.forget(U3), 'person_unknown');
  await refuses(people.forget('U123'), 'person_unknown');
  await refuses(people.forget(undefined), 'person_unknown');
});

test('忘れた後に同じ人が話すと、seen の記録が機械で作り直される(中身は空)', async () => {
  const { people } = await seeded();
  await people.set(U1, { fields: { addressAs: 'みどりさん' }, basis: PROVIDER }, { rev: 1 });
  await people.forget(U1);
  assert.deepEqual(await people.observe(group(G1), U1), { added: false });
  const again = await people.get(U1);
  assert.deepEqual(Object.keys(again).sort(), ['rev', 'schema', 'status', 'updatedAt', 'userId']);
  assert.equal(again.status, 'seen');
});

test('手番: seen の人が居て、文脈が在る時だけ 1 件立てる。中身は会話の文脈・名簿(ID と表示名)・今の記録', async () => {
  const handoff = fakeHandoff();
  const line = fakeLine({ names: { [U1]: 'みどり', [U2]: '佐藤' } });
  const { people, schema } = await make({ parts: { lineClient: line, handoff, context: fakeContext({ [G1]: CONTEXT_OK }) } });
  await people.observe(group(G1), U1);
  await people.observe(group(G1), U2);
  await people.set(U2, { fields: { addressAs: '佐藤さん', distance: 'formal', notes: ['取引先'] }, basis: { source: 'owner-said', conversationId: G1 } }, { rev: 1 });
  const result = await people.ensureBuildTask({ type: 'group', id: G1, name: '週末の予定' });
  assert.deepEqual(result, { taskId: 't-20300112-031500-000001', created: true });
  assert.equal(handoff.calls.length, 1);
  const { conversation, payload } = handoff.calls[0];
  assert.deepEqual(conversation, { type: 'group', id: G1, name: '週末の予定' });
  assert.deepEqual(Object.keys(payload).sort(), ['context', 'people', 'roster']);
  assert.deepEqual(payload.context, { text: '履歴の本文', messages: [{ at: T0, speaker: 'みどり', text: 'こんにちは' }] });
  assert.deepEqual(payload.roster, [
    { userId: U1, displayName: 'みどり', present: true },
    { userId: U2, displayName: '佐藤', present: true },
  ]);
  assert.deepEqual(payload.people[0], { userId: U1, status: 'seen', rev: 1, addressAs: null, relationToOwner: null, role: null, distance: null, notes: [], conversationNotes: [] });
  assert.deepEqual(payload.people[1], { userId: U2, status: 'profiled', rev: 2, addressAs: '佐藤さん', relationToOwner: null, role: null, distance: 'formal', notes: ['取引先'], conversationNotes: [] });
  const task = { schema: 'aafc-task/1', id: result.taskId, kind: 'task', task: 'people-build', createdAt: T0, conversation, ...payload, closedAt: null };
  assert.equal(schema.validate('task', task).ok, true);
  // 開いている手番が在れば、同じ番号が返る(作り直さない)。
  assert.deepEqual(await people.ensureBuildTask({ type: 'group', id: G1, name: '週末の予定' }), { taskId: 't-20300112-031500-000001', created: false });
});

test('手番を立てない例: seen が居ない・文脈が無い・文脈が取れていない・1 対 1・名簿が無い・出た人だけが seen', async () => {
  const handoff = fakeHandoff();
  const unavailable = { contract: 'context-provider/1', status: 'unavailable', matchedBy: 'none', text: '', reasonCode: 'no_match' };
  const empty = { contract: 'context-provider/1', status: 'ok', matchedBy: 'id', text: '' };
  const { people } = await make({ parts: { handoff, context: fakeContext({ [G1]: CONTEXT_OK, [G2]: unavailable, [R1]: empty }) } });
  const none = { taskId: null, created: false };
  assert.deepEqual(await people.ensureBuildTask(group(G1)), none);
  await people.observe(group(G1), U1);
  await people.set(U1, { fields: { addressAs: 'みどり' }, basis: PROVIDER }, { rev: 1 });
  assert.deepEqual(await people.ensureBuildTask(group(G1)), none);
  await people.observe(group(G2), U2);
  assert.deepEqual(await people.ensureBuildTask(group(G2)), none);
  await people.observe({ type: 'room', id: R1 }, U2);
  assert.deepEqual(await people.ensureBuildTask({ type: 'room', id: R1 }), none);
  assert.deepEqual(await people.ensureBuildTask({ type: 'user', id: U1 }), none);
  assert.deepEqual(await people.ensureBuildTask(null), none);
  assert.deepEqual(await people.ensureBuildTask({ type: 'group', id: 'x' }), none);
  await people.observe(group(G1), U3);
  await people.memberLeft(group(G1), [U3]);
  assert.deepEqual(await people.ensureBuildTask(group(G1)), none);
  assert.equal(handoff.calls.length, 0);
  await people.memberJoined(group(G1), [U3]);
  assert.equal((await people.ensureBuildTask(group(G1))).created, true);
  assert.equal(handoff.calls.length, 1);
});

test('手番: 手番の部品が無い・失敗する時は、立てずに理由を記録して進む', async () => {
  const noHandoff = await make({ parts: { context: fakeContext({ [G1]: CONTEXT_OK }) } });
  await noHandoff.people.observe(group(G1), U1);
  assert.deepEqual(await noHandoff.people.ensureBuildTask(group(G1)), { taskId: null, created: false });
  assert.deepEqual(noHandoff.diags.map((d) => d.fields), [{ reason: 'handoff_missing' }]);

  const failing = fakeHandoff({ failWith: new reasons.ReasonError('store_error', 'x') });
  const broken = await make({ parts: { handoff: failing, context: fakeContext({ [G1]: CONTEXT_OK }) } });
  await broken.people.observe(group(G1), U1);
  assert.deepEqual(await broken.people.ensureBuildTask(group(G1)), { taskId: null, created: false });
  assert.deepEqual(broken.diags.map((d) => d.fields), [{ reason: 'store_error' }]);

  const bug = fakeHandoff({ failWith: new TypeError('部品の中の誤り') });
  const bugged = await make({ parts: { handoff: bug, context: fakeContext({ [G1]: CONTEXT_OK }) } });
  await bugged.people.observe(group(G1), U1);
  await assert.rejects(bugged.people.ensureBuildTask(group(G1)), TypeError);
});

test('観測の失敗は投げず、理由の語を返して記録する(置き場が詰まっている時)', async () => {
  const { people, ctx, diags } = await make({ storeOptions: { limits: { lockTimeoutMs: 100, lockPollMs: 5 } } });
  const held = await ctx.store.acquireLock(`roster-${G1}`);
  assert.deepEqual(await people.observe(group(G1), U1), { added: false, reason: 'store_busy' });
  assert.deepEqual(await people.memberJoined(group(G1), [U1]), { changed: false, reason: 'store_busy' });
  assert.deepEqual(await people.memberLeft(group(G1), [U1]), { changed: false, reason: 'store_busy' });
  await held.release();
  assert.equal(diags.length, 3);
  assert.equal(await people.get(U1), null);
  assert.deepEqual(await people.observe(group(G1), U1), { added: true });
});
