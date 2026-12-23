import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStore } from '../lib/core/store.mjs';
import { createClock } from '../lib/core/clock.mjs';
import { createLog } from '../lib/core/log.mjs';
import { createSchema } from '../lib/core/schema.mjs';
import { mergeConfig } from '../lib/core/config.mjs';
import * as reasons from '../lib/core/reasons.mjs';
import * as hmac from '../lib/core/hmac.mjs';
import { SUBMIT_WAIT_MS, createIntake } from '../lib/parts/intake.mjs';
import { createAccess } from '../lib/parts/access.mjs';
import { createMention } from '../lib/parts/mention.mjs';

const START = '2030-01-12T03:15:00Z';
const SECRET = ['fake', 'bridge', 'secret', 'Q'.repeat(10)].join('_');
const CLI_MD = readFileSync(new URL('../../spec/cli.md', import.meta.url), 'utf8');
const U = (c) => `U${c.repeat(32)}`;
const G = (c) => `C${c.repeat(32)}`;
const R = (c) => `R${c.repeat(32)}`;
const OWNER = U('a');
const BOT = U('b');
const FRIEND = U('d');
const STRANGER = U('e');
const GROUP = G('1');
const ROOM = R('2');
const TRICKY = '{名前} {{y}} "引用" \\ / <tag> & % $ \u0000 改行\n2 行目\r\n🍎👨‍👩‍👧 終わり';
const cleanup = [];

after(async () => {
  await Promise.all(cleanup.map((dir) => rm(dir, { recursive: true, force: true })));
});

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check, ms = 3000) {
  const until = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > until) throw new Error('待ちの上限を過ぎました');
    await delay(10);
  }
}

function sink() {
  const chunks = [];
  return { write: (s) => chunks.push(String(s)), text: () => chunks.join('') };
}

let counter = 0;
const nextId = () => `01J${String(++counter).padStart(10, '0')}EVENTID`;

function event(type, source, extra = {}) {
  return { type, mode: 'active', timestamp: 1893553200000, webhookEventId: nextId(), deliveryContext: { isRedelivery: false }, source, ...extra };
}
const userSource = (userId) => ({ type: 'user', userId });
const groupSource = (groupId, userId) => ({ type: 'group', groupId, ...(userId ? { userId } : {}) });
const roomSource = (roomId, userId) => ({ type: 'room', roomId, ...(userId ? { userId } : {}) });
const textBody = (text, mentionees) => ({ type: 'text', id: '1', text, ...(mentionees ? { mention: { mentionees } } : {}) });
const say = (source, text, mentionees) => event('message', source, { replyToken: 'r'.repeat(32), message: textBody(text, mentionees) });
const callBot = { index: 0, length: 4, type: 'user', userId: BOT, isSelf: true };
const toOwner = { index: 0, length: 4, type: 'user', userId: OWNER, isSelf: false };

function envelope(events, secret = SECRET) {
  const body = JSON.stringify({ destination: U('f'), events });
  return { body, signature: hmac.hmacSha256Base64(secret, body) };
}

async function makeEnv({ patch = {}, intake = {}, real = true } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'aafc-la3-intake-'));
  cleanup.push(home);
  await writeFile(join(home, '.test-home'), '');
  const env = { AAFC_TEST_MODE: '1', AAFC_NOW: START };
  const clock = createClock({ home, env });
  const store = createStore(home);
  const schema = createSchema();
  const stderr = sink();
  const log = createLog({ store, clock, schema, stderr, home });
  log.addSecret(SECRET);
  const config = mergeConfig(patch);
  const calls = { submit: [], profile: [], reply: [], fetchFor: [], observe: [], joined: [], left: [], groupSummary: [] };
  const beh = {
    // 既定: 質問を書いた知らせ(onOpened)をすぐ渡し、答えは来ない。
    submit: (ev, extras, hooks) => {
      hooks?.onOpened?.({ questionId: 'q-20300112-031500-0a0b0c', outcome: 'question_opened' });
      return new Promise(() => {});
    },
    profile: () => ({ displayName: '持ち主' }),
    groupName: () => ({ groupName: 'グループ名' }),
    bot: () => ({ userId: BOT, displayName: 'アシスタント' }),
  };
  const parts = {
    handoff: {
      submit: (ev, extras, hooks) => {
        calls.submit.push({ event: ev, extras });
        return beh.submit(ev, extras, hooks);
      },
    },
    lineClient: {
      memberProfile: async (type, id, userId) => {
        calls.profile.push({ type, id, userId });
        return beh.profile();
      },
      groupSummary: async (id) => {
        calls.groupSummary.push(id);
        return beh.groupName();
      },
      botInfo: async () => beh.bot(),
    },
    delivery: {
      replyOnce: async (arg) => {
        calls.reply.push(arg);
        return { delivered: true, reason: null };
      },
    },
    context: {
      fetchFor: async (conversation, reason) => {
        calls.fetchFor.push({ conversation, reason });
        return { status: 'ok', outcome: null, savedAt: START };
      },
    },
    people: {
      observe: async (conversation, userId) => {
        calls.observe.push({ conversation, userId });
        return { added: true };
      },
      memberJoined: async (conversation, ids) => {
        calls.joined.push({ conversation, ids });
        return { changed: true };
      },
      memberLeft: async (conversation, ids) => {
        calls.left.push({ conversation, ids });
        return { changed: true };
      },
    },
  };
  const ctx = { home, config, store, clock, log, reasons, schema, hmac, ports: {}, parts, secrets: { bridge: SECRET }, submitWaitMs: 300, ...intake };
  if (real) {
    parts.access = createAccess(ctx);
    parts.mention = createMention(ctx);
  }
  const handle = createIntake(ctx);
  return {
    home,
    env,
    store,
    log,
    clock,
    ctx,
    parts,
    calls,
    beh,
    stderr,
    schema,
    intake: handle,
    send: (events, secret) => handle.handleEnvelope(envelope(events, secret)),
    json: async (rel) => JSON.parse(await readFile(join(home, rel), 'utf8')),
    text: async (rel) => readFile(join(home, rel), 'utf8').catch(() => null),
    rows: async () => {
      const text = await readFile(join(home, 'state/log/events-2030-01.jsonl'), 'utf8').catch(() => '');
      return text.split('\n').filter(Boolean).map((line) => JSON.parse(line));
    },
  };
}

async function makeOwner(env, userId = OWNER) {
  const issued = await env.parts.access.startPairing('owner');
  assert.equal((await env.parts.access.tryPair(userId, issued.display)).outcome, 'pairing_ok');
  return issued;
}

async function allFiles(dir, base = dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await allFiles(full, base)));
    else out.push(full.slice(base.length + 1));
  }
  return out;
}

async function filesContaining(home, needle) {
  const hits = [];
  for (const rel of await allFiles(home)) {
    if ((await readFile(join(home, rel), 'utf8')).includes(needle)) hits.push(rel);
  }
  return hits;
}

const outcomes = (result) => result.results.map((r) => r.outcome);

// ---- 部品の口と署名 ----

