import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { SCHEMA_NAMES, createSchema, firstErrorText, validateWith } from '../lib/core/schema.mjs';

const SCHEMA_DIR = new URL('../../spec/schemas/', import.meta.url);
const schema = createSchema();

// ID は文字を組み立てて作る(32 字の並びをそのまま書かない)。
const U1 = 'U' + 'a'.repeat(32);
const U2 = 'U' + 'b'.repeat(32);
const G1 = 'C' + 'c'.repeat(32);
const T = '2030-01-12T03:15:00.000Z';
const Q = 'q-20300112-031500-1a2b3c';
const TRICKY = `記号 "{}" \\ <> & 🍎\n改行\tタブ ${'あ'.repeat(3000)}`;
const KEY = ['0f8fad5b', 'd9cb', '469f', 'a165', '70867728950e'].join('-');

const record = { addressAs: 'みどりさん', relationToOwner: '家族', role: null, distance: 'close', notes: ['週末は早起き'], conversationNotes: [] };
const personEntry = { userId: U2, displayName: 'みどり', isOwner: false, mentionable: true, recordStatus: 'profiled', record };

const valid = {
  config: { schema: 'aafc-config/1', bridge: { url: 'wss://example.com/bridge' }, line: { channelId: '1234567890', assertionKid: 'kid-1', apiBase: 'http://api.example.com:8789' }, answerer: { onItem: ['node', 'answer.mjs'] }, push: { selfCap: null } },
  question: {
    schema: 'aafc-question/1', id: Q, kind: 'question', receivedAt: T, eventTimestamp: T,
    conversation: { type: 'group', id: G1, name: '週末の予定' }, requesterUserId: U1, text: TRICKY, webhookEventId: 'ev-1',
    followUps: [{ at: T, text: 'もう 1 つ', requesterUserId: null }], lastActivityAt: T, speechStyle: 'casual',
    threadHistory: [{ id: 'q-20300111-090000-abcdef', receivedAt: T, text: '前の質問', followUps: [], answerText: null, closeReason: 'answer_timeout' }],
    contextExcerpt: null,
    people: { requester: { ...personEntry, userId: U1, isOwner: true, recordStatus: 'none', record: null }, mentioned: [personEntry], roster: [{ userId: U2, displayName: null, addressAs: 'みどりさん', relationToOwner: '家族', distance: 'close', mentionable: true }] },
    closedAt: null, closeReason: null,
  },
  task: {
    schema: 'aafc-task/1', id: 't-20300112-031500-1a2b3c', kind: 'task', task: 'people-build', createdAt: T,
    conversation: { type: 'group', id: G1, name: null }, context: { text: TRICKY, messages: [{ at: null, speaker: '佐藤', text: '発注します' }] },
    roster: [{ userId: U2, displayName: '佐藤' }], people: [{ userId: U2, status: 'seen', rev: 1 }], closedAt: null,
  },
  answer: { schema: 'aafc-answer/1', id: Q, text: '{midori} さん、確認お願いします。{{そのまま}}', mentions: { midori: { userId: U2 }, everyone: { all: true } }, usedPeople: [U2], answeredAt: T },
  'outbox-item': { schema: 'aafc-outbox/1', id: 'o-20300112-031500-1a2b3c', to: 'owner', text: '明日の予定です', priority: 'normal', createdAt: T },
  person: {
    schema: 'aafc-person/1', userId: U2, addressAs: 'みどりさん', relationToOwner: '家族', role: null, distance: 'close', notes: ['早起き'],
    perConversation: { [G1]: { notes: ['週末の担当'] } },
    basis: [{ field: 'addressAs', source: 'provider', at: T, conversationId: G1 }, { field: `perConversation.${G1}`, source: 'owner-said', at: T, conversationId: null }],
    status: 'profiled', updatedAt: T, rev: 3,
  },
  roster: { schema: 'aafc-roster/1', conversationId: G1, members: { [U1]: { firstSeenAt: T, lastSeenAt: T, present: true, displayName: { value: '持ち主', fetchedAt: T } }, [U2]: { firstSeenAt: T, lastSeenAt: T, present: false, displayName: null } }, updatedAt: T },
  'context-request': { contract: 'context-provider/1', kind: 'conversation-history', conversation: { type: 'group', id: G1, name: '週末の予定' }, reason: 'join', since: null, maxChars: 4000 },
  'context-response': { contract: 'context-provider/1', status: 'ok', matchedBy: 'name-exact', source: 'text-file', fetchedAt: T, text: TRICKY, messages: [{ at: T, speaker: 'みどり', text: 'はい' }] },
  'push-ledger': {
    schema: 'aafc-push-ledger/1', month: '2030-01', quota: { type: 'limited', value: 200, fetchedAt: T }, selfCap: 180, used: 3,
    reserved: [{ key: KEY, at: T, to: G1, kind: 'answer', recipients: 4 }], lineUsage: { totalUsage: 5, fetchedAt: T }, capReached: false,
    entries: [{ at: T, to: U1, kind: 'proactive', recipients: 1, note: '', retryKey: KEY }],
  },
  'bridge-message': { type: 'deliver', id: 'd-1', body: '{"events":[]}', signature: 'c2lnbmF0dXJl', receivedAt: 1894419300000 },
  'event-record': { at: T, type: 'message', sourceType: 'group', conversationId: G1, userId: null, webhookEventId: 'ev-1', isRedelivery: false, outcome: 'not_addressed' },
};

