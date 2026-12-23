import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as reasons from '../lib/core/reasons.mjs';
import { createStore } from '../lib/core/store.mjs';
import { createClock } from '../lib/core/clock.mjs';
import { createSchema } from '../lib/core/schema.mjs';
import { mergeConfig } from '../lib/core/config.mjs';
import { createPeople } from '../lib/parts/people.mjs';

const T0 = '2030-01-12T03:15:00.000Z';
const uid = (n) => `U${n.toString(16).padStart(32, '0')}`;
const user = (c) => `U${c.repeat(32)}`;
const OWNER = user('a');
const MIDORI = user('b');
const SATO = user('c');
const OTHER = user('d');
const BOT = user('e');
const G1 = `C${'1'.repeat(32)}`;
const G2 = `C${'2'.repeat(32)}`;
const R1 = `R${'3'.repeat(32)}`;
const PROVIDER = { source: 'provider', conversationId: G1 };

const temps = [];
after(async () => {
  for (const dir of temps) await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
});

async function make({ config = {}, parts = {}, now = T0 } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'aafc-block-'));
  temps.push(home);
  await writeFile(join(home, '.test-home'), '');
  const env = { AAFC_TEST_MODE: '1', AAFC_NOW: now };
  const diags = [];
  const ctx = {
    home,
    config: mergeConfig(config),
    store: createStore(home),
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

function fakeLine({ names = {}, failing = [], botFails = false } = {}) {
  const calls = { profile: [], bot: 0 };
  return {
    calls,
    async memberProfile(type, conversationId, userId) {
      calls.profile.push({ type, conversationId, userId });
      if (failing.includes(userId)) throw Object.assign(new Error('line_api_error'), { reason: 'line_api_error' });
      return { displayName: names[userId] ?? `name-${userId.slice(1, 5)}` };
    },
    async botInfo() {
      calls.bot += 1;
      if (botFails) throw Object.assign(new Error('line_api_error'), { reason: 'line_api_error' });
      return { userId: BOT, displayName: 'bot' };
    },
  };
}

function fakeHandoff() {
  const calls = [];
  return {
    calls,
    async createTask(conversation, payload) {
      calls.push({ conversation, payload });
      return { id: `t-20300112-031500-${calls.length.toString(16).padStart(6, '0')}`, created: true };
    },
  };
}

const CONTEXT = { contract: 'context-provider/1', status: 'ok', matchedBy: 'name-exact', text: '履歴の本文', messages: [] };
const group = (id) => ({ type: 'group', id });
const mention = (userId, extra = {}) => ({ type: 'user', userId, index: 0, length: 5, ...extra });

function groupEvent({ groupId = G1, userId, mentionees, text = 'みなさん、こんにちは' } = {}) {
  return {
    type: 'message',
    timestamp: 1893553200000,
    source: { type: 'group', groupId, ...(userId ? { userId } : {}) },
    message: { type: 'text', id: '1', text, ...(mentionees ? { mention: { mentionees } } : {}) },
  };
}

function questionWith(people, conversation = { type: 'group', id: G1, name: null }, requesterUserId = null) {
  return {
    schema: 'aafc-question/1',
    id: 'q-20300112-031500-1a2b3c',
    kind: 'question',
    receivedAt: T0,
    eventTimestamp: T0,
    conversation,
    requesterUserId,
    text: 'こんにちは',
    webhookEventId: 'event-1',
    followUps: [],
    lastActivityAt: T0,
    speechStyle: 'formal',
    threadHistory: [],
    contextExcerpt: null,
    people,
    closedAt: null,
    closeReason: null,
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

async function standing(options) {
  const made = await make(options);
  for (const id of [OWNER, MIDORI, SATO]) await made.people.observe(group(G1), id);
  await made.people.set(MIDORI, { fields: { addressAs: 'みどりさん', relationToOwner: '家族', role: '週末の幹事', distance: 'close', notes: ['朝は早い'], [`perConversation.${G1}`]: ['この会話の幹事'] }, basis: PROVIDER }, { rev: 1 });
  return made;
}

test('質問へ入れる人の欄: 呼んだ人・メンションされた人・ほかの人の一覧。質問の schema に合う', async () => {
  const access = { isOwner: (id) => id === OWNER };
  const { people, schema } = await standing({ parts: { access, lineClient: fakeLine({ names: { [MIDORI]: 'みどり', [OWNER]: '持ち主の名前' } }) } });
  const block = await people.blockFor(groupEvent({ userId: OWNER, mentionees: [mention(MIDORI, { isSelf: false })] }));
  assert.deepEqual(Object.keys(block), ['requester', 'mentioned', 'roster']);
  assert.deepEqual(block.requester, {
    userId: OWNER,
    displayName: '持ち主の名前',
    isOwner: true,
    mentionable: true,
    recordStatus: 'seen',
    record: { addressAs: null, relationToOwner: null, role: null, distance: null, notes: [], conversationNotes: [] },
  });
  assert.deepEqual(block.mentioned, [
    {
      userId: MIDORI,
      displayName: 'みどり',
      isOwner: false,
      mentionable: true,
      recordStatus: 'profiled',
      record: { addressAs: 'みどりさん', relationToOwner: '家族', role: '週末の幹事', distance: 'close', notes: ['朝は早い'], conversationNotes: ['この会話の幹事'] },
    },
  ]);
  assert.deepEqual(block.roster, [{ userId: SATO, displayName: 'name-cccc', addressAs: null, relationToOwner: null, distance: null, mentionable: true }]);
  assert.equal(schema.validate('question', questionWith(block, { type: 'group', id: G1, name: null }, OWNER)).ok, true);
});

test('話した人の ID が付かない発話では requester は null。メンションと一覧は出る', async () => {
  const { people, schema } = await standing();
  const block = await people.blockFor(groupEvent({ mentionees: [mention(SATO)] }));
  assert.equal(block.requester, null);
  assert.deepEqual(block.mentioned.map((m) => m.userId), [SATO]);
  assert.deepEqual(block.roster.map((r) => r.userId).sort(), [OWNER, MIDORI].sort());
  assert.equal(schema.validate('question', questionWith(block)).ok, true);
  const plain = await people.blockFor(groupEvent({}));
  assert.equal(plain.requester, null);
  assert.deepEqual(plain.mentioned, []);
  assert.equal(plain.roster.length, 3);
});

test('メンションされた人: bot(isSelf)・全員あて・名前の無い相手は除き、重ならず、20 人まで', async () => {
  const { people } = await standing({ parts: { lineClient: fakeLine() } });
  const block = await people.blockFor(
    groupEvent({
      userId: OWNER,
      mentionees: [mention(BOT, { isSelf: true }), { type: 'all', index: 0, length: 4 }, mention(SATO, { isSelf: false }), mention(SATO, { isSelf: false }), { type: 'user', index: 1, length: 2 }, mention('Ubad', { isSelf: false }), mention(OWNER, { isSelf: false })],
    }),
  );
  assert.deepEqual(block.mentioned.map((m) => m.userId), [SATO, OWNER]);
  assert.equal(block.roster.length, 1);
  assert.equal(block.roster[0].userId, MIDORI);

  const many = Array.from({ length: 25 }, (_, i) => mention(uid(i + 100), { isSelf: false }));
  const capped = await people.blockFor(groupEvent({ userId: OWNER, mentionees: many }));
  assert.equal(capped.mentioned.length, 20);
});

test('bot の見分け: isSelf の欄が無い形の時は、bot の情報の ID と比べる(取れなければ除かず、投げない)', async () => {
  const line = fakeLine();
  const { people } = await standing({ parts: { lineClient: line } });
  const noFlag = [{ type: 'user', userId: BOT, index: 0, length: 3 }, { type: 'user', userId: SATO, index: 4, length: 3 }];
  const block = await people.blockFor(groupEvent({ userId: OWNER, mentionees: noFlag }));
  assert.deepEqual(block.mentioned.map((m) => m.userId), [SATO]);
  await people.blockFor(groupEvent({ userId: OWNER, mentionees: noFlag }));
  assert.equal(line.calls.bot, 1);

  const down = fakeLine({ botFails: true });
  const second = await standing({ parts: { lineClient: down } });
  const unresolved = await second.people.blockFor(groupEvent({ userId: OWNER, mentionees: noFlag }));
  assert.deepEqual(unresolved.mentioned.map((m) => m.userId), [BOT, SATO]);
  assert.equal(unresolved.mentioned[0].mentionable, false);
  assert.deepEqual(second.diags.filter((d) => d.message === 'people bot_info_failed').map((d) => d.fields), [{ reason: 'line_api_error' }]);

  const bare = await standing();
  const without = await bare.people.blockFor(groupEvent({ userId: OWNER, mentionees: noFlag }));
  assert.deepEqual(without.mentioned.map((m) => m.userId), [BOT, SATO]);
});

test('名簿に居ない人をメンションされても、名簿は増えず、mentionable は false(名簿の出どころは発話と入室だけ)', async () => {
  const { people, store, home } = await standing({ parts: { lineClient: fakeLine() } });
  const before = await store.readJson(`state/roster/${G1}.json`);
  const block = await people.blockFor(groupEvent({ userId: OWNER, mentionees: [mention(OTHER, { isSelf: false })] }));
  assert.deepEqual(block.mentioned, [{ userId: OTHER, displayName: null, isOwner: false, mentionable: false, recordStatus: 'none', record: null }]);
  const afterDoc = await store.readJson(`state/roster/${G1}.json`);
  assert.deepEqual(Object.keys(afterDoc.members), Object.keys(before.members));
  assert.equal((await readAll(home)).join('').includes(OTHER), false);
});

test('一覧の並びと切り方: lastSeenAt の新しい順・同時刻は ID の順・既定 20 人まで・呼んだ人とメンションされた人は含めない', async () => {
  const { people, env } = await make();
  const ids = Array.from({ length: 26 }, (_, i) => uid(i + 1));
  for (const [i, id] of ids.entries()) {
    env.AAFC_NOW = new Date(Date.parse(T0) + i * 60000).toISOString();
    await people.observe(group(G1), id);
  }
  const requester = ids[25];
  const mentioned = ids[24];
  const block = await people.blockFor(groupEvent({ userId: requester, mentionees: [mention(mentioned, { isSelf: false })] }));
  assert.equal(block.requester.userId, requester);
  assert.deepEqual(block.mentioned.map((m) => m.userId), [mentioned]);
  assert.equal(block.roster.length, 20);
  assert.deepEqual(block.roster.map((r) => r.userId), ids.slice(4, 24).reverse());
  assert.equal(block.roster.some((r) => r.userId === requester || r.userId === mentioned), false);
});

test('一覧: 同じ時刻の人は ID の順。people.rosterCap で切る(0 なら空)', async () => {
  const { people } = await make({ config: { people: { rosterCap: 3 } } });
  const ids = [uid(7), uid(3), uid(5), uid(1), uid(9)];
  for (const id of ids) await people.observe(group(G1), id);
  const block = await people.blockFor(groupEvent({ userId: uid(9) }));
  assert.deepEqual(block.roster.map((r) => r.userId), [uid(1), uid(3), uid(5)]);
  const zero = await make({ config: { people: { rosterCap: 0 } } });
  await zero.people.observe(group(G1), uid(1));
  await zero.people.observe(group(G1), uid(2));
  assert.deepEqual((await zero.people.blockFor(groupEvent({ userId: uid(1) }))).roster, []);
});

test('出た人は一覧に残り、mentionable が false。呼んだ人が出た人でも false', async () => {
  const { people } = await standing();
  await people.memberLeft(group(G1), [SATO, OWNER]);
  const block = await people.blockFor(groupEvent({ userId: OWNER, mentionees: [mention(SATO, { isSelf: false })] }));
  assert.equal(block.requester.mentionable, false);
  assert.equal(block.mentioned[0].mentionable, false);
  assert.deepEqual(block.roster.map((r) => [r.userId, r.mentionable]), [[MIDORI, true]]);
  const other = await people.blockFor(groupEvent({ userId: MIDORI }));
  assert.deepEqual(other.roster.map((r) => [r.userId, r.mentionable]).sort(), [[OWNER, false], [SATO, false]].sort());
});

test('記録の状態: 名簿に居るが記録が無い・seen・profiled で recordStatus と record が変わる', async () => {
  const { people, store } = await standing();
  await store.remove(`state/people/${SATO}.json`);
  const block = await people.blockFor(groupEvent({ userId: SATO, mentionees: [mention(OWNER, { isSelf: false }), mention(MIDORI, { isSelf: false })] }));
  assert.equal(block.requester.recordStatus, 'none');
  assert.equal(block.requester.record, null);
  assert.equal(block.mentioned[0].recordStatus, 'seen');
  assert.deepEqual(block.mentioned[0].record, { addressAs: null, relationToOwner: null, role: null, distance: null, notes: [], conversationNotes: [] });
  assert.equal(block.mentioned[1].recordStatus, 'profiled');
});

test('会話をまたいで混ざらない: A の覚え書きは B の質問の欄と B の手番に 1 字も出ない', async () => {
  const handoff = fakeHandoff();
  const { people, home } = await make({ parts: { handoff, context: { get: async () => CONTEXT }, lineClient: fakeLine() } });
  for (const id of [OWNER, MIDORI, OTHER]) await people.observe(group(G1), id);
  for (const id of [MIDORI, SATO]) await people.observe(group(G2), id);
  await people.observe({ type: 'room', id: R1 }, MIDORI);
  await people.set(
    MIDORI,
    {
      fields: {
        addressAs: 'みどりさん',
        notes: ['GENERAL-NOTE-OK'],
        [`perConversation.${G1}`]: ['G1-ONLY-NOTE'],
        [`perConversation.${G2}`]: ['G2-ONLY-NOTE'],
        [`perConversation.${R1}`]: ['R1-ONLY-NOTE'],
      },
      basis: PROVIDER,
    },
    { rev: 1 },
  );
  await people.set(OTHER, { fields: { [`perConversation.${G1}`]: ['OTHER-G1-ONLY'] }, basis: PROVIDER }, { rev: 1 });

  const inG2 = await people.blockFor(groupEvent({ groupId: G2, userId: MIDORI, mentionees: [mention(OTHER, { isSelf: false }), mention(SATO, { isSelf: false })] }));
  const textG2 = JSON.stringify(inG2);
  assert.equal(textG2.includes('GENERAL-NOTE-OK'), true);
  assert.equal(textG2.includes('G2-ONLY-NOTE'), true);
  for (const leaked of ['G1-ONLY-NOTE', 'R1-ONLY-NOTE', 'OTHER-G1-ONLY', G1, R1]) assert.equal(textG2.includes(leaked), false, leaked);
  assert.deepEqual(inG2.requester.record.conversationNotes, ['G2-ONLY-NOTE']);
  assert.deepEqual(inG2.mentioned[0].record.conversationNotes, []);
  assert.equal(inG2.roster.some((r) => [OWNER, OTHER].includes(r.userId)), false);

  const inG1 = JSON.stringify(await people.blockFor(groupEvent({ groupId: G1, userId: MIDORI, mentionees: [mention(OTHER, { isSelf: false })] })));
  assert.equal(inG1.includes('G1-ONLY-NOTE'), true);
  assert.equal(inG1.includes('OTHER-G1-ONLY'), true);
  for (const leaked of ['G2-ONLY-NOTE', 'R1-ONLY-NOTE', G2, R1]) assert.equal(inG1.includes(leaked), false, leaked);

  // 手番も同じ(seen の人が居る会話にだけ立つ)。
  assert.equal((await people.ensureBuildTask(group(G2))).created, true);
  const taskG2 = JSON.stringify(handoff.calls.at(-1));
  assert.equal(taskG2.includes('G2-ONLY-NOTE'), true);
  for (const leaked of ['G1-ONLY-NOTE', 'R1-ONLY-NOTE', 'OTHER-G1-ONLY', OWNER, OTHER, G1, R1]) assert.equal(taskG2.includes(leaked), false, leaked);
  assert.equal((await people.ensureBuildTask(group(G1))).created, true);
  const taskG1 = JSON.stringify(handoff.calls.at(-1));
  assert.equal(taskG1.includes('G1-ONLY-NOTE'), true);
  for (const leaked of ['G2-ONLY-NOTE', 'R1-ONLY-NOTE', SATO, G2, R1]) assert.equal(taskG1.includes(leaked), false, leaked);
  // 置き場の中でも、会話ごとの覚え書きは人の記録の perConversation だけに在る。
  const holders = (await readAll(home)).filter((f) => f.includes('G1-ONLY-NOTE')).map((f) => f.split('\n')[0]);
  assert.deepEqual(holders, [`${MIDORI}.json`]);
});

test('表示名の取り直し: 23 時間 後は取り直さず、25 時間 後は取り直す(AAFC_NOW)', async () => {
  const line = fakeLine({ names: { [OWNER]: 'ぬし' } });
  const { people, env } = await standing({ parts: { lineClient: line } });
  const event = groupEvent({ userId: OWNER });
  assert.equal((await people.blockFor(event)).requester.displayName, 'ぬし');
  const first = line.calls.profile.length;
  assert.equal(first, 3);
  env.AAFC_NOW = '2030-01-13T02:15:00.000Z';
  assert.equal((await people.blockFor(event)).requester.displayName, 'ぬし');
  assert.equal(line.calls.profile.length, first);
  env.AAFC_NOW = '2030-01-13T04:15:00.000Z';
  line.memberProfile = async () => ({ displayName: '新しい名前' });
  assert.equal((await people.blockFor(event)).requester.displayName, '新しい名前');
});

test('プロフィールが取れない時は表示名なしで進み、質問の欄は投げずに返る', async () => {
  const line = fakeLine({ failing: [OWNER, MIDORI, SATO] });
  const { people, schema } = await standing({ parts: { lineClient: line } });
  const block = await people.blockFor(groupEvent({ userId: OWNER, mentionees: [mention(MIDORI, { isSelf: false })] }));
  assert.equal(block.requester.displayName, null);
  assert.equal(block.mentioned[0].displayName, null);
  assert.equal(block.roster[0].displayName, null);
  assert.equal(block.mentioned[0].record.addressAs, 'みどりさん');
  assert.equal(schema.validate('question', questionWith(block)).ok, true);
  const bare = await standing();
  assert.equal((await bare.people.blockFor(groupEvent({ userId: OWNER }))).requester.displayName, null);
});

test('持ち主の印: 許可の部品が持ち主と答えた人だけ true。部品が無い・true でない答えは false', async () => {
  const yes = await standing({ parts: { access: { isOwner: async (id) => id === OWNER } } });
  assert.equal((await yes.people.blockFor(groupEvent({ userId: OWNER }))).requester.isOwner, true);
  assert.equal((await yes.people.blockFor(groupEvent({ userId: SATO }))).requester.isOwner, false);
  const odd = await standing({ parts: { access: { isOwner: () => 'yes' } } });
  assert.equal((await odd.people.blockFor(groupEvent({ userId: OWNER }))).requester.isOwner, false);
  const none = await standing();
  assert.equal((await none.people.blockFor(groupEvent({ userId: OWNER }))).requester.isOwner, false);
});

test('1 対 1 の発話: 呼んだ人だけ。名簿と一覧は空で、メンションの宛先にはならない', async () => {
  const { people, schema, store } = await standing({ parts: { access: { isOwner: (id) => id === OWNER } } });
  await store.writeJson(`state/conversations/${OWNER}.json`, { schema: 'aafc-conversation/1', id: OWNER, type: 'user', status: 'active' });
  await people.set(OWNER, { fields: { [`perConversation.${OWNER}`]: ['1 対 1 の覚え書き'] }, basis: { source: 'self-said', conversationId: OWNER } }, { rev: 1 });
  const event = { type: 'message', source: { type: 'user', userId: OWNER }, message: { type: 'text', text: 'こんにちは' } };
  const block = await people.blockFor(event);
  assert.equal(block.requester.isOwner, true);
  assert.equal(block.requester.mentionable, false);
  assert.deepEqual(block.requester.record.conversationNotes, ['1 対 1 の覚え書き']);
  assert.deepEqual(block.mentioned, []);
  assert.deepEqual(block.roster, []);
  assert.equal(schema.validate('question', questionWith(block, { type: 'user', id: OWNER, name: null }, OWNER)).ok, true);
});

test('形の違う出来事でも、空の欄を返して投げない', async () => {
  const { people } = await standing();
  const empty = { requester: null, mentioned: [], roster: [] };
  for (const event of [undefined, null, {}, { source: {} }, { source: { type: 'group', groupId: 'x' } }, { source: { type: 'group', groupId: R1 } }, { source: { type: 'user', userId: 'U1' }, message: { mention: { mentionees: 'x' } } }]) {
    assert.deepEqual(await people.blockFor(event), empty);
  }
  const noUser = await people.blockFor({ source: { type: 'group', groupId: G1, userId: 'U1' }, message: { type: 'text' } });
  assert.equal(noUser.requester, null);
  assert.equal(noUser.roster.length, 3);
});

test('読めない名簿や記録でも、質問の道を止めずに理由を記録して進む', async () => {
  const { people, home, diags } = await standing();
  await writeFile(join(home, 'state', 'people', `${OWNER}.json`), 'not json');
  const block = await people.blockFor(groupEvent({ userId: OWNER }));
  assert.equal(block.requester.recordStatus, 'none');
  assert.equal(block.requester.mentionable, true);
  assert.equal(diags.some((d) => d.message === 'people person_read_failed' && d.fields.reason === 'store_error'), true);
  await writeFile(join(home, 'state', 'roster', `${G1}.json`), '{"schema":"aafc-roster/1"}');
  const broken = await people.blockFor(groupEvent({ userId: MIDORI }));
  assert.equal(broken.requester.userId, MIDORI);
  assert.equal(broken.requester.mentionable, false);
  assert.deepEqual(broken.roster, []);
  assert.equal(diags.some((d) => d.message === 'people roster_read_failed'), true);
});

test('忘れた後: 質問の欄・手番・一覧のどこにも、その人の記録が出ない', async () => {
  const handoff = fakeHandoff();
  const { people, home } = await standing({ parts: { handoff, context: { get: async () => CONTEXT }, lineClient: fakeLine({ names: { [MIDORI]: 'みどり' } }) } });
  await people.set(MIDORI, { fields: { notes: ['FORGET-ME-NOTE'] }, basis: PROVIDER }, { rev: 2 });
  assert.equal(JSON.stringify(await people.blockFor(groupEvent({ userId: MIDORI }))).includes('FORGET-ME-NOTE'), true);
  await people.forget(MIDORI);

  const asRequester = await people.blockFor(groupEvent({ userId: MIDORI }));
  const asMentioned = await people.blockFor(groupEvent({ userId: OWNER, mentionees: [mention(MIDORI, { isSelf: false })] }));
  const asRoster = await people.blockFor(groupEvent({ userId: OWNER }));
  for (const block of [asRequester, asMentioned, asRoster]) {
    const text = JSON.stringify(block);
    for (const gone of ['FORGET-ME-NOTE', 'みどりさん', '週末の幹事', 'この会話の幹事', '朝は早い', '家族']) assert.equal(text.includes(gone), false, gone);
  }
  assert.equal(asRequester.requester.recordStatus, 'none');
  assert.equal(asRequester.requester.record, null);
  assert.equal(asMentioned.mentioned[0].recordStatus, 'none');
  const rosterEntry = asRoster.roster.find((r) => r.userId === MIDORI);
  assert.deepEqual([rosterEntry.addressAs, rosterEntry.relationToOwner, rosterEntry.distance], [null, null, null]);

  await people.observe(group(G1), user('f'));
  assert.equal((await people.ensureBuildTask(group(G1))).created, true);
  const task = handoff.calls.at(-1).payload;
  assert.equal(task.people.some((p) => p.userId === MIDORI), false);
  assert.equal(JSON.stringify(task).includes('FORGET-ME-NOTE'), false);
  assert.equal((await people.list()).some((p) => p.userId === MIDORI), false);
  assert.equal((await people.list({ conversationId: G1 })).some((p) => p.userId === MIDORI), false);
  const files = (await readAll(home)).join('\n');
  assert.equal(files.includes('FORGET-ME-NOTE'), false);
});

test('同時の質問: 10 件の質問の欄を同時に作っても、名簿は壊れず、取り直しは名前ごとに済む', async () => {
  const line = fakeLine();
  const { people, schema, store } = await standing({ parts: { lineClient: line } });
  const blocks = await Promise.all(Array.from({ length: 10 }, () => people.blockFor(groupEvent({ userId: OWNER }))));
  assert.equal(blocks.every((b) => b.requester.displayName === 'name-aaaa'), true);
  assert.equal(schema.validate('roster', await store.readJson(`state/roster/${G1}.json`)).ok, true);
  assert.equal(line.calls.profile.length >= 3, true);
});