test('部品の口: createIntake の返りは handleEnvelope({ body, signature }) だけで、付録の書き方と同じ', async () => {
  const env = await makeEnv();
  assert.deepEqual(Object.keys(env.intake), ['handleEnvelope']);
  assert.equal(env.intake.handleEnvelope.length, 1);
  assert.ok(CLI_MD.includes('`handleEnvelope({ body, signature })`'));
  assert.ok(Object.isFrozen(env.intake));
  assert.equal(SUBMIT_WAIT_MS, 8000);
  assert.ok(CLI_MD.includes('既定 8,000 ms'));
  const result = await env.send([]);
  assert.deepEqual(Object.keys(result).sort(), ['ack', 'reason', 'results']);
  assert.deepEqual(result, { ack: true, reason: null, results: [] });
});

test('断られる: 署名が合わない封筒は nack(ack が false・envelope_signature_invalid)で、何も処理せず控えにも足さず、記録に 1 行', async () => {
  const env = await makeEnv();
  await makeOwner(env);
  const good = envelope([say(userSource(OWNER), '予定は?')]);
  const forged = [
    { body: good.body, signature: hmac.hmacSha256Base64('別の鍵-別の鍵-別の鍵', good.body) },
    { body: `${good.body} `, signature: good.signature },
    { body: good.body, signature: '' },
    { body: good.body, signature: undefined },
    { body: good.body, signature: null },
    { body: good.body, signature: good.signature.slice(0, -2) },
    { body: good.body, signature: `${good.signature}A` },
    { body: undefined, signature: good.signature },
    { body: Buffer.from(good.body), signature: good.signature },
    undefined,
  ];
  for (const attempt of forged) {
    const result = await env.intake.handleEnvelope(attempt);
    assert.deepEqual(result, { ack: false, reason: 'envelope_signature_invalid', results: [] });
  }
  assert.equal(env.calls.submit.length, 0);
  assert.equal(await env.text('state/seen-events/2030-01-12.txt'), null);
  const rows = await env.rows();
  assert.equal(rows.length, forged.length);
  for (const row of rows) {
    assert.equal(row.type, 'envelope');
    assert.equal(row.outcome, 'envelope_signature_invalid');
    assert.equal(row.webhookEventId, null);
  }
  assert.equal((await env.intake.handleEnvelope(good)).ack, true);
});

test('断られる: 橋の共有の鍵が渡されていない時は、どの封筒も nack(署名の確かめを通らない)', async () => {
  const env = await makeEnv({ intake: { secrets: {} } });
  const result = await env.send([say(userSource(OWNER), 'x')]);
  assert.deepEqual(result, { ack: false, reason: 'envelope_signature_invalid', results: [] });
  const empty = await makeEnv({ intake: { secrets: { bridge: '' } } });
  assert.equal((await empty.send([])).ack, false);
  const none = await makeEnv({ intake: { secrets: undefined } });
  assert.equal((await none.send([])).ack, false);
});

test('body が JSON でない・物でない・events が配列でない時は ack し、記録に unsupported_event_type(type は envelope)。events が空なら何も書かない', async () => {
  const env = await makeEnv();
  const signed = (body) => ({ body, signature: hmac.hmacSha256Base64(SECRET, body) });
  for (const body of ['これは JSON ではない', '[1,2]', '"text"', '42', 'null', '{"events":"x"}', '{"events":{}}', '{}']) {
    assert.deepEqual(await env.intake.handleEnvelope(signed(body)), { ack: true, reason: null, results: [] }, body);
  }
  const rows = await env.rows();
  assert.equal(rows.length, 8);
  for (const row of rows) assert.deepEqual([row.type, row.outcome, row.sourceType, row.conversationId], ['envelope', 'unsupported_event_type', null, null]);
  const before = rows.length;
  assert.deepEqual(await env.intake.handleEnvelope(signed('{"destination":"x","events":[]}')), { ack: true, reason: null, results: [] });
  assert.equal((await env.rows()).length, before);
});

// ---- 出来事の種類ごとの動き(本物の access と mention) ----

test('follow・unfollow: follow は候補に記録するだけ(許可しない)・unfollow は記録だけ', async () => {
  const env = await makeEnv();
  const result = await env.send([event('follow', userSource(FRIEND), { replyToken: 'f'.repeat(32) }), event('unfollow', userSource(FRIEND))]);
  assert.equal(result.ack, true);
  assert.deepEqual(outcomes(result), ['candidate_recorded', 'unfollowed']);
  assert.deepEqual(result.results.map((r) => r.type), ['follow', 'unfollow']);
  const acc = await env.json('state/access.json');
  assert.deepEqual(acc.users, []);
  assert.deepEqual(acc.candidates.map((c) => [c.kind, c.id, c.reason]), [['user', FRIEND, 'candidate_recorded']]);
  const bad = await env.send([event('follow', groupSource(GROUP, FRIEND)), event('follow', { type: 'user' })]);
  assert.deepEqual(outcomes(bad), ['unsupported_event_type', 'unsupported_event_type']);
  assert.equal((await env.send([say(userSource(FRIEND), '予定は?')])).results[0].outcome, 'not_allowed');
});

test('join・leave: join は設定に従う(持ち主が居れば registered・居なければ候補)・leave は登録を外す', async () => {
  const env = await makeEnv();
  await makeOwner(env);
  const ok = await env.send([event('join', groupSource(GROUP), { replyToken: 'j'.repeat(32) })]);
  assert.deepEqual(outcomes(ok), ['registered']);
  assert.deepEqual((await env.json('state/access.json')).groups, [GROUP]);
  env.beh.profile = () => null;
  assert.deepEqual(outcomes(await env.send([event('join', roomSource(ROOM))])), ['join_owner_absent']);
  env.beh.profile = () => {
    throw Object.assign(new Error('x'), { reason: 'line_api_error' });
  };
  assert.deepEqual(outcomes(await env.send([event('join', roomSource(R('3')))])), ['join_owner_unconfirmed']);
  assert.deepEqual(outcomes(await env.send([event('leave', groupSource(GROUP))])), ['left']);
  const acc = await env.json('state/access.json');
  assert.deepEqual(acc.groups, []);
  assert.deepEqual(acc.candidates.map((c) => c.reason).sort(), ['join_owner_absent', 'join_owner_unconfirmed']);
  assert.deepEqual(outcomes(await env.send([event('join', userSource(FRIEND)), event('leave', userSource(FRIEND)), event('join', { type: 'group' })])), [
    'unsupported_event_type',
    'unsupported_event_type',
    'unsupported_event_type',
  ]);
});