function without(obj, key) {
  const copy = structuredClone(obj);
  delete copy[key];
  return copy;
}

function withValue(obj, path, value) {
  const copy = structuredClone(obj);
  const keys = path.split('.');
  let cur = copy;
  for (const k of keys.slice(0, -1)) cur = cur[k];
  cur[keys.at(-1)] = value;
  return copy;
}

const invalid = [
  ['config', withValue(valid.config, 'access', { groupReplyMode: 'all' }), 'access.groupReplyMode enum'],
  ['config', withValue(valid.config, 'handoff', { pollMs: 1.5 }), 'handoff.pollMs type'],
  ['config', withValue(valid.config, 'answerer', { onItem: [] }), 'answerer.onItem minItems'],
  ['question', without(valid.question, 'people'), 'people required'],
  ['question', withValue(valid.question, 'conversation.id', 'X123'), 'conversation.id pattern'],
  ['question', withValue(valid.question, 'speechStyle', 'rude'), 'speechStyle enum'],
  ['question', withValue(valid.question, 'text', 'あ'.repeat(20001)), 'text maxLength'],
  ['question', withValue(valid.question, 'people.mentioned', [{ ...personEntry, recordStatus: 'known' }]), 'people.mentioned[0].recordStatus enum'],
  ['question', withValue(valid.question, 'closeReason', 'done'), 'closeReason enum'],
  ['task', withValue(valid.task, 'task', 'other'), 'task const'],
  ['task', withValue(valid.task, 'people', [{ userId: U2, status: 'seen', rev: 0 }]), 'people[0].rev minimum'],
  ['answer', withValue(valid.answer, 'text', ''), '(根) anyOf'],
  ['outbox-item', withValue(valid['outbox-item'], 'text', ''), '(根) anyOf'],
  ['answer', withValue(valid.answer, 'mentions', { 'bad-slot': { userId: U2 } }), 'mentions.bad-slot pattern'],
  ['answer', withValue(valid.answer, 'mentions', { midori: { all: false } }), 'mentions.midori anyOf'],
  ['answer', withValue(valid.answer, 'usedPeople', ['C' + 'c'.repeat(32)]), 'usedPeople[0] pattern'],
  ['outbox-item', withValue(valid['outbox-item'], 'priority', 'high'), 'priority enum'],
  ['outbox-item', withValue(valid['outbox-item'], 'to', 'everyone'), 'to pattern'],
  ['person', withValue(valid.person, 'status', 'observed'), 'status enum'],
  ['person', withValue(valid.person, 'basis', [{ field: 'nickname', source: 'provider', at: T, conversationId: null }]), 'basis[0].field pattern'],
  ['person', withValue(valid.person, 'basis', [{ field: 'role', source: 'guess', at: T, conversationId: null }]), 'basis[0].source enum'],
  ['person', withValue(valid.person, 'notes', Array.from({ length: 101 }, () => 'n')), 'notes maxItems'],
  ['roster', withValue(valid.roster, 'members', { [U1]: { firstSeenAt: T, lastSeenAt: T, present: 'yes', displayName: null } }), `members.${U1}.present type`],
  ['roster', withValue(valid.roster, 'members', { [G1]: { firstSeenAt: T, lastSeenAt: T, present: true, displayName: null } }), `members.${G1} pattern`],
  ['context-request', withValue(valid['context-request'], 'reason', 'boot'), 'reason enum'],
  ['context-response', withValue(valid['context-response'], 'matchedBy', 'fuzzy'), 'matchedBy enum'],
  ['context-response', without(valid['context-response'], 'text'), 'text required'],
  ['push-ledger', withValue(valid['push-ledger'], 'used', -1), 'used minimum'],
  ['push-ledger', withValue(valid['push-ledger'], 'month', '2030-1'), 'month pattern'],
  ['bridge-message', { type: 'auth', v: 2, ts: 1, sig: 'c2ln' }, '(根) anyOf'],
  ['bridge-message', { type: 'ping' }, '(根) anyOf'],
  ['event-record', withValue(valid['event-record'], 'outcome', 'Not Addressed'), 'outcome pattern'],
  ['event-record', without(valid['event-record'], 'webhookEventId'), 'webhookEventId required'],
];