test('memberJoined・memberLeft: 許可した会話なら名簿を更新(roster_updated)・ほかは何もしない(not_allowed)', async () => {
  const env = await makeEnv();
  await makeOwner(env);
  await env.parts.access.add('group', GROUP);
  const joined = event('memberJoined', groupSource(GROUP), {
    joined: { members: [{ type: 'user', userId: FRIEND }, { type: 'user', userId: STRANGER }, { type: 'bot', userId: BOT }, { type: 'user', userId: 'Uxx' }, null, 'x'] },
  });
  const left = event('memberLeft', groupSource(GROUP), { left: { members: [{ type: 'user', userId: FRIEND }] } });
  const result = await env.send([joined, left]);
  assert.deepEqual(outcomes(result), ['roster_updated', 'roster_updated']);
  assert.deepEqual(env.calls.joined, [{ conversation: { type: 'group', id: GROUP }, ids: [FRIEND, STRANGER] }]);
  assert.deepEqual(env.calls.left, [{ conversation: { type: 'group', id: GROUP }, ids: [FRIEND] }]);
  const other = await env.send([
    event('memberJoined', groupSource(G('4')), { joined: { members: [{ type: 'user', userId: FRIEND }] } }),
    event('memberLeft', roomSource(ROOM), { left: { members: [{ type: 'user', userId: FRIEND }] } }),
    event('memberJoined', userSource(FRIEND), { joined: { members: [] } }),
  ]);
  assert.deepEqual(outcomes(other), ['not_allowed', 'not_allowed', 'unsupported_event_type']);
  assert.equal(env.calls.joined.length, 1);
  assert.equal(env.calls.left.length, 1);
});

test('message(text 以外): どの会話でも unsupported_message_type(許可の有無を見ない・質問に進めない)', async () => {
  const env = await makeEnv();
  await makeOwner(env);
  const kinds = ['image', 'video', 'audio', 'file', 'location', 'sticker'];
  const events = [];
  for (const kind of kinds) events.push(event('message', userSource(OWNER), { replyToken: 'r'.repeat(32), message: { type: kind, id: '1' } }));
  events.push(event('message', userSource(STRANGER), { message: { type: 'image', id: '1' } }));
  events.push(event('message', groupSource(GROUP, OWNER), { message: { type: 'sticker', id: '1' } }));
  events.push(event('message', userSource(OWNER), { message: { type: 'text', id: '1' } }));
  events.push(event('message', userSource(OWNER), { message: { type: 'text', id: '1', text: 5 } }));
  events.push(event('message', userSource(OWNER), {}));
  const result = await env.send(events);
  assert.ok(outcomes(result).every((o) => o === 'unsupported_message_type'));
  assert.equal(env.calls.submit.length, 0);
});

test('message(text・1 対 1): 許可した人は質問へ(submit に出来事と会話・話し方を渡す)。許可の無い人は not_allowed', async () => {
  const env = await makeEnv();
  await makeOwner(env);
  const asked = say(userSource(OWNER), '明日の予定は?');
  const result = await env.send([asked, say(userSource(STRANGER), '明日の予定は?')]);
  assert.equal(result.ack, true);
  assert.deepEqual(outcomes(result), ['question_opened', 'not_allowed']);
  assert.equal(env.calls.submit.length, 1);
  assert.equal(env.calls.submit[0].event.webhookEventId, asked.webhookEventId);
  assert.equal(env.calls.submit[0].event.message.text, '明日の予定は?');
  assert.deepEqual(env.calls.submit[0].extras, { conversation: { type: 'user', id: OWNER, name: null }, speechStyle: 'casual' });
});

test('質問へ進める時の extras: 会話の記録の名前(寿命の内)と話し方を使い、寿命を過ぎた名前は渡さない', async () => {
  const env = await makeEnv();
  await makeOwner(env);
  await env.send([event('join', groupSource(GROUP), { replyToken: 'j'.repeat(32) })]);
  const asked = say(groupSource(GROUP, FRIEND), '@アシスタント 予定は?', [callBot]);
  assert.deepEqual(outcomes(await env.send([asked])), ['question_opened']);
  assert.deepEqual(env.calls.submit[0].extras, { conversation: { type: 'group', id: GROUP, name: 'グループ名' }, speechStyle: 'formal' });
  env.env.AAFC_NOW = '2030-01-13T04:00:00Z';
  await env.send([say(groupSource(GROUP, FRIEND), '@アシスタント 予定は?', [callBot])]);
  assert.deepEqual(env.calls.submit[1].extras, { conversation: { type: 'group', id: GROUP, name: null }, speechStyle: 'formal' });
  const saved = await env.json(`state/conversations/${GROUP}.json`);
  await writeFile(join(env.home, `state/conversations/${GROUP}.json`), JSON.stringify({ ...saved, speechStyle: 'casual', name: { value: '新しい名前', fetchedAt: '2030-01-13T03:30:00.000Z' } }));
  await env.send([say(groupSource(GROUP, FRIEND), '@アシスタント 予定は?', [callBot])]);
  assert.deepEqual(env.calls.submit[2].extras, { conversation: { type: 'group', id: GROUP, name: '新しい名前' }, speechStyle: 'casual' });
  await writeFile(join(env.home, `state/conversations/${GROUP}.json`), '{ 壊れた');
  await env.send([say(groupSource(GROUP, FRIEND), '@アシスタント 予定は?', [callBot])]);
  assert.deepEqual(env.calls.submit[3].extras, { conversation: { type: 'group', id: GROUP, name: null }, speechStyle: 'formal' });
});

test('束ねた時は merged・質問を書いた知らせ(onOpened)が待ちの内に来れば question_opened・別の outcome で解けた時も question_opened', async () => {
  const env = await makeEnv();
  await makeOwner(env);
  env.beh.submit = () => Promise.resolve({ questionId: 'q-20300112-031500-1a2b3c', outcome: 'merged' });
  assert.deepEqual(outcomes(await env.send([say(userSource(OWNER), '追い打ち')])), ['merged']);
  env.beh.submit = () => Promise.resolve({ questionId: 'q-20300112-031500-1a2b3d', outcome: 'delivered' });
  assert.deepEqual(outcomes(await env.send([say(userSource(OWNER), '別の質問')])), ['question_opened']);
  env.beh.submit = (ev, extras, hooks) => {
    setTimeout(() => hooks.onOpened({ questionId: 'q-20300112-031500-1a2b3e', outcome: 'question_opened' }), 100);
    return new Promise(() => {});
  };
  const slow = await env.send([say(userSource(OWNER), '遅い')]);
  assert.equal(slow.ack, true);
  assert.deepEqual(outcomes(slow), ['question_opened']);
  // 質問の出来事の行(question_opened・merged)は handoff が書く。受け口は同じ出来事に 2 行目を書かない。
  const rows = await env.rows();
  assert.deepEqual(rows.map((r) => r.outcome), []);
});

test('submit が書けなかった({ questionId: null, outcome: 語 })時は nack・控えに足さない・受け口は記録の行を足さない', async () => {
  const env = await makeEnv();
  await makeOwner(env);
  const asked = say(userSource(OWNER), '予定は?');
  env.beh.submit = () => Promise.resolve({ questionId: null, outcome: 'store_error' });
  const result = await env.send([asked]);
  assert.equal(result.ack, false);
  assert.equal(result.reason, 'store_error');
  assert.deepEqual(outcomes(result), [null]);
  assert.deepEqual(await env.rows(), []);
  assert.equal(await env.text('state/seen-events/2030-01-12.txt'), null, '控えに足さない');
});