test('spec/schemas/ の 12 本が JSON として読め、名前の一覧と同じ', () => {
  const files = readdirSync(SCHEMA_DIR).filter((n) => n.endsWith('.schema.json')).sort();
  assert.deepEqual(files, SCHEMA_NAMES.map((n) => `${n}.schema.json`).sort());
  assert.equal(files.length, 12);
  for (const f of files) {
    const parsed = JSON.parse(readFileSync(new URL(f, SCHEMA_DIR), 'utf8'));
    assert.equal(typeof parsed, 'object');
    assert.ok(parsed.title, f);
  }
});

test('通る例: 12 の形の見本が全部 通る', () => {
  for (const name of SCHEMA_NAMES) {
    const r = schema.validate(name, valid[name]);
    assert.deepEqual(r.errors, [], name);
  }
});

test('断られる例: 場所と規則が決まった形で返り、値を含まない', () => {
  for (const [name, value, expected] of invalid) {
    const r = schema.validate(name, value);
    assert.equal(r.ok, false, `${name} ${expected}`);
    assert.equal(firstErrorText(r), expected, name);
    for (const e of r.errors) assert.deepEqual(Object.keys(e).sort(), ['path', 'rule']);
  }
});

test('知らない欄は読み飛ばす・形の違う根は断る', () => {
  assert.ok(schema.validate('answer', { ...valid.answer, futureField: { x: 1 } }).ok);
  assert.equal(firstErrorText(schema.validate('answer', [valid.answer])), '(根) type');
  assert.equal(firstErrorText(schema.validate('answer', null)), '(根) type');
});

test('片付けた答えと先出し(本文が空・purgedAt つき)は形に合う。purgedAt の無い空の本文は合わない', () => {
  for (const name of ['answer', 'outbox-item']) {
    assert.deepEqual(schema.validate(name, { ...valid[name], text: '', purgedAt: T }).errors, [], name);
    assert.equal(schema.validate(name, { ...valid[name], text: '' }).ok, false, name);
    assert.equal(firstErrorText(schema.validate(name, { ...valid[name], purgedAt: 'yesterday' })), 'purgedAt pattern', name);
  }
});

test('check は理由の語で断る', () => {
  assert.throws(() => schema.check('answer', withValue(valid.answer, 'text', ''), 'answer_invalid'), (e) => e.reason === 'answer_invalid' && e.detail === '(根) anyOf');
  assert.equal(schema.check('answer', valid.answer, 'answer_invalid'), valid.answer);
  assert.throws(() => schema.validate('unknown', {}), TypeError);
});

test('検査の部品: integer と number・null の型・const・入れ子の配列・$ref', () => {
  const s = {
    type: 'object',
    required: ['n'],
    properties: {
      n: { type: 'integer', minimum: 0, maximum: 10 },
      r: { type: 'number' },
      list: { type: 'array', items: { type: 'array', items: { $ref: '#small' } } },
      flag: { const: true },
    },
    $defs: { small: { $anchor: 'small', type: ['string', 'null'], maxLength: 2 } },
  };
  assert.ok(validateWith(s, { n: 3, r: 0.5, list: [['ab', null]], flag: true }).ok);
  assert.equal(firstErrorText(validateWith(s, { n: 3.5 })), 'n type');
  assert.equal(firstErrorText(validateWith(s, { n: 11 })), 'n maximum');
  assert.equal(firstErrorText(validateWith(s, { n: 1, r: Number.NaN })), 'r type');
  assert.equal(firstErrorText(validateWith(s, { n: 1, list: [['abc']] })), 'list[0][0] maxLength');
  assert.equal(firstErrorText(validateWith(s, { n: 1, flag: false })), 'flag const');
  assert.equal(firstErrorText(validateWith(s, {})), 'n required');
  assert.throws(() => validateWith({ $ref: '#nowhere' }, 1), TypeError);
  assert.throws(() => validateWith({ $ref: '#small', $defs: { a: { $anchor: 'small' }, b: { $anchor: 'small' } } }, 1), TypeError);
});