test('message(text・グループ): 呼ばれていなければ not_addressed・全員あてだけでも not_addressed・呼ばれていれば質問へ', async () => {
  const env = await makeEnv({ patch: { access: { callNames: ['アシスタント'] } } });
  await makeOwner(env);
  await env.parts.access.add('group', GROUP);
  await env.parts.access.add('room', ROOM);
  const all = [{ index: 0, length: 4, type: 'all' }];
  const result = await env.send([
    say(groupSource(GROUP, FRIEND), '週末の予定どうする?'),
    say(groupSource(GROUP, FRIEND), '@All 集合', all),
    say(groupSource(GROUP, FRIEND), '@みどり これ', [toOwner]),
    say(groupSource(GROUP, FRIEND), '@アシスタント 予定は?', [callBot]),
    say(groupSource(GROUP, FRIEND), 'アシスタント、予定は?'),
    say(roomSource(ROOM, FRIEND), '@アシスタント 予定は?', [callBot]),
    say(groupSource(G('5'), FRIEND), '@アシスタント 予定は?', [callBot]),
  ]);
  assert.deepEqual(outcomes(result), ['not_addressed', 'not_addressed', 'not_addressed', 'question_opened', 'question_opened', 'question_opened', 'not_allowed']);
  assert.equal(env.calls.submit.length, 3);
  assert.deepEqual(env.calls.observe.map((c) => c.userId), [FRIEND, FRIEND, FRIEND, FRIEND, FRIEND, FRIEND]);
});

test('message(text・グループ): 話した人の ID が付かない発話は、allowed-users では反応せず、mention-only では呼ばれていれば質問へ', async () => {
  const mentionOnly = await makeEnv();
  await makeOwner(mentionOnly);
  await mentionOnly.parts.access.add('group', GROUP);
  assert.deepEqual(outcomes(await mentionOnly.send([say(groupSource(GROUP), '@アシスタント 予定は?', [callBot]), say(groupSource(GROUP), '雑談')])), ['question_opened', 'not_addressed']);
  assert.equal(mentionOnly.calls.observe.length, 0);
  assert.equal(mentionOnly.calls.submit[0].event.source.userId, undefined);

  const allowedUsers = await makeEnv({ patch: { access: { groupReplyMode: 'allowed-users' } } });
  await makeOwner(allowedUsers);
  await allowedUsers.parts.access.add('group', GROUP);
  assert.deepEqual(outcomes(await allowedUsers.send([say(groupSource(GROUP), '@アシスタント 予定は?', [callBot]), say(groupSource(GROUP, STRANGER), '@アシスタント', [callBot]), say(groupSource(GROUP, OWNER), '雑談')])), ['not_allowed', 'not_allowed', 'question_opened']);
});

test('候補の会話で持ち主が呼ぶと、その場で登録して質問へ(owner-mention)', async () => {
  const env = await makeEnv({ patch: { access: { autoRegisterOnJoin: 'off' } } });
  await makeOwner(env);
  await env.send([event('join', groupSource(GROUP), { replyToken: 'j'.repeat(32) })]);
  assert.deepEqual((await env.json('state/access.json')).groups, []);
  const result = await env.send([say(groupSource(GROUP, FRIEND), '@アシスタント', [callBot]), say(groupSource(GROUP, OWNER), '雑談'), say(groupSource(GROUP, OWNER), '@アシスタント 予定は?', [callBot])]);
  assert.deepEqual(outcomes(result), ['not_allowed', 'not_allowed', 'question_opened']);
  assert.deepEqual((await env.json('state/access.json')).groups, [GROUP]);
  assert.equal(env.calls.submit.length, 1);
  assert.equal((await env.json(`state/conversations/${GROUP}.json`)).registeredBy, 'owner-mention');
});

test('ペアリング: コードの形の 1 対 1 の発話だけが試行に数えられ、合えば登録して確認の返事を頼む。再送は重複', async () => {
  const env = await makeEnv({ patch: { messages: { paired: '登録できました。' } } });
  const issued = await env.parts.access.startPairing('owner');
  const results = await env.send([
    say(userSource(FRIEND), '予定は?'),
    say(userSource(FRIEND), 'ZZZZ-ZZZZ'),
    say(userSource(FRIEND), 'こんにちは ZZZZ-ZZZZ'),
  ]);
  assert.deepEqual(outcomes(results), ['not_allowed', 'pairing_wrong_code', 'not_allowed']);
  assert.equal((await env.json('state/pairing.json')).attemptsLeft, 4);
  const okEvent = say(userSource(FRIEND), issued.display);
  assert.deepEqual(outcomes(await env.send([okEvent])), ['pairing_ok']);
  assert.equal(env.calls.reply.length, 1);
  assert.equal(env.calls.reply[0].text, '登録できました。');
  assert.equal(env.calls.reply[0].event.webhookEventId, okEvent.webhookEventId);
  assert.equal((await env.json('state/access.json')).owner, FRIEND);
  assert.deepEqual(outcomes(await env.send([okEvent])), ['duplicate_event']);
  assert.equal(env.calls.reply.length, 1);
  assert.deepEqual(outcomes(await env.send([say(userSource(FRIEND), '次の質問')])), ['question_opened']);
  assert.equal((await env.rows()).filter((r) => r.outcome === 'pairing_ok').length, 1);
});

test('ペアリング: 5 回 違えば無効(pairing_locked)・期限切れは pairing_expired。どちらも記録の語になる', async () => {
  const env = await makeEnv();
  const issued = await env.parts.access.startPairing('owner');
  const wrong = Array.from({ length: 5 }, () => say(userSource(STRANGER), 'ZZZZ-ZZZZ'));
  assert.deepEqual(new Set(outcomes(await env.send(wrong))), new Set(['pairing_wrong_code']));
  assert.deepEqual(outcomes(await env.send([say(userSource(FRIEND), issued.display)])), ['pairing_locked']);
  assert.equal((await env.json('state/access.json').catch(() => null)), null);
  const second = await env.parts.access.startPairing('owner');
  env.env.AAFC_NOW = '2030-01-12T03:40:00Z';
  assert.deepEqual(outcomes(await env.send([say(userSource(FRIEND), second.display)])), ['pairing_expired']);
});

test('ほかの出来事の種類(postback・beacon・unsend・videoPlayComplete・知らない種類・形の違う種類)は unsupported_event_type', async () => {
  const env = await makeEnv();
  await makeOwner(env);
  const types = ['postback', 'beacon', 'unsend', 'videoPlayComplete', 'things', 'accountLink', 'Weird-Type!', '', 5, null];
  const result = await env.send(types.map((type) => ({ ...event('x', userSource(OWNER)), type })));
  assert.ok(outcomes(result).every((o) => o === 'unsupported_event_type'));
  const rows = await env.rows();
  assert.deepEqual(rows.map((r) => r.type), ['postback', 'beacon', 'unsend', 'videoPlayComplete', 'things', 'accountLink', 'unknown', 'unknown', 'unknown', 'unknown']);
});

test('standby の出来事は何もせず standby_ignored(控えには足す)', async () => {
  const env = await makeEnv();
  await makeOwner(env);
  const standby = { ...say(userSource(OWNER), '予定は?'), mode: 'standby' };
  const result = await env.send([standby, { ...event('follow', userSource(FRIEND)), mode: 'standby' }]);
  assert.deepEqual(outcomes(result), ['standby_ignored', 'standby_ignored']);
  assert.equal(env.calls.submit.length, 0);
  assert.equal((await env.json('state/access.json')).candidates.length, 0);
  assert.deepEqual(outcomes(await env.send([standby])), ['duplicate_event']);
});

// ---- 重複の控え ----

test('再送(同じ番号)は duplicate_event で、2 回目は処理しない。控えのファイルは 1 行に番号 1 つ', async () => {
  const env = await makeEnv();
  await makeOwner(env);
  const asked = say(userSource(OWNER), '予定は?');
  const second = say(userSource(OWNER), '次は?');
  assert.deepEqual(outcomes(await env.send([asked])), ['question_opened']);
  const redelivered = { ...asked, deliveryContext: { isRedelivery: true } };
  const again = await env.send([redelivered, second]);
  assert.deepEqual(outcomes(again), ['duplicate_event', 'question_opened']);
  assert.equal(env.calls.submit.length, 2);
  assert.equal(await env.text('state/seen-events/2030-01-12.txt'), `${asked.webhookEventId}\n${second.webhookEventId}\n`);
  const rows = await env.rows();
  assert.deepEqual(rows.map((r) => [r.outcome, r.isRedelivery]), [['duplicate_event', true]]);
  assert.deepEqual(outcomes(await env.send([asked, asked])), ['duplicate_event', 'duplicate_event']);
  assert.deepEqual(outcomes(await env.send([second, say(userSource(OWNER), '3 つ目'), second])).slice(0, 1), ['duplicate_event']);
});

test('同じ出来事が 1 つの封筒の中に 2 回 在っても、処理するのは 1 回', async () => {
  const env = await makeEnv();
  await makeOwner(env);
  const asked = say(userSource(OWNER), '予定は?');
  assert.deepEqual(outcomes(await env.send([asked, asked])), ['question_opened', 'duplicate_event']);
  assert.equal(env.calls.submit.length, 1);
});

test('常駐が起き直っても(新しい受け口でも)、同じ出来事を 2 回 処理しない', async () => {
  const env = await makeEnv();
  await makeOwner(env);
  const asked = say(userSource(OWNER), '予定は?');
  await env.send([asked]);
  const restarted = createIntake({ ...env.ctx });
  const result = await restarted.handleEnvelope(envelope([asked]));
  assert.deepEqual(outcomes(result), ['duplicate_event']);
  assert.equal(env.calls.submit.length, 1);
});

test('控えは 3 日ぶん: 2 日 後までは重複・3 日 後には控えの外(同じ番号でも処理する)', async () => {
  const env = await makeEnv();
  await makeOwner(env);
  const asked = say(userSource(OWNER), '予定は?');
  await env.send([asked]);
  env.env.AAFC_NOW = '2030-01-14T23:59:59Z';
  assert.deepEqual(outcomes(await env.send([asked])), ['duplicate_event']);
  env.env.AAFC_NOW = '2030-01-15T00:00:00Z';
  assert.deepEqual(outcomes(await env.send([asked])), ['question_opened']);
  assert.equal(env.calls.submit.length, 2);
  assert.equal(await env.text('state/seen-events/2030-01-15.txt'), `${asked.webhookEventId}\n`);
});

test('同時に同じ封筒が 2 回 届いても(橋の再送が重なっても)、処理するのは 1 回', async () => {
  const env = await makeEnv();
  await makeOwner(env);
  const batch = envelope([say(userSource(OWNER), '予定は?'), say(userSource(FRIEND), '雑談')]);
  const [a, b] = await Promise.all([env.intake.handleEnvelope(batch), env.intake.handleEnvelope(batch)]);
  assert.equal(env.calls.submit.length, 1);
  const flat = [...outcomes(a), ...outcomes(b)].sort();
  assert.deepEqual(flat, ['duplicate_event', 'duplicate_event', 'not_allowed', 'question_opened']);
  assert.equal((await env.text('state/seen-events/2030-01-12.txt')).split('\n').filter(Boolean).length, 2);
});

test('出来事の番号が無い・形が違う出来事は処理せず unsupported_event_type(同じ出来事を 2 回 答えない保証が持てないため)', async () => {
  const env = await makeEnv();
  await makeOwner(env);
  const base = say(userSource(OWNER), '予定は?');
  const events = [
    { ...base, webhookEventId: undefined },
    { ...base, webhookEventId: '' },
    { ...base, webhookEventId: 'a\nb' },
    { ...base, webhookEventId: 'a b' },
    { ...base, webhookEventId: 'x'.repeat(201) },
    { ...base, webhookEventId: 42 },
    null,
    5,
    'text',
    [],
  ];
  const result = await env.send(events);
  assert.equal(result.ack, true);
  assert.ok(outcomes(result).every((o) => o === 'unsupported_event_type'));
  assert.equal(env.calls.submit.length, 0);
  assert.equal(await env.text('state/seen-events/2030-01-12.txt'), null);
  assert.ok((await env.rows()).every((r) => r.webhookEventId === null && r.detail === 'webhookEventId'));
});

// ---- 順番・答えを待たない・失敗 ----

test('ack は、質問を書いた知らせ(onOpened)を受け、控えを書いた後で、答えは待たない。質問の出来事の行は handoff が書き、受け口は書かない', async () => {
  const order = [];
  const env = await makeEnv();
  await makeOwner(env);
  const store = { ...env.store, appendLine: async (rel, line) => (order.push(`seen:${rel.startsWith('state/seen-events/')}`), env.store.appendLine(rel, line)) };
  const log = { ...env.log, event: async (row) => (order.push(`record:${row.outcome}`), env.log.event(row)) };
  env.beh.submit = (ev, extras, hooks) => {
    order.push('submit');
    setTimeout(() => {
      order.push('opened');
      hooks.onOpened({ questionId: 'q-20300112-031500-0a0b0d', outcome: 'question_opened' });
    }, 60);
    return new Promise(() => {});
  };
  const intake = createIntake({ ...env.ctx, store, log });
  const raced = await Promise.race([intake.handleEnvelope(envelope([say(userSource(OWNER), '予定は?')])), delay(4000).then(() => 'timeout')]);
  order.push('ack');
  assert.notEqual(raced, 'timeout');
  assert.equal(raced.ack, true);
  assert.deepEqual(order, ['submit', 'opened', 'seen:true', 'ack']);
  assert.equal((await env.rows()).length, 0);
});

test('質問を書いた知らせが待ちの上限の内に来なければ nack(question_write_timeout)・控えに足さない・受け口は記録の行を足さない', async () => {
  const env = await makeEnv({ intake: { submitWaitMs: 100 } });
  await makeOwner(env);
  const asked = say(userSource(OWNER), '予定は?');
  env.beh.submit = () => new Promise(() => {});
  const started = Date.now();
  const result = await env.send([asked]);
  const took = Date.now() - started;
  assert.equal(result.ack, false);
  assert.equal(result.reason, 'question_write_timeout');
  assert.deepEqual(outcomes(result), [null]);
  assert.ok(took >= 90 && took < 3000, `待ち ${took} ms`);
  assert.deepEqual(await env.rows(), []);
  assert.equal(await env.text('state/seen-events/2030-01-12.txt'), null, '控えに足さない');
});

test('質問を書いた知らせが待ちの上限の内に来れば、控えへの追記が上限より遅くても nack しない(上限で区切るのは質問の書き込みまで)', async () => {
  const env = await makeEnv({ intake: { submitWaitMs: 100 } });
  await makeOwner(env);
  const store = {
    ...env.store,
    appendLine: async (rel, line) => {
      if (rel.startsWith('state/seen-events/')) await delay(400);
      return env.store.appendLine(rel, line);
    },
  };
  const intake = createIntake({ ...env.ctx, store });
  const asked = say(userSource(OWNER), '予定は?');
  const result = await intake.handleEnvelope(envelope([asked]));
  assert.equal(result.ack, true);
  assert.deepEqual(outcomes(result), ['question_opened']);
  assert.equal(env.calls.submit.length, 1);
  assert.deepEqual(((await env.text('state/seen-events/2030-01-12.txt')) ?? '').split('\n').filter((l) => l === asked.webhookEventId), [asked.webhookEventId]);
});

test('書くのが遅くて nack した出来事の再送で、質問は 2 つにならない(書いている途中の再送は続きを待ち、書けた後の再送は duplicate_event)', async () => {
  const env = await makeEnv({ intake: { submitWaitMs: 300 } });
  await makeOwner(env);
  // 書いた知らせは、試験が決めた時に出す(時計の遅れに左右されない)。
  const hooksOf = [];
  env.beh.submit = (ev, extras, hooks) => {
    hooksOf.push(hooks);
    return new Promise(() => {});
  };
  const seenCount = async (id) => ((await env.text('state/seen-events/2030-01-12.txt')) ?? '').split('\n').filter((line) => line === id).length;
  const until = async (ok) => {
    for (let i = 0; i < 500 && !(await ok()); i += 1) await delay(10);
    assert.equal(await ok(), true);
  };
  // 書いている途中の再送: 1 回目は nack。再送は同じ書き込みの続きを待ち(済みと答えて捨てない)、書けたら控えに足して ack。
  const early = say(userSource(OWNER), '途中で再送');
  const first = await env.send([early]);
  assert.equal(first.ack, false);
  assert.equal(first.reason, 'question_write_timeout');
  assert.equal(await seenCount(early.webhookEventId), 0);
  let secondDone = false;
  const secondP = env.send([early]).then((r) => {
    secondDone = true;
    return r;
  });
  await delay(100);
  assert.equal(secondDone, false, '書き終わる前の再送は、続きを待つ');
  assert.equal(await seenCount(early.webhookEventId), 0, '書き終わる前は控えに足さない');
  hooksOf[0].onOpened({ questionId: 'q-20300112-031500-0b0c0d', outcome: 'question_opened' });
  const second = await secondP;
  assert.equal(second.ack, true);
  assert.deepEqual(outcomes(second), ['question_opened']);
  assert.equal(await seenCount(early.webhookEventId), 1);
  const third = await env.send([early]);
  assert.deepEqual(outcomes(third), ['duplicate_event']);
  assert.equal(env.calls.submit.length, 1);
  // 書けた後の再送: nack の後に書き終えたら控えに足し、再送は duplicate_event。
  const late = say(userSource(OWNER), '後で再送');
  const nacked = await env.send([late]);
  assert.equal(nacked.ack, false);
  assert.equal(await seenCount(late.webhookEventId), 0);
  hooksOf[1].onOpened({ questionId: 'q-20300112-031500-0e0f10', outcome: 'question_opened' });
  await until(async () => (await seenCount(late.webhookEventId)) === 1);
  const again = await env.send([late]);
  assert.equal(again.ack, true);
  assert.deepEqual(outcomes(again), ['duplicate_event']);
  assert.equal(env.calls.submit.length, 2);
  assert.equal(await seenCount(late.webhookEventId), 1);
  assert.equal((await seenCount(early.webhookEventId)) >= 1, true);
});

test('同じ会話の出来事は来た順に 1 つずつ・別の会話は待たない', async () => {
  const env = await makeEnv({ intake: { submitWaitMs: 5000 } });
  await makeOwner(env);
  await env.parts.access.add('user', FRIEND);
  const log = [];
  // 1 は、別の会話の 3 が始まるまで終わらない(3 が 1 を待たされていれば、3 秒で諦めて判定が赤になる)。
  let thirdStarted;
  const third = new Promise((resolve) => {
    thirdStarted = resolve;
  });
  env.beh.submit = async (ev) => {
    const name = ev.message.text;
    log.push(`start:${name}`);
    if (name === '3') thirdStarted();
    if (name === '1') await Promise.race([third, delay(3000)]);
    else await delay(20);
    log.push(`end:${name}`);
    return { outcome: 'merged' };
  };
  const [a, b, c] = await Promise.all([
    env.intake.handleEnvelope(envelope([say(userSource(OWNER), '1')])),
    env.intake.handleEnvelope(envelope([say(userSource(OWNER), '2')])),
    env.intake.handleEnvelope(envelope([say(userSource(FRIEND), '3')])),
  ]);
  assert.deepEqual([a.ack, b.ack, c.ack], [true, true, true]);
  assert.ok(log.indexOf('end:1') < log.indexOf('start:2'), log.join(','));
  assert.ok(log.indexOf('start:3') < log.indexOf('end:1'), log.join(','));
});

test('submit が投げたら nack(ack が false)・記録に error・控えに足さず、つなぎ直しの再送を処理する', async () => {
  const env = await makeEnv();
  await makeOwner(env);
  const asked = say(userSource(OWNER), '予定は?');
  env.beh.submit = async () => {
    throw reasons.fail('store_busy', 'lock conversation');
  };
  const failed = await env.send([asked]);
  assert.deepEqual(failed, { ack: false, reason: 'store_busy', results: [{ webhookEventId: asked.webhookEventId, type: 'message', outcome: null, error: 'store_busy' }] });
  assert.equal(await env.text('state/seen-events/2030-01-12.txt'), null, '控えに足さない');
  const [row] = await env.rows();
  assert.deepEqual([row.outcome, row.error, row.detail], [null, 'store_busy', 'lock conversation']);
  env.beh.submit = (ev, extras, hooks) => {
    hooks.onOpened({ questionId: 'q-20300112-031500-0c0d0e', outcome: 'question_opened' });
    return new Promise(() => {});
  };
  const retried = await env.send([asked]);
  assert.deepEqual(outcomes(retried), ['question_opened']);
  assert.equal(retried.ack, true);
  assert.equal(await env.text('state/seen-events/2030-01-12.txt'), `${asked.webhookEventId}\n`);
});

test('submit が質問を書いた知らせの前に投げたら nack・記録に error。知らせの後に投げても受け口は行を足さない(handoff の側が書く)', async () => {
  const env = await makeEnv();
  await makeOwner(env);
  env.beh.submit = () => new Promise((_, reject) => setTimeout(() => reject(Object.assign(new Error('x'), { reason: 'store_error' })), 80));
  const early = await env.send([say(userSource(OWNER), '予定は?')]);
  assert.equal(early.ack, false);
  assert.equal(early.reason, 'store_error');
  const [row] = await env.rows();
  assert.deepEqual([row.outcome, row.error], [null, 'store_error']);
  env.beh.submit = (ev, extras, hooks) => {
    hooks.onOpened({ questionId: 'q-20300112-031500-0d0e0f', outcome: 'question_opened' });
    return new Promise((_, reject) => setTimeout(() => reject(Object.assign(new Error('x'), { reason: 'store_error' })), 80));
  };
  const opened = await env.send([say(userSource(OWNER), '次の予定は?')]);
  assert.equal(opened.ack, true);
  assert.deepEqual(outcomes(opened), ['question_opened']);
  await delay(200);
  assert.equal((await env.rows()).length, 1);
});

test('access が置き場の失敗を投げたら nack(reason は理由の語)・値の入らない detail・控えに足さない。続きの出来事は処理する', async () => {
  const env = await makeEnv();
  await makeOwner(env);
  const real = env.parts.access;
  let broken = true;
  env.parts.access = {
    ...real,
    decide: async (ev) => {
      if (broken) throw new reasons.ReasonError('store_error', 'EIO state/access.json');
      return real.decide(ev);
    },
  };
  const first = say(userSource(OWNER), '1 つ目');
  const second = event('unfollow', userSource(FRIEND));
  const failed = await env.send([first, second]);
  assert.equal(failed.ack, false);
  assert.equal(failed.reason, 'store_error');
  assert.deepEqual(outcomes(failed), [null, 'unfollowed']);
  assert.equal(failed.results[0].error, 'store_error');
  const rows = await env.rows();
  assert.deepEqual([rows[0].error, rows[0].detail], ['store_error', 'EIO state/access.json']);
  broken = false;
  const retried = await env.send([first, second]);
  assert.equal(retried.ack, true);
  assert.deepEqual(outcomes(retried), ['question_opened', 'duplicate_event']);
});

test('予期しない例外(理由の語を持たない)は internal_error。例外の文の値は記録に出ない', async () => {
  const env = await makeEnv();
  await makeOwner(env);
  env.parts.access = {
    ...env.parts.access,
    decide: async () => {
      throw new TypeError(`内部の値 ${SECRET} をそのまま出す例外`);
    },
  };
  const failed = await env.send([say(userSource(OWNER), '予定は?')]);
  assert.deepEqual([failed.ack, failed.reason, failed.results[0].error], [false, 'internal_error', 'internal_error']);
  const [row] = await env.rows();
  assert.deepEqual([row.error, row.detail], ['internal_error', 'TypeError']);
  assert.deepEqual(await filesContaining(env.home, SECRET), []);
  assert.doesNotMatch(env.stderr.text(), new RegExp(SECRET));
});

test('振り分けが済んだ後に記録だけ書けない時は、控えを残して nack(同じ出来事に 2 回 答えない)。再送は重複として記録される', async () => {
  const env = await makeEnv();
  await makeOwner(env);
  let failures = 1;
  const log = {
    ...env.log,
    event: async (row) => {
      if (failures > 0) {
        failures -= 1;
        throw new reasons.ReasonError('store_error', 'EIO state/log');
      }
      return env.log.event(row);
    },
  };
  const intake = createIntake({ ...env.ctx, log });
  // 受け口が自分で記録を書く出来事(呼ばれていないグループの発話)で見る。質問の行は handoff が書く。
  const asked = say(groupSource(GROUP, OWNER), '雑談');
  const failed = await intake.handleEnvelope(envelope([asked]));
  assert.deepEqual([failed.ack, failed.reason], [false, 'store_error']);
  const retried = await intake.handleEnvelope(envelope([asked]));
  assert.deepEqual([retried.ack, outcomes(retried)], [true, ['duplicate_event']]);
  assert.equal(env.calls.submit.length, 0);
  assert.match(env.stderr.text(), /event_record_failed reason=store_error/);
});

// ---- 口の形(本物の access でなく、付録の形の作り物) ----

test('access の口の使い方: 出来事をそのまま渡し、verdict ごとに記録の語を決める(知らない語は not_allowed)', async () => {
  const env = await makeEnv({ real: false });
  const seen = [];
  const conversation = { type: 'user', id: OWNER };
  env.parts.access = {
    decide: async (ev) => {
      seen.push(['decide', ev]);
      const word = ev.message.text;
      if (word === 'question') return { verdict: 'question', outcome: null, conversation, registeredNow: false };
      if (word === 'pairing') return { verdict: 'pairing', outcome: 'pairing_ok', conversation, registeredNow: true };
      if (word === 'drop') return { verdict: 'drop', outcome: 'not_addressed', conversation, registeredNow: false };
      if (word === 'unknown-word') return { verdict: 'drop', outcome: 'no_such_word', conversation, registeredNow: false };
      return { verdict: 'drop', outcome: null, conversation, registeredNow: false };
    },
    onFollow: async (ev) => (seen.push(['follow', ev]), { outcome: 'candidate_recorded' }),
    onJoin: async (ev) => (seen.push(['join', ev]), { outcome: 'join_owner_absent', conversation: { type: 'group', id: GROUP } }),
    onLeave: async (ev) => (seen.push(['leave', ev]), { outcome: 'left', conversation: { type: 'group', id: GROUP } }),
    list: async () => ({ groups: [GROUP], rooms: [], users: [] }),
  };
  const events = [
    say(userSource(OWNER), 'question'),
    say(userSource(OWNER), 'pairing'),
    say(userSource(OWNER), 'drop'),
    say(userSource(OWNER), 'unknown-word'),
    say(userSource(OWNER), 'nothing'),
    event('follow', userSource(FRIEND)),
    event('join', groupSource(GROUP)),
    event('leave', groupSource(GROUP)),
  ];
  const result = await env.send(events);
  assert.deepEqual(outcomes(result), ['question_opened', 'pairing_ok', 'not_addressed', 'not_allowed', 'not_allowed', 'candidate_recorded', 'join_owner_absent', 'left']);
  assert.deepEqual(seen.map(([name]) => name), ['decide', 'decide', 'decide', 'decide', 'decide', 'follow', 'join', 'leave']);
  for (const [i, [, ev]] of seen.entries()) assert.deepEqual(ev, events[i]);
  assert.equal(env.calls.submit.length, 1);
});

test('people の口の使い方: 名簿の更新は会話と利用者の ID の配列だけを渡す', async () => {
  const env = await makeEnv({ real: false });
  env.parts.access = { list: async () => ({ groups: [GROUP], rooms: [ROOM], users: [] }) };
  await env.send([
    event('memberJoined', roomSource(ROOM), { joined: { members: [{ type: 'user', userId: FRIEND }] } }),
    event('memberLeft', groupSource(GROUP), { left: { members: [{ type: 'user', userId: FRIEND }, { type: 'user', userId: STRANGER }] } }),
  ]);
  assert.deepEqual(env.calls.joined, [{ conversation: { type: 'room', id: ROOM }, ids: [FRIEND] }]);
  assert.deepEqual(env.calls.left, [{ conversation: { type: 'group', id: GROUP }, ids: [FRIEND, STRANGER] }]);
});

// ---- 記録の形・本文を持たない・値を出さない ----

test('出来事の記録の形: 決まった欄だけ・schema に合う・時刻は今の時刻・不正な ID と種類は null と unknown', async () => {
  const env = await makeEnv();
  await makeOwner(env);
  const weird = { ...say({ type: 'user', userId: 'Unot-hex' }, '予定は?'), type: 'message' };
  const noType = { ...event('follow', { type: 'robot', userId: FRIEND }), type: 'F o l l o w' };
  await env.send([say(userSource(OWNER), '予定は?'), say(groupSource(GROUP, OWNER), '雑談'), weird, noType, event('unfollow', userSource(FRIEND), { deliveryContext: {} })]);
  const rows = await env.rows();
  // 1 つ目(質問)の行は handoff が書く。受け口が書くのは残りの 4 行。
  assert.equal(rows.length, 4);
  const schema = createSchema();
  for (const row of rows) {
    assert.deepEqual(schema.validate('event-record', row).errors, []);
    assert.equal(row.at, '2030-01-12T03:15:00.000Z');
    for (const key of Object.keys(row)) assert.ok(['at', 'type', 'sourceType', 'conversationId', 'userId', 'webhookEventId', 'isRedelivery', 'outcome', 'error', 'detail'].includes(key), key);
  }
  assert.deepEqual([rows[0].type, rows[0].sourceType, rows[0].conversationId, rows[0].userId, rows[0].isRedelivery], ['message', 'group', GROUP, OWNER, false]);
  assert.deepEqual([rows[1].conversationId, rows[1].userId, rows[1].outcome], [null, null, 'not_allowed']);
  assert.deepEqual([rows[2].type, rows[2].sourceType, rows[2].outcome], ['unknown', null, 'unsupported_event_type']);
  assert.equal(rows[3].isRedelivery, null);
});

test('呼ばれていない発話・許可の無い発話・違うコードの本文は、置き場の全部のファイルに無い(出来事の記録にも控えにも入らない)', async () => {
  const env = await makeEnv();
  await makeOwner(env);
  await env.parts.access.add('group', GROUP);
  await env.parts.access.startPairing('user');
  const quiet = ['沈黙の印-未呼び出し-31a7', '沈黙の印-許可なし-b25c', '沈黙の印-別の会話-0d9e', '沈黙の印-全員あて-77ff', '沈黙の印-ID無し-4e4e'];
  const all = [{ index: 0, length: 4, type: 'all' }];
  await env.send([
    say(groupSource(GROUP, FRIEND), quiet[0], [toOwner]),
    say(userSource(STRANGER), quiet[1]),
    say(groupSource(G('9'), STRANGER), quiet[2], [callBot]),
    say(groupSource(GROUP, FRIEND), quiet[3], all),
    say(groupSource(GROUP), quiet[4]),
    say(userSource(STRANGER), 'ZZZZ-ZZZZ'),
    say(userSource(STRANGER), 'ZZZZ-ZZZZ-沈黙の印-コード違い'),
  ]);
  const asked = '質問の印-呼ばれた-a1b2';
  await env.send([say(groupSource(GROUP, FRIEND), asked, [callBot])]);
  for (const marker of [...quiet, 'ZZZZ', 'コード違い']) assert.deepEqual(await filesContaining(env.home, marker), [], marker);
  assert.deepEqual(await filesContaining(env.home, asked), [], '質問の本文は、受け口が置き場に書かない(質問の書き手は別の部品)');
  assert.ok(!JSON.stringify(env.calls.observe).includes('沈黙の印'));
  assert.doesNotMatch(env.stderr.text(), /沈黙の印/);
  assert.equal(env.calls.submit.length, 1);
});

test('値を出さない: 橋の共有の鍵が、置き場の全部のファイルと標準エラーに出ない(署名の失敗・例外・記録のどの道でも)', async () => {
  const env = await makeEnv();
  await makeOwner(env);
  await env.send([say(userSource(OWNER), '予定は?')], '別の鍵-別の鍵-別の鍵');
  await env.send([say(userSource(OWNER), `鍵は ${SECRET} です`)]);
  env.parts.access = {
    ...env.parts.access,
    decide: async () => {
      throw new Error(SECRET);
    },
  };
  await env.send([say(userSource(OWNER), '予定は?')]);
  assert.deepEqual(await filesContaining(env.home, SECRET), []);
  assert.deepEqual(await filesContaining(env.home, hmac.hmacSha256Base64(SECRET, 'x')), []);
  assert.doesNotMatch(env.stderr.text(), new RegExp(SECRET));
});

test('流れ込む値: 記号・改行・中かっこ・長い文・絵文字の入った本文は、質問の口へそのまま届く(置き場へは書かない)', async () => {
  const env = await makeEnv();
  await makeOwner(env);
  const long = `${'あ'.repeat(6000)}${TRICKY}`;
  const result = await env.send([say(userSource(OWNER), TRICKY), say(userSource(OWNER), long), say(userSource(OWNER), '{}'), say(userSource(OWNER), '\n')]);
  assert.deepEqual(outcomes(result), ['question_opened', 'question_opened', 'question_opened', 'question_opened']);
  assert.equal(env.calls.submit[0].event.message.text, TRICKY);
  assert.equal(env.calls.submit[1].event.message.text, long);
  assert.deepEqual(await filesContaining(env.home, 'あああああ'), []);
  assert.deepEqual(await filesContaining(env.home, '{{y}}'), []);
});

test('止まった書き手の錠が残っていても、受け口の書き込みは通る(控えの追記の錠も古さで外れる)', async () => {
  const env = await makeEnv();
  await makeOwner(env);
  const dir = join(env.home, 'state/locks/append-state-seen-events-2030-01-12-txt.lock');
  await mkdir(dir, { recursive: true });
  const file = join(dir, 'owner.json');
  await writeFile(file, `${JSON.stringify({ pid: 2147483646, token: 'gone', at: '2030-01-01T00:00:00.000Z' })}\n`);
  const old = new Date(Date.now() - 120000);
  await utimes(file, old, old);
  assert.deepEqual(outcomes(await env.send([say(userSource(OWNER), '予定は?')])), ['question_opened']);
});
