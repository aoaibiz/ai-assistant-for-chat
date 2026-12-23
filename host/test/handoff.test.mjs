import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { ANSWER_REFUSALS, MESSAGES_PER_CALL, RETRY_BASE_MS, RETRY_MAX_MS, retryDelayMs, MESSAGE_CHARS, QUESTION_ID, capUnits, createHandoff, spawnEnv } from '../lib/parts/handoff.mjs';
import { createStore } from '../lib/core/store.mjs';
import { createClock } from '../lib/core/clock.mjs';
import { createLog } from '../lib/core/log.mjs';
import { createSchema } from '../lib/core/schema.mjs';
import { mergeConfig } from '../lib/core/config.mjs';
import * as reasons from '../lib/core/reasons.mjs';
import * as hmac from '../lib/core/hmac.mjs';

const CLI_MD = readFileSync(new URL('../../spec/cli.md', import.meta.url), 'utf8');
const T0 = '2030-01-12T03:15:00Z';
const hex = (c) => c.repeat(32);
const USER_A = `U${hex('a')}`;
const USER_B = `U${hex('b')}`;
const GROUP_1 = `C${hex('1')}`;
const GROUP_2 = `C${hex('2')}`;
const TRICKY = `記号 "引用" 'single' \\ / { } {{x}} <tag> & % $ 改行\n2 行目\r\nタブ\t 絵文字 🍎👨‍👩‍👧 終わり`;
const FAKE_BRIDGE = ['fake', 'bridge', 'secret', 'Z'.repeat(12)].join('-');
const FAKE_LINE = ['fake', 'line', 'secret', 'Y'.repeat(12)].join('-');
const FAKE_TOKEN = ['fake', 'access', 'token', 'X'.repeat(12)].join('-');

const homes = [];
after(async () => {
  for (const home of homes) await rm(home, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(fn, ms = 5000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > end) throw new Error('until: 時間切れ');
    await sleep(5);
  }
}

// 1 通ずつの字数が上限の内に収まるように、段落ごとに詰める(送り方の部品の代役)。
function splitText(text) {
  const out = [];
  let current = '';
  for (const para of text.split('\n\n')) {
    let rest = para;
    while (rest.length > MESSAGE_CHARS) {
      if (current !== '') out.push(current);
      current = '';
      out.push(rest.slice(0, MESSAGE_CHARS));
      rest = rest.slice(MESSAGE_CHARS);
    }
    const joined = current === '' ? rest : `${current}\n\n${rest}`;
    if (joined.length > MESSAGE_CHARS) {
      out.push(current);
      current = rest;
    } else {
      current = joined;
    }
  }
  if (current !== '') out.push(current);
  return out;
}

function fakeChild() {
  const child = new EventEmitter();
  child.unref = () => {};
  return child;
}

async function makeHarness({ config = {}, env = {}, secrets = [], parentEnv = {}, spawnImpl = null } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'aafc-handoff-'));
  homes.push(home);
  await writeFile(join(home, '.test-home'), '');
  const clockEnv = { AAFC_HOME: home, AAFC_TEST_MODE: '1', AAFC_NOW: T0, ...env };
  const store = createStore(home);
  const clock = createClock({ home, env: clockEnv });
  const schema = createSchema();
  const errLines = [];
  const log = createLog({ store, clock, schema, stderr: { write: (s) => errLines.push(String(s)) }, home });
  for (const s of secrets) log.addSecret(s);
  const cfg = mergeConfig({ handoff: { pollMs: 20 }, ...config });
  const calls = { fetch: [], block: [], validate: [], build: [], delivered: [], spawned: [] };
  const fake = {
    stale: new Set(),
    excerpts: new Map(),
    blocks: new Map(),
    failFetch: false,
    failBlock: false,
    failBuild: false,
    mentionError: null,
    deliver: null,
  };
  const parts = {
    context: {
      async isStale(id) {
        return fake.stale.has(id);
      },
      async fetchFor(conversation, reason) {
        calls.fetch.push({ id: conversation.id, reason });
        if (fake.failFetch) throw new reasons.ReasonError('context_timeout', 'fake');
        fake.stale.delete(conversation.id);
        return { status: 'ok', outcome: null, savedAt: clock.iso() };
      },
      async excerptFor(id) {
        return fake.excerpts.get(id) ?? null;
      },
    },
    people: {
      async blockFor(event) {
        calls.block.push(event);
        if (fake.failBlock) throw new Error('block');
        const id = event.source.groupId ?? event.source.roomId ?? event.source.userId;
        return fake.blocks.get(id) ?? { requester: null, mentioned: [], roster: [] };
      },
      async validateMentions(args) {
        calls.validate.push(args);
        if (fake.mentionError) {
          const err = await fake.mentionError(args);
          if (err) throw err;
        }
        return { count: Object.keys(args.mentions).length };
      },
      async ensureBuildTask(conversation) {
        calls.build.push(conversation);
        if (fake.failBuild) throw new Error('build');
        return { taskId: null, created: false };
      },
    },
    delivery: {
      splitText,
      async deliverAnswer(args) {
        calls.delivered.push(args);
        if (fake.deliver) return fake.deliver(args);
        return { status: 'delivered', via: 'reply', reason: null };
      },
    },
  };
  const ports = {
    spawnImpl:
      spawnImpl ??
      ((command, args, options) => {
        calls.spawned.push({ command, args, options });
        return fakeChild();
      }),
  };
  const ctx = { home, config: cfg, store, clock, log, reasons, schema, hmac, ports, parts, secrets: {}, env: parentEnv };
  const handoff = createHandoff(ctx);
  return {
    home,
    store,
    clock,
    log,
    ctx,
    handoff,
    calls,
    fake,
    errLines,
    setNow: (iso) => {
      clockEnv.AAFC_NOW = iso;
    },
  };
}

function textEvent({ id = 'ev-1', conversation = GROUP_1, user = USER_A, text = 'こんにちは', timestamp = Date.parse(T0), direct = false } = {}) {
  const source = direct ? { type: 'user', userId: conversation } : { type: 'group', groupId: conversation, ...(user ? { userId: user } : {}) };
  return {
    type: 'message',
    webhookEventId: id,
    timestamp,
    replyToken: ['reply', 'token', id].join('-'),
    source,
    message: { type: 'text', id: 'm1', text },
    deliveryContext: { isRedelivery: false },
  };
}

function extrasFor(conversation, over = {}) {
  const type = conversation.startsWith('U') ? 'user' : conversation.startsWith('R') ? 'room' : 'group';
  return { conversation: { type, id: conversation, name: type === 'group' ? '週末の予定' : null }, speechStyle: type === 'user' ? 'casual' : 'formal', ...over };
}

// 質問を出して、書かれた質問の番号と、答えが済むと解ける約束を返す。
async function open(h, event = textEvent(), extras = extrasFor(GROUP_1)) {
  const before = new Set(await h.store.list('state/questions'));
  const settled = h.handoff.submit(event, extras);
  const name = await until(async () => (await h.store.list('state/questions')).find((n) => !before.has(n)));
  const id = name.replace(/\.json$/, '');
  // 質問のファイルの後に、配達の記録と出来事の記録が続く。両方が揃うまで待つ。
  await until(async () => (await deliveries(h)).some((r) => r.id === id && r.status === 'waiting'));
  await until(async () => (await events(h)).some((e) => e.outcome === 'question_opened' && e.webhookEventId === event.webhookEventId));
  return { id, settled };
}

const question = (h, id) => h.store.readJson(`state/questions/${id}.json`);
const deliveries = async (h) => (await h.store.readJsonl('state/deliveries.jsonl')).rows;
const events = async (h) => (await h.store.readJsonl('state/log/events-2030-01.jsonl')).rows;
const answerDoc = (id, over = {}) => ({ schema: 'aafc-answer/1', id, text: '答えです', answeredAt: T0, ...over });
const refusal = (word, detail = 'fake') => new reasons.ReasonError(word, detail);

test('部品の口: 名前と引数が cli.md 付録 A.2 の handoff と同じ', async () => {
  const h = await makeHarness();
  const start = CLI_MD.indexOf('**handoff**(');
  const section = CLI_MD.slice(start, CLI_MD.indexOf('**context**(', start));
  const documented = [];
  for (const row of section.split('\n')) {
    const cells = row.split('|').map((c) => c.trim());
    if (cells.length < 3) continue;
    for (const m of cells[1].matchAll(/`(\w+)\(([^`]*)\)`/g)) {
      documented.push({ name: m[1], params: params(m[2]) });
    }
  }
  assert.deepEqual(documented.map((d) => d.name), ['start', 'stop', 'submit', 'nextOpenItem', 'getItem', 'writeAnswer', 'createTask', 'closeTask', 'poll']);
  for (const d of documented) {
    assert.equal(typeof h.handoff[d.name], 'function', d.name);
    assert.deepEqual(params(signatureOf(h.handoff[d.name])), d.params, d.name);
  }
  assert.equal(typeof ANSWER_REFUSALS[0], 'string');
  assert.equal(ANSWER_REFUSALS.length, 12);
  for (const word of ANSWER_REFUSALS) assert.ok(reasons.isReason(word), word);
  assert.equal(MESSAGES_PER_CALL, 5);
  assert.equal(MESSAGE_CHARS, 5000);
});

function signatureOf(fn) {
  const text = fn.toString();
  const from = text.indexOf('(');
  let depth = 0;
  for (let i = from; i < text.length; i += 1) {
    if (text[i] === '(') depth += 1;
    if (text[i] === ')') {
      depth -= 1;
      if (depth === 0) return text.slice(from + 1, i);
    }
  }
  return '';
}

// 引数の並びから名前だけを取り出す(既定値と波かっこは外す)。
function params(text) {
  const pieces = [];
  let depth = 0;
  let current = '';
  for (const ch of text) {
    if ('({['.includes(ch)) depth += 1;
    if (')}]'.includes(ch)) depth -= 1;
    if (ch === ',' && depth === 0) {
      pieces.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  pieces.push(current);
  return pieces
    .map((p) => {
      let top = '';
      let d = 0;
      for (const ch of p) {
        if ('({['.includes(ch)) d += 1;
        if (')}]'.includes(ch)) d -= 1;
        if (ch === '=' && d === 0) break;
        top += ch;
      }
      return top.replace(/[{}\s]/g, '').split('=')[0];
    })
    .filter((p) => p !== '');
}

test('新しい質問: spec/handoff.md §1 の全部の欄を、schema に合う形で書く', async () => {
  const h = await makeHarness();
  h.fake.excerpts.set(GROUP_1, '昨日の続きです');
  h.fake.blocks.set(GROUP_1, {
    requester: { userId: USER_A, displayName: 'みどりさん', isOwner: false, mentionable: true, recordStatus: 'none', record: null },
    mentioned: [],
    roster: [{ userId: USER_A, displayName: 'みどりさん', addressAs: null, relationToOwner: null, distance: null, mentionable: true }],
  });
  const { id } = await open(h, textEvent({ text: TRICKY }), extrasFor(GROUP_1));
  const q = await question(h, id);
  assert.match(q.id, QUESTION_ID);
  assert.ok(createSchema().validate('question', q).ok);
  assert.deepEqual(Object.keys(q).sort(), [
    'closeReason', 'closedAt', 'contextExcerpt', 'contextStale', 'conversation', 'eventTimestamp', 'followUps', 'id', 'kind',
    'lastActivityAt', 'people', 'receivedAt', 'requesterUserId', 'schema', 'speechStyle', 'text', 'threadHistory', 'webhookEventId',
  ]);
  assert.equal(q.contextStale, false, '新しい文脈は古い印を付けない');
  assert.equal(q.schema, 'aafc-question/1');
  assert.equal(q.kind, 'question');
  assert.equal(q.text, TRICKY);
  assert.equal(q.requesterUserId, USER_A);
  assert.equal(q.webhookEventId, 'ev-1');
  assert.deepEqual(q.conversation, { type: 'group', id: GROUP_1, name: '週末の予定' });
  assert.equal(q.receivedAt, '2030-01-12T03:15:00.000Z');
  assert.equal(q.eventTimestamp, '2030-01-12T03:15:00.000Z');
  assert.equal(q.lastActivityAt, q.receivedAt);
  assert.equal(q.speechStyle, 'formal');
  assert.equal(q.contextExcerpt, '昨日の続きです');
  assert.equal(q.people.requester.userId, USER_A);
  assert.equal(q.people.roster.length, 1);
  assert.deepEqual(q.followUps, []);
  assert.deepEqual(q.threadHistory, []);
  assert.equal(q.closedAt, null);
  assert.equal(q.closeReason, null);
  const rows = await deliveries(h);
  assert.deepEqual(rows.map((r) => [r.id, r.kind, r.status, r.via, r.reason]), [[id, 'answer', 'waiting', null, null]]);
  assert.deepEqual(Object.keys(rows[0]).sort(), ['at', 'conversationId', 'id', 'kind', 'mentionCount', 'mergedInto', 'reason', 'recipients', 'retryKey', 'status', 'usedPeople', 'via']);
  const evs = await events(h);
  assert.equal(evs.length, 1);
  assert.equal(evs[0].outcome, 'question_opened');
  assert.equal(evs[0].webhookEventId, 'ev-1');
  assert.equal(evs[0].conversationId, GROUP_1);
  assert.ok(!JSON.stringify(evs).includes('引用'));
});

test('1 対 1・話した人の ID が無い発話・話し方の既定・時刻の無い出来事', async () => {
  const h = await makeHarness({ config: { style: { direct: 'formal', group: 'casual' } } });
  const direct = await open(h, textEvent({ conversation: USER_A, direct: true, id: 'ev-d', timestamp: null }), { conversation: { type: 'user', id: USER_A, name: null } });
  const qd = await question(h, direct.id);
  assert.equal(qd.conversation.type, 'user');
  assert.equal(qd.requesterUserId, USER_A);
  assert.equal(qd.speechStyle, 'formal');
  assert.equal(qd.eventTimestamp, qd.receivedAt);
  const anonymous = await open(h, textEvent({ user: null, id: 'ev-n', conversation: GROUP_2 }), { conversation: { type: 'group', id: GROUP_2, name: null } });
  const qa = await question(h, anonymous.id);
  assert.equal(qa.requesterUserId, null);
  assert.equal(qa.speechStyle, 'casual');
  assert.deepEqual(qa.people, { requester: null, mentioned: [], roster: [] });
  assert.equal(qa.contextExcerpt, null);
  const room = await open(h, textEvent({ conversation: `R${hex('3')}`, id: 'ev-r' }), { conversation: { type: 'room', id: `R${hex('3')}`, name: null }, speechStyle: 'casual' });
  assert.equal((await question(h, room.id)).speechStyle, 'casual');
});

test('文脈: 古ければ書く前に question の理由で取り直す。取れなくても質問は進む', async () => {
  const h = await makeHarness();
  h.fake.stale.add(GROUP_1);
  h.fake.excerpts.set(GROUP_1, '取り直した後の文脈');
  const first = await open(h);
  assert.deepEqual(h.calls.fetch, [{ id: GROUP_1, reason: 'question' }]);
  assert.equal((await question(h, first.id)).contextExcerpt, '取り直した後の文脈');
  await h.handoff.writeAnswer(first.id, { text: 'はい' });
  await h.handoff.poll();
  await first.settled;
  const fresh = await open(h, textEvent({ id: 'ev-2' }));
  assert.equal(h.calls.fetch.length, 1);
  await h.handoff.writeAnswer(fresh.id, { text: 'はい' });
  await h.handoff.poll();
  await fresh.settled;
  h.fake.stale.add(GROUP_1);
  h.fake.failFetch = true;
  const third = await open(h, textEvent({ id: 'ev-3' }));
  assert.equal(h.calls.fetch.length, 2);
  assert.equal((await question(h, third.id)).text, 'こんにちは');
  assert.match(h.errLines.join(''), /文脈を取り直せませんでした/);
});

test('人の欄と手番: blockFor の返りをそのまま入れ、ensureBuildTask を会話つきで呼ぶ。失敗しても質問は進む', async () => {
  const h = await makeHarness();
  const first = await open(h);
  await until(() => h.calls.build.length > 0);
  assert.deepEqual(h.calls.build, [{ type: 'group', id: GROUP_1, name: '週末の予定' }]);
  assert.equal(h.calls.block.length, 1);
  assert.equal(h.calls.block[0].webhookEventId, 'ev-1');
  await h.handoff.writeAnswer(first.id, { text: 'はい' });
  await h.handoff.poll();
  await first.settled;
  h.fake.failBlock = true;
  h.fake.failBuild = true;
  const second = await open(h, textEvent({ id: 'ev-2' }));
  assert.deepEqual((await question(h, second.id)).people, { requester: null, mentioned: [], roster: [] });
  await until(() => h.calls.build.length === 2);
  assert.match(h.errLines.join(''), /人の欄を作れませんでした/);
  assert.match(h.errLines.join(''), /手番を立てられませんでした/);
  // 形に合わない人の欄は、空の欄に替えて質問を書く
  await h.handoff.writeAnswer(second.id, { text: 'はい' });
  await h.handoff.poll();
  h.fake.failBlock = false;
  h.fake.blocks.set(GROUP_1, { requester: { userId: 'bad' }, mentioned: [], roster: [] });
  const third = await open(h, textEvent({ id: 'ev-3' }));
  assert.deepEqual((await question(h, third.id)).people, { requester: null, mentioned: [], roster: [] });
  assert.match(h.errLines.join(''), /人の欄が形に合いません/);
});

test('追い打ちの束ね: followUps に足し、配達は先の質問の 1 回だけ', async () => {
  const h = await makeHarness();
  const first = await open(h, textEvent({ text: '一つ目' }));
  h.setNow('2030-01-12T03:16:00Z');
  const merged = await h.handoff.submit(textEvent({ id: 'ev-2', text: '二つ目 {x}\n改行', user: USER_B }), extrasFor(GROUP_1));
  assert.deepEqual(merged, { questionId: first.id, outcome: 'merged' });
  h.setNow('2030-01-12T03:17:00Z');
  await h.handoff.submit(textEvent({ id: 'ev-3', text: '三つ目', user: null }), extrasFor(GROUP_1));
  assert.deepEqual(await h.store.list('state/questions'), [`${first.id}.json`]);
  const q = await question(h, first.id);
  assert.equal(q.text, '一つ目');
  assert.deepEqual(q.followUps.map((f) => [f.text, f.requesterUserId]), [['二つ目 {x}\n改行', USER_B], ['三つ目', null]]);
  assert.equal(q.followUps[0].at, '2030-01-12T03:16:00.000Z');
  assert.equal(q.lastActivityAt, '2030-01-12T03:17:00.000Z');
  assert.equal(q.receivedAt, '2030-01-12T03:15:00.000Z');
  assert.ok(createSchema().validate('question', q).ok);
  const rows = await deliveries(h);
  assert.deepEqual(rows.map((r) => r.status), ['waiting', 'merged', 'merged']);
  assert.ok(rows.slice(1).every((r) => r.mergedInto === first.id && r.reason === 'merged' && r.conversationId === GROUP_1));
  assert.equal(new Set(rows.map((r) => r.id)).size, 3);
  assert.deepEqual((await events(h)).map((e) => e.outcome), ['question_opened', 'merged', 'merged']);
  await h.handoff.writeAnswer(first.id, { text: '全部に答えます' });
  await h.handoff.poll();
  assert.deepEqual(await first.settled, { questionId: first.id, outcome: 'delivered' });
  assert.equal(h.calls.delivered.length, 1);
  assert.equal(h.calls.delivered[0].question.followUps.length, 2);
});

test('開いている質問へ同時に来た追い打ち: 取りこぼさず全部 followUps に入る', async () => {
  const h = await makeHarness();
  const first = await open(h, textEvent({ id: 'ev-1', text: '発話 1' }));
  const results = await Promise.all([2, 3, 4, 5].map((n) => h.handoff.submit(textEvent({ id: `ev-${n}`, text: `発話 ${n}` }), extrasFor(GROUP_1))));
  assert.deepEqual(results.map((r) => r.outcome), ['merged', 'merged', 'merged', 'merged']);
  assert.ok(results.every((r) => r.questionId === first.id));
  assert.deepEqual(await h.store.list('state/questions'), [`${first.id}.json`]);
  const q = await question(h, first.id);
  assert.deepEqual(q.followUps.map((f) => f.text).sort(), ['発話 2', '発話 3', '発話 4', '発話 5']);
  assert.deepEqual((await deliveries(h)).map((r) => r.status).sort(), ['merged', 'merged', 'merged', 'merged', 'waiting']);
});

test('同じ会話の同時の発話(全部 1 回目): 質問 1 つ・束ね 4 つ', async () => {
  const h = await makeHarness();
  const pending = [1, 2, 3, 4, 5].map((n) => h.handoff.submit(textEvent({ id: `ev-${n}`, text: `発話 ${n}` }), extrasFor(GROUP_1)));
  const names = await until(async () => {
    const list = await h.store.list('state/questions');
    const rows = await deliveries(h);
    const evs = await events(h);
    return list.length === 1 && rows.filter((r) => r.status === 'merged').length === 4 && evs.length === 5 ? list : null;
  });
  assert.equal(names.length, 1);
  const id = names[0].replace(/\.json$/, '');
  assert.equal((await question(h, id)).followUps.length, 4);
  assert.deepEqual((await deliveries(h)).map((r) => r.status).sort(), ['merged', 'merged', 'merged', 'merged', 'waiting']);
  assert.deepEqual((await events(h)).map((e) => e.outcome).sort(), ['merged', 'merged', 'merged', 'merged', 'question_opened']);
  await h.handoff.writeAnswer(id, { text: 'はい' });
  await h.handoff.poll();
  const results = await Promise.all(pending);
  assert.deepEqual(results.map((r) => r.outcome).sort(), ['delivered', 'merged', 'merged', 'merged', 'merged']);
  assert.equal(h.calls.delivered.length, 1);
});

test('会話の錠: 取っている間は書かず、止まった書き手の古い錠は外して進む', async () => {
  const h = await makeHarness();
  const lock = await h.store.acquireLock(`conversation-${GROUP_1}`);
  const early = h.handoff.submit(textEvent(), extrasFor(GROUP_1));
  await sleep(150);
  assert.deepEqual(await h.store.list('state/questions'), []);
  await lock.release();
  const name = await until(async () => (await h.store.list('state/questions'))[0]);
  assert.match(name, /^q-/);
  void early;
  // 止まった書き手: 札の時刻が古い錠
  const dead = join(h.home, 'state', 'locks', `conversation-${GROUP_2}.lock`);
  await mkdir(dead, { recursive: true });
  await writeFile(join(dead, 'owner.json'), `${JSON.stringify({ pid: 999999, token: 'dead', at: '2030-01-01T00:00:00.000Z' })}\n`);
  const old = new Date(Date.now() - 120000);
  await utimes(join(dead, 'owner.json'), old, old);
  await utimes(dead, old, old);
  const started = Date.now();
  const second = await open(h, textEvent({ conversation: GROUP_2, id: 'ev-2' }), extrasFor(GROUP_2));
  assert.ok(Date.now() - started < 8000);
  assert.equal((await question(h, second.id)).conversation.id, GROUP_2);
});

test('別の会話は別の質問。質疑・文脈・人の欄・手番がほかの会話へ混ざらない', async () => {
  const h = await makeHarness();
  h.fake.excerpts.set(GROUP_1, 'ひとつ目の会話の文脈');
  h.fake.excerpts.set(GROUP_2, 'ふたつ目の会話の文脈');
  h.fake.blocks.set(GROUP_1, { requester: { userId: USER_A, displayName: 'みどりさん', isOwner: false, mentionable: true, recordStatus: 'seen', record: null }, mentioned: [], roster: [] });
  h.fake.blocks.set(GROUP_2, { requester: { userId: USER_B, displayName: '佐藤さん', isOwner: false, mentionable: true, recordStatus: 'none', record: null }, mentioned: [], roster: [] });
  const a1 = await open(h, textEvent({ text: '会話 1 の最初の質問 秘密のあいことば', id: 'a1' }), extrasFor(GROUP_1));
  const b1 = await open(h, textEvent({ conversation: GROUP_2, user: USER_B, text: '会話 2 の最初の質問', id: 'b1' }), extrasFor(GROUP_2));
  assert.notEqual(a1.id, b1.id);
  await h.handoff.writeAnswer(a1.id, { text: '会話 1 の答え 秘密のあいことば' });
  await h.handoff.writeAnswer(b1.id, { text: '会話 2 の答え' });
  await h.handoff.poll();
  await Promise.all([a1.settled, b1.settled]);
  const a2 = await open(h, textEvent({ text: '会話 1 の 2 つ目', id: 'a2' }), extrasFor(GROUP_1));
  const b2 = await open(h, textEvent({ conversation: GROUP_2, user: USER_B, text: '会話 2 の 2 つ目', id: 'b2' }), extrasFor(GROUP_2));
  const qa = await question(h, a2.id);
  const qb = await question(h, b2.id);
  assert.deepEqual(qa.threadHistory.map((t) => [t.id, t.text, t.answerText]), [[a1.id, '会話 1 の最初の質問 秘密のあいことば', '会話 1 の答え 秘密のあいことば']]);
  assert.deepEqual(qb.threadHistory.map((t) => [t.id, t.text, t.answerText]), [[b1.id, '会話 2 の最初の質問', '会話 2 の答え']]);
  assert.equal(qa.contextExcerpt, 'ひとつ目の会話の文脈');
  assert.equal(qb.contextExcerpt, 'ふたつ目の会話の文脈');
  assert.equal(qa.people.requester.userId, USER_A);
  assert.equal(qb.people.requester.userId, USER_B);
  assert.ok(!JSON.stringify(qb).includes('秘密のあいことば'));
  assert.ok(!JSON.stringify(qb).includes('ひとつ目'));
  assert.ok(!JSON.stringify(qa).includes('会話 2'));
  assert.ok(!JSON.stringify(qa).includes(USER_B));
  await until(() => h.calls.build.length === 4);
  assert.deepEqual(h.calls.build.map((c) => c.id).sort(), [GROUP_1, GROUP_1, GROUP_2, GROUP_2].sort());
  // 開いている質問は会話ごと: 会話 1 の追い打ちは会話 2 の質問に入らない
  const merged = await h.handoff.submit(textEvent({ id: 'a3', text: '追い打ち' }), extrasFor(GROUP_1));
  assert.deepEqual(merged, { questionId: a2.id, outcome: 'merged' });
  assert.deepEqual((await question(h, b2.id)).followUps, []);
});

test('会話の糸: 直近の往復だけ・1 件の字数の上限・ほかの会話の質疑を入れない・待ちの上限で閉じた質疑も入る', async () => {
  const h = await makeHarness({ config: { handoff: { pollMs: 20, historyExchanges: 3, historyTextCap: 8 } } });
  const ids = [];
  for (let n = 1; n <= 5; n += 1) {
    h.setNow(`2030-01-12T04:0${n}:00Z`);
    const q = await open(h, textEvent({ id: `h${n}`, text: `${n} 番目の質問です。長い長い本文が続きます` }), extrasFor(GROUP_1));
    ids.push(q.id);
    if (n === 4) {
      h.setNow('2030-01-12T05:00:00Z');
      await h.handoff.poll();
      await q.settled;
    } else {
      await h.handoff.writeAnswer(q.id, { text: `${n} 番目の答え。こちらも長い` });
      await h.handoff.poll();
      await q.settled;
    }
    if (n === 2) {
      const other = await open(h, textEvent({ conversation: GROUP_2, id: 'other', text: 'ほかの会話' }), extrasFor(GROUP_2));
      await h.handoff.writeAnswer(other.id, { text: 'ほかの答え' });
      await h.handoff.poll();
      await other.settled;
    }
  }
  h.setNow('2030-01-12T06:00:00Z');
  const sixth = await open(h, textEvent({ id: 'h6', text: '最後' }), extrasFor(GROUP_1));
  const hist = (await question(h, sixth.id)).threadHistory;
  assert.deepEqual(hist.map((t) => t.id), ids.slice(2));
  assert.equal(hist[0].text, '3 番目の質問で');
  assert.equal(hist[0].answerText, '3 番目の答え。');
  assert.equal(hist[0].closeReason, 'answered');
  assert.equal(hist[1].closeReason, 'answer_timeout');
  assert.equal(hist[1].answerText, null);
  assert.equal(hist[2].closeReason, 'answered');
  assert.ok(!JSON.stringify(hist).includes('ほかの'));
  // 追い打ちも字数の上限の内で入る
  await h.handoff.submit(textEvent({ id: 'h7', text: '追い打ちの本文はとても長い' }), extrasFor(GROUP_1));
  await h.handoff.writeAnswer(sixth.id, { text: 'ok' });
  await h.handoff.poll();
  await sixth.settled;
  h.setNow('2030-01-12T06:05:00Z');
  const seventh = await open(h, textEvent({ id: 'h8' }), extrasFor(GROUP_1));
  const last = (await question(h, seventh.id)).threadHistory.at(-1);
  assert.deepEqual(last.followUps.map((f) => f.text), ['追い打ちの本文は']);
  assert.ok(createSchema().validate('question', await question(h, seventh.id)).ok);
});

test('糸の字数の切り方: サロゲートの組を割らない・0 往復なら空', async () => {
  assert.equal(capUnits('ab🍎cd', 3), 'ab');
  assert.equal(capUnits('ab🍎cd', 4), 'ab🍎');
  assert.equal(capUnits('abc', 10), 'abc');
  assert.equal(capUnits(null, 10), '');
  const h = await makeHarness({ config: { handoff: { pollMs: 20, historyExchanges: 0 } } });
  const a = await open(h);
  await h.handoff.writeAnswer(a.id, { text: 'はい' });
  await h.handoff.poll();
  await a.settled;
  const b = await open(h, textEvent({ id: 'ev-2' }));
  assert.deepEqual((await question(h, b.id)).threadHistory, []);
});

test('答えの取り込み: 検査に通れば consumed へ寄せ、元の出来事つきで届け方へ渡し、質問を閉じる', async () => {
  const h = await makeHarness();
  const event = textEvent({ text: '質問' });
  const { id, settled } = await open(h, event);
  const written = await h.handoff.writeAnswer(id, { text: TRICKY, usedPeople: [USER_A] });
  assert.deepEqual(written, { file: `state/answers/${id}.json`, messages: 1, mentionCount: 0 });
  assert.equal((await h.handoff.getItem(id)).state, 'answered');
  assert.equal((await h.handoff.nextOpenItem({ kind: 'question' })), null);
  const stats = await h.handoff.poll();
  assert.deepEqual(stats, { imported: 1, rejected: 0, recovered: 0, timedOut: 0 });
  assert.ok(!existsSync(join(h.home, 'state', 'answers', `${id}.json`)));
  const consumed = await h.store.readJson(`state/answers/consumed/${id}.json`);
  assert.equal(consumed.text, TRICKY);
  assert.deepEqual(consumed.usedPeople, [USER_A]);
  assert.equal(h.calls.delivered.length, 1);
  const call = h.calls.delivered[0];
  assert.equal(call.event, event);
  assert.equal(call.question.id, id);
  assert.equal(call.answer.text, TRICKY);
  assert.deepEqual(await settled, { questionId: id, outcome: 'delivered' });
  const q = await question(h, id);
  assert.equal(q.closeReason, 'answered');
  assert.match(q.closedAt, /^2030-01-12T03:15:00/);
  const shown = await h.handoff.getItem(id);
  assert.equal(shown.state, 'answered');
  assert.equal(shown.answer.text, TRICKY);
  // 届け方の結果は、そのまま返る
  h.fake.deliver = async () => ({ status: 'ready', via: 'piggyback', reason: null });
  const second = await open(h, textEvent({ id: 'ev-2' }));
  await h.handoff.writeAnswer(second.id, { text: 'はい' });
  await h.handoff.poll();
  assert.deepEqual(await second.settled, { questionId: second.id, outcome: 'ready' });
  // 届け方が内部の誤りで投げた時は閉じない(答えは consumed に残り、次の見回りで届け直す)
  h.fake.deliver = async () => {
    throw new Error(`届け方の失敗 ${FAKE_TOKEN}`);
  };
  const third = await open(h, textEvent({ id: 'ev-3' }));
  let thirdDone = false;
  third.settled.then(() => {
    thirdDone = true;
  });
  await h.handoff.writeAnswer(third.id, { text: 'はい' });
  await h.handoff.poll();
  assert.equal((await question(h, third.id)).closeReason, null, '投げた時は閉じない');
  assert.equal((await question(h, third.id)).closedAt, null);
  assert.ok(existsSync(join(h.home, 'state', 'answers', 'consumed', `${third.id}.json`)), '答えは残す');
  assert.equal(thirdDone, false, '配達が確定するまで約束は解けない');
  assert.equal((await deliveries(h)).filter((r) => r.id === third.id && r.status === 'failed').length, 0);
});

test('最初に届いた答えが正: 2 つ目は受け付けない(命令の道も、ファイルを直に置く道も)', async () => {
  const h = await makeHarness();
  const { id, settled } = await open(h);
  await h.handoff.writeAnswer(id, { text: '最初の答え' });
  await assert.rejects(h.handoff.writeAnswer(id, { text: '2 つ目' }), (e) => e.reason === 'answer_exists');
  assert.equal((await h.store.readJson(`state/answers/${id}.json`)).text, '最初の答え');
  await h.handoff.poll();
  await settled;
  await assert.rejects(h.handoff.writeAnswer(id, { text: '3 つ目' }), (e) => e.reason === 'question_closed');
  // 取り込みの後に、ファイルを直に置かれた 2 つ目
  await h.store.writeJson(`state/answers/${id}.json`, answerDoc(id, { text: '直に置いた 2 つ目' }));
  const stats = await h.handoff.poll();
  assert.equal(stats.rejected, 1);
  assert.equal(h.calls.delivered.length, 1);
  assert.equal(h.calls.delivered[0].answer.text, '最初の答え');
  assert.equal((await h.store.readJson(`state/rejections/${id}.json`)).reason, 'question_closed');
  assert.equal((await h.store.readJson(`state/rejections/${id}.answer.json`)).text, '直に置いた 2 つ目');
  assert.equal((await h.store.readJson(`state/answers/consumed/${id}.json`)).text, '最初の答え');
  // 取り込みの途中(consumed が在って、まだ閉じていない)に来た 2 つ目は answer_exists
  const mid = await open(h, textEvent({ id: 'ev-2' }));
  await h.store.writeJson(`state/answers/consumed/${mid.id}.json`, answerDoc(mid.id, { text: '取り込み済み' }));
  await h.store.writeJson(`state/answers/${mid.id}.json`, answerDoc(mid.id, { text: '重ねた答え' }));
  await h.handoff.poll();
  assert.equal((await h.store.readJson(`state/rejections/${mid.id}.json`)).reason, 'answer_exists');
});

test('同時に答えを書く: 1 つだけ通り、残りは answer_exists', async () => {
  const h = await makeHarness();
  const { id } = await open(h);
  const results = await Promise.allSettled([1, 2, 3, 4].map((n) => h.handoff.writeAnswer(id, { text: `答え ${n}` })));
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.deepEqual(results.filter((r) => r.status === 'rejected').map((r) => r.reason.reason), ['answer_exists', 'answer_exists', 'answer_exists']);
  const winner = results.findIndex((r) => r.status === 'fulfilled') + 1;
  assert.equal((await h.store.readJson(`state/answers/${id}.json`)).text, `答え ${winner}`);
});

async function rejectedWith(h, id, doc, { rawText = null, polls = 1 } = {}) {
  if (rawText !== null) await writeFile(join(h.home, 'state', 'answers', `${id}.json`), rawText);
  else await h.store.writeJson(`state/answers/${id}.json`, doc);
  let stats;
  for (let n = 0; n < polls; n += 1) stats = await h.handoff.poll();
  assert.equal(stats.rejected, 1);
  const rejection = await h.store.readJson(`state/rejections/${id}.json`);
  assert.equal(rejection.schema, 'aafc-rejection/1');
  assert.equal(rejection.id, id);
  assert.equal(rejection.kind, 'answer');
  assert.match(rejection.at, /^2030-01-12T/);
  assert.ok(!existsSync(join(h.home, 'state', 'answers', `${id}.json`)));
  assert.ok(existsSync(join(h.home, 'state', 'rejections', `${id}.answer.json`)));
  assert.equal(h.calls.delivered.length, 0);
  assert.equal((await question(h, id)).closedAt, null);
  assert.equal((await h.handoff.getItem(id)).state, 'open');
  return rejection;
}

test('形の違う答え: answer_invalid で rejections に書き、質問は開いたまま。直して書けば通る', async () => {
  const h = await makeHarness();
  const { id, settled } = await open(h);
  await mkdir(join(h.home, 'state', 'answers'), { recursive: true });
  const cases = [
    [answerDoc(id, { text: '' }), 'text'],
    [answerDoc(id, { text: '  \n\t　 ' }), 'text_empty'],
    [answerDoc(id, { text: 12 }), 'text'],
    [answerDoc(id, { id: 'q-20300112-031500-ffffff' }), 'id_mismatch'],
    [answerDoc(id, { schema: 'aafc-answer/2' }), 'schema'],
    [{ schema: 'aafc-answer/1', id, text: 'はい' }, 'answeredAt'],
    [answerDoc(id, { mentions: ['a'] }), 'mentions'],
    [answerDoc(id, { mentions: { 'bad name': { userId: USER_A } } }), 'mentions'],
    [answerDoc(id, { mentions: { a: { userId: 'U-short' } } }), 'mentions'],
    [answerDoc(id, { usedPeople: ['x'] }), 'usedPeople'],
    [['配列'], 'not_object'],
  ];
  for (const [doc, mark] of cases) {
    const rejection = await rejectedWith(h, id, doc);
    assert.equal(rejection.reason, 'answer_invalid', mark);
    assert.ok(String(rejection.detail).includes(mark), `${mark}: ${rejection.detail}`);
  }
  // JSON でない中身: 書きかけの可能性があるので 1 回は見送り、次の見回りでも読めなければ断る
  await mkdir(join(h.home, 'state', 'answers'), { recursive: true });
  await writeFile(join(h.home, 'state', 'answers', `${id}.json`), '{"schema": "aafc-answer/1", "id": ');
  assert.deepEqual(await h.handoff.poll(), { imported: 0, rejected: 0, recovered: 0, timedOut: 0 });
  assert.ok(existsSync(join(h.home, 'state', 'answers', `${id}.json`)));
  assert.equal((await h.handoff.poll()).rejected, 1);
  assert.equal((await h.store.readJson(`state/rejections/${id}.json`)).detail, 'json');
  // 同じ番号の落ちは最新の 1 件で上書き
  assert.equal((await h.store.readJson(`state/rejections/${id}.json`)).reason, 'answer_invalid');
  // 直して書き直す
  await h.handoff.writeAnswer(id, { text: '直しました' });
  await h.handoff.poll();
  assert.deepEqual(await settled, { questionId: id, outcome: 'delivered' });
  const shown = await h.handoff.getItem(id);
  assert.equal(shown.state, 'answered');
  assert.equal(shown.rejection.reason, 'answer_invalid');
});

test('長すぎる答え: 25,000 字・5 通ぶんまで。越えたら answer_too_long', async () => {
  const h = await makeHarness();
  const { id, settled } = await open(h);
  const five = Array.from({ length: 5 }, (_, n) => `${n}`.repeat(4000)).join('\n\n');
  const six = Array.from({ length: 6 }, (_, n) => `${n}`.repeat(4000)).join('\n\n');
  await assert.rejects(h.handoff.writeAnswer(id, { text: 'あ'.repeat(25001) }), (e) => e.reason === 'answer_too_long' && /chars=25001/.test(e.detail));
  await assert.rejects(h.handoff.writeAnswer(id, { text: six }), (e) => e.reason === 'answer_too_long' && /messages=6 max=5/.test(e.detail));
  assert.ok(!existsSync(join(h.home, 'state', 'answers', `${id}.json`)));
  const viaFile = await rejectedWith(h, id, answerDoc(id, { text: 'い'.repeat(26000) }));
  assert.equal(viaFile.reason, 'answer_too_long');
  const viaFileSix = await rejectedWith(h, id, answerDoc(id, { text: six }));
  assert.equal(viaFileSix.reason, 'answer_too_long');
  assert.match(viaFileSix.detail, /messages=6/);
  const ok = await h.handoff.writeAnswer(id, { text: five });
  assert.equal(ok.messages, 5);
  await h.handoff.poll();
  await settled;
  assert.equal(h.calls.delivered[0].answer.text, five);
  const edge = await open(h, textEvent({ id: 'ev-2' }));
  assert.equal((await h.handoff.writeAnswer(edge.id, { text: 'う'.repeat(25000) })).messages, 5);
});

test('メンションの検査落ち: people が返す理由の語ごとに rejections が書かれ、質問は開いたまま', async () => {
  const h = await makeHarness();
  const { id, settled } = await open(h);
  const words = ['mention_slot_mismatch', 'mention_target_unknown', 'mention_target_left', 'mention_limit', 'mention_not_in_direct', 'mention_all_disabled', 'mention_out_of_scope', 'answer_invalid'];
  for (const word of words) {
    h.fake.mentionError = () => (word === 'answer_invalid' ? Object.assign(new Error(word), { reason: word }) : refusal(word, `検査 ${word}`));
    const doc = answerDoc(id, { text: '{hoka} さんへ', mentions: { hoka: { userId: USER_B } } });
    const rejection = await rejectedWith(h, id, doc);
    assert.equal(rejection.reason, word);
    assert.equal(rejection.detail, word === 'answer_invalid' ? null : `検査 ${word}`);
    await assert.rejects(h.handoff.writeAnswer(id, { text: doc.text, mentions: doc.mentions }), (e) => e.reason === word);
  }
  assert.equal(h.calls.validate.at(-1).scope, 'reply');
  assert.deepEqual(h.calls.validate.at(-1).conversation, { type: 'group', id: GROUP_1, name: '週末の予定' });
  assert.equal(h.calls.validate.at(-1).requesterUserId, USER_A);
  assert.equal(h.calls.validate.at(-1).text, '{hoka} さんへ');
  // 通れば、メンション付きで届く
  h.fake.mentionError = null;
  const written = await h.handoff.writeAnswer(id, { text: '{hoka} さんへ {{そのまま}}', mentions: { hoka: { userId: USER_B } }, usedPeople: [USER_B] });
  assert.equal(written.mentionCount, 1);
  await h.handoff.poll();
  await settled;
  assert.deepEqual(h.calls.delivered[0].answer.mentions, { hoka: { userId: USER_B } });
  assert.deepEqual(h.calls.delivered[0].answer.usedPeople, [USER_B]);
  // メンションが無ければ people の検査は呼ばない
  const before = h.calls.validate.length;
  const plain = await open(h, textEvent({ id: 'ev-2' }));
  await h.handoff.writeAnswer(plain.id, { text: '{そのまま}' });
  assert.equal(h.calls.validate.length, before);
});

test('置き場の失敗などは断りにしない: 答えのファイルを残して次の見回りでやり直す', async () => {
  const h = await makeHarness();
  const { id, settled } = await open(h);
  h.fake.mentionError = () => refusal('store_busy', 'fake');
  await h.store.writeJson(`state/answers/${id}.json`, answerDoc(id, { text: '{a}', mentions: { a: { userId: USER_B } } }));
  const first = await h.handoff.poll();
  assert.equal(first.rejected, 0);
  assert.ok(existsSync(join(h.home, 'state', 'answers', `${id}.json`)));
  assert.ok(!existsSync(join(h.home, 'state', 'rejections', `${id}.json`)));
  assert.match(h.errLines.join(''), /答えを取り込めませんでした/);
  h.fake.mentionError = null;
  await h.handoff.poll();
  assert.deepEqual(await settled, { questionId: id, outcome: 'delivered' });
});

test('質問が無い・閉じている番号の答え', async () => {
  const h = await makeHarness();
  const ghost = 'q-20300112-031500-abcdef';
  await assert.rejects(h.handoff.writeAnswer(ghost, { text: 'はい' }), (e) => e.reason === 'item_not_found');
  await assert.rejects(h.handoff.writeAnswer('t-20300112-031500-abcdef', { text: 'はい' }), (e) => e.reason === 'item_not_found');
  await assert.rejects(h.handoff.writeAnswer('../x', { text: 'はい' }), (e) => e.reason === 'item_not_found');
  await h.store.writeJson(`state/answers/${ghost}.json`, answerDoc(ghost));
  assert.equal((await h.handoff.poll()).rejected, 1);
  assert.equal((await h.store.readJson(`state/rejections/${ghost}.json`)).reason, 'item_not_found');
  await h.store.writeJson('state/answers/not-a-question.json', { x: 1 });
  assert.equal((await h.handoff.poll()).rejected, 0);
  assert.equal(h.calls.delivered.length, 0);
  const evs = await events(h);
  assert.equal(evs.at(-1).outcome, 'item_not_found');
  assert.equal(evs.at(-1).type, 'answer');
  assert.equal(evs.at(-1).webhookEventId, null);
});

test('待ちの上限: 過ぎた質問は answer_timeout で閉じ、配達の記録に failed。閉じた後の発話は新しい質問', async () => {
  const h = await makeHarness();
  const { id, settled } = await open(h, textEvent({ text: '1 つ目' }));
  h.setNow('2030-01-12T03:44:59Z');
  assert.equal((await h.handoff.poll()).timedOut, 0);
  assert.equal((await question(h, id)).closedAt, null);
  h.setNow('2030-01-12T03:45:01Z');
  assert.equal((await h.handoff.poll()).timedOut, 1);
  assert.deepEqual(await settled, { questionId: id, outcome: 'answer_timeout' });
  const q = await question(h, id);
  assert.equal(q.closeReason, 'answer_timeout');
  assert.equal(q.closedAt, '2030-01-12T03:45:01.000Z');
  const failed = (await deliveries(h)).filter((r) => r.status === 'failed');
  assert.deepEqual(failed.map((r) => [r.id, r.reason, r.via, r.conversationId]), [[id, 'answer_timeout', null, GROUP_1]]);
  assert.equal((await events(h)).at(-1).outcome, 'answer_timeout');
  assert.equal(h.calls.delivered.length, 0);
  assert.equal((await h.handoff.getItem(id)).state, 'closed');
  assert.equal(await h.handoff.nextOpenItem({ kind: 'any' }), null);
  // 閉じた後の発話は、束ねずに新しい質問になる
  const next = await open(h, textEvent({ id: 'ev-2', text: '2 つ目' }));
  assert.notEqual(next.id, id);
  assert.deepEqual((await question(h, id)).followUps, []);
  assert.equal((await question(h, next.id)).threadHistory[0].closeReason, 'answer_timeout');
  // 閉じた質問への遅い答えは受け付けない
  await h.store.writeJson(`state/answers/${id}.json`, answerDoc(id));
  await h.handoff.poll();
  assert.equal((await h.store.readJson(`state/rejections/${id}.json`)).reason, 'question_closed');
  assert.equal(h.calls.delivered.length, 0);
  await assert.rejects(h.handoff.writeAnswer(id, { text: '遅い答え' }), (e) => e.reason === 'question_closed');
});

test('待ちの上限: 見回りが来る前の発話でも、上限を過ぎた質問を閉じて新しい質問にする', async () => {
  const h = await makeHarness();
  const first = await open(h, textEvent({ text: '古い質問' }));
  h.setNow('2030-01-12T04:00:00Z');
  const second = await open(h, textEvent({ id: 'ev-2', text: '新しい質問' }));
  assert.notEqual(second.id, first.id);
  assert.equal((await question(h, first.id)).closeReason, 'answer_timeout');
  assert.deepEqual(await first.settled, { questionId: first.id, outcome: 'answer_timeout' });
  assert.deepEqual((await question(h, second.id)).followUps, []);
  assert.equal((await deliveries(h)).filter((r) => r.reason === 'answer_timeout').length, 1);
});

test('待ちの上限: 答えが先に在れば、上限を過ぎていても届ける。上限は設定で変えられる', async () => {
  const h = await makeHarness({ config: { handoff: { pollMs: 20, waitLimitMs: 60000 } } });
  const { id, settled } = await open(h);
  await h.handoff.writeAnswer(id, { text: '間に合った答え' });
  h.setNow('2030-01-12T03:20:00Z');
  const stats = await h.handoff.poll();
  assert.deepEqual([stats.imported, stats.timedOut], [1, 0]);
  assert.deepEqual(await settled, { questionId: id, outcome: 'delivered' });
  h.setNow('2030-01-12T03:20:30Z');
  const second = await open(h, textEvent({ id: 'ev-2' }));
  h.setNow('2030-01-12T03:21:29Z');
  assert.equal((await h.handoff.poll()).timedOut, 0);
  h.setNow('2030-01-12T03:21:31Z');
  assert.equal((await h.handoff.poll()).timedOut, 1);
  assert.equal((await question(h, second.id)).closeReason, 'answer_timeout');
});

test('再起動: 開いている質問を拾って待ちを続ける。返信の出来事は無いので event は null', async () => {
  const h = await makeHarness();
  const { id } = await open(h);
  const again = await makeHarnessOn(h);
  await again.handoff.start();
  assert.equal((await again.handoff.nextOpenItem({ kind: 'question' })).id, id);
  await again.handoff.writeAnswer(id, { text: '再起動の後の答え' });
  await until(() => again.calls.delivered.length === 1);
  assert.equal(again.calls.delivered[0].event, null);
  assert.equal(again.calls.delivered[0].question.id, id);
  await until(async () => (await question(again, id)).closeReason === 'answered');
  await again.handoff.stop();
  // 上限を過ぎた質問は、始めの見回りで閉じる
  const old = await open(h, textEvent({ id: 'ev-2' }));
  h.setNow('2030-01-12T05:00:00Z');
  const third = await makeHarnessOn(h);
  await third.handoff.start();
  assert.equal((await question(h, old.id)).closeReason, 'answer_timeout');
  await third.handoff.stop();
});

// 同じ置き場・同じ時計で、新しい部品を作り直す(常駐の再起動の代わり)。
async function makeHarnessOn(h) {
  const calls = { fetch: [], block: [], validate: [], build: [], delivered: [], spawned: [] };
  const parts = {
    context: { isStale: async () => false, fetchFor: async () => ({}), excerptFor: async () => null },
    people: { blockFor: async () => ({ requester: null, mentioned: [], roster: [] }), validateMentions: async () => ({ count: 0 }), ensureBuildTask: async () => ({ taskId: null, created: false }) },
    delivery: {
      splitText,
      deliverAnswer: async (args) => {
        calls.delivered.push(args);
        return { status: 'delivered', via: 'push', reason: null };
      },
    },
  };
  const ctx = { ...h.ctx, parts, ports: { spawnImpl: () => fakeChild() } };
  return { ...h, ctx, calls, handoff: createHandoff(ctx) };
}

test('取り込みの途中で止まった質問: 届け方の記録が無ければ届け、在れば二重に送らず閉じる', async () => {
  const h = await makeHarness();
  const waiting = await open(h);
  const sent = await open(h, textEvent({ id: 'ev-2', conversation: GROUP_2 }), extrasFor(GROUP_2));
  for (const q of [waiting, sent]) await h.store.writeJson(`state/answers/consumed/${q.id}.json`, answerDoc(q.id, { text: '寄せた後に止まった' }));
  await h.store.appendJsonl('state/deliveries.jsonl', { id: sent.id, kind: 'answer', conversationId: GROUP_2, status: 'delivered', via: 'reply', at: T0, reason: null, mergedInto: null, recipients: null, usedPeople: [], mentionCount: 0 });
  const again = await makeHarnessOn(h);
  const stats = await again.handoff.poll();
  assert.equal(stats.recovered, 2);
  assert.deepEqual(again.calls.delivered.map((d) => d.question.id), [waiting.id]);
  assert.equal(again.calls.delivered[0].event, null);
  assert.equal((await question(h, waiting.id)).closeReason, 'answered');
  assert.equal((await question(h, sent.id)).closeReason, 'answered');
  assert.equal((await again.handoff.poll()).recovered, 0);
});

test('見回りの常駐: start で回り、答えが置かれたら自動で届く。stop で止まり、待っている約束は waiting で終わる', async () => {
  const h = await makeHarness();
  // 見回りの時計は待ちを引き止めないので、約束を待つ間は試験の側で生かしておく。
  const keep = setInterval(() => {}, 50);
  try {
    await h.handoff.start();
    await h.handoff.start();
    const { id, settled } = await open(h);
    await h.handoff.writeAnswer(id, { text: '自動で' });
    assert.deepEqual(await settled, { questionId: id, outcome: 'delivered' });
    const pendingOne = await open(h, textEvent({ id: 'ev-2', conversation: GROUP_2 }), extrasFor(GROUP_2));
    await sleep(40);
    await h.handoff.stop();
    assert.deepEqual(await pendingOne.settled, { questionId: pendingOne.id, outcome: 'waiting' });
    // 止めた後に書かれた質問も、待たせずに waiting で解く
    const late = await open(h, textEvent({ id: 'ev-3', conversation: GROUP_1 }), extrasFor(GROUP_1));
    assert.deepEqual(await late.settled, { questionId: late.id, outcome: 'waiting' });
    await h.handoff.writeAnswer(pendingOne.id, { text: '止まった後' });
    await sleep(120);
    assert.equal(h.calls.delivered.length, 1);
    assert.ok(existsSync(join(h.home, 'state', 'answers', `${pendingOne.id}.json`)));
  } finally {
    clearInterval(keep);
    await h.handoff.stop();
  }
});

test('起こす命令: 質問を書いた後に argv の配列で起こし、環境は 3 つの印と OS の変数だけ・鍵は渡さない・終了を待たない', async () => {
  const parentEnv = {
    PATH: 'bin-dir',
    HOME: 'home-dir',
    SystemRoot: 'system-root',
    LINE_CHANNEL_SECRET: FAKE_LINE,
    BRIDGE_SHARED_SECRET: FAKE_BRIDGE,
    LINE_CHANNEL_ACCESS_TOKEN: FAKE_TOKEN,
    AAFC_TEST_MODE: '1',
    AAFC_NOW: T0,
    AAFC_HOME: 'elsewhere',
    MY_API_KEY: FAKE_TOKEN,
    OTHER_API_KEY: FAKE_TOKEN,
    VENDOR_API_KEY: FAKE_TOKEN,
    NODE_OPTIONS: '--require x',
    Authorization: `Bearer ${FAKE_TOKEN}`,
  };
  const h = await makeHarness({ config: { answerer: { onItem: ['agent-cmd', '--once', '値 に 空白', '{x}'] } }, parentEnv });
  const { id } = await open(h);
  await until(() => h.calls.spawned.length === 1);
  const spawned = h.calls.spawned[0];
  assert.equal(spawned.command, 'agent-cmd');
  assert.deepEqual(spawned.args, ['--once', '値 に 空白', '{x}']);
  assert.equal(spawned.options.cwd, h.home);
  assert.equal(spawned.options.shell, false);
  assert.equal(spawned.options.stdio, 'ignore');
  assert.deepEqual(Object.keys(spawned.options.env).sort(), ['AAFC_HOME', 'AAFC_ITEM_FILE', 'AAFC_ITEM_KIND', 'HOME', 'PATH', 'SystemRoot']);
  assert.equal(spawned.options.env.AAFC_ITEM_FILE, `state/questions/${id}.json`);
  assert.equal(spawned.options.env.AAFC_ITEM_KIND, 'question');
  assert.equal(spawned.options.env.AAFC_HOME, h.home);
  assert.ok(!JSON.stringify(spawned).includes('fake-'));
  assert.ok(!Object.values(spawned.options.env).some((v) => v.includes(FAKE_TOKEN)));
  assert.ok(spawned.options.env.AAFC_ITEM_FILE.includes('/') && !spawned.options.env.AAFC_ITEM_FILE.includes(h.home));
  // 束ねた発話では起こさない
  await h.handoff.submit(textEvent({ id: 'ev-2' }), extrasFor(GROUP_1));
  assert.equal(h.calls.spawned.length, 1);
  // 手番は kind=task で起こす・開いている手番が在れば起こさない
  const task = await h.handoff.createTask({ type: 'group', id: GROUP_2, name: null }, { context: { text: '履歴' }, roster: [], people: [] });
  assert.equal(task.created, true);
  assert.equal(h.calls.spawned.length, 2);
  assert.equal(h.calls.spawned[1].options.env.AAFC_ITEM_KIND, 'task');
  assert.equal(h.calls.spawned[1].options.env.AAFC_ITEM_FILE, `state/tasks/${task.id}.json`);
  await h.handoff.createTask({ type: 'group', id: GROUP_2, name: null }, { context: { text: '履歴' } });
  assert.equal(h.calls.spawned.length, 2);
  assert.deepEqual(spawnEnv({ path: 'x', Home: 'y', SECRET: 'z' }, { A: '1' }), { path: 'x', Home: 'y', A: '1' });
});

test('起こす命令: 設定が無ければ起こさない・起こせなくても質問は進む・error は落ちずに記録', async () => {
  const none = await makeHarness();
  await open(none);
  await sleep(60);
  assert.equal(none.calls.spawned.length, 0);
  const throwing = await makeHarness({
    config: { answerer: { onItem: ['missing-cmd'] } },
    spawnImpl: () => {
      throw Object.assign(new Error(`起こせない ${FAKE_TOKEN}`), { code: 'ENOENT' });
    },
    secrets: [FAKE_TOKEN],
  });
  const a = await open(throwing);
  assert.ok(a.id);
  await until(() => throwing.errLines.join('').includes('答え手の命令を起こせませんでした'));
  assert.match(throwing.errLines.join(''), /答え手の命令を起こせませんでした code=ENOENT/);
  assert.ok(!throwing.errLines.join('').includes(FAKE_TOKEN));
  let child;
  const emitting = await makeHarness({
    config: { answerer: { onItem: ['missing-cmd'] } },
    spawnImpl: () => {
      child = fakeChild();
      return child;
    },
  });
  await open(emitting);
  await until(() => child);
  child.emit('error', Object.assign(new Error('x'), { code: 'EACCES' }));
  assert.match(emitting.errLines.join(''), /code=EACCES/);
  const bad = await makeHarness({ config: { answerer: { onItem: ['', 3] } } });
  await open(bad);
  await sleep(60);
  assert.equal(bad.calls.spawned.length, 0);
});

test('起こす命令を本物の process で: 親の環境の鍵が子に渡らない', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aafc-child-'));
  homes.push(dir);
  const script = join(dir, 'child.mjs');
  const out = join(dir, 'out.json');
  await writeFile(script, "import { writeFileSync } from 'node:fs';\nwriteFileSync(process.argv[2], JSON.stringify({ env: process.env, cwd: process.cwd() }));\n");
  const names = ['LINE_CHANNEL_SECRET', 'BRIDGE_SHARED_SECRET', 'AAFC_FAKE_TOKEN', 'AAFC_TEST_MODE'];
  const saved = Object.fromEntries(names.map((n) => [n, process.env[n]]));
  process.env.LINE_CHANNEL_SECRET = FAKE_LINE;
  process.env.BRIDGE_SHARED_SECRET = FAKE_BRIDGE;
  process.env.AAFC_FAKE_TOKEN = FAKE_TOKEN;
  try {
    const h = await makeHarness({
      config: { answerer: { onItem: [process.execPath, script, out] } },
      spawnImpl: spawn,
      parentEnv: undefined,
    });
    h.ctx.env = undefined;
    const handoff = createHandoff({ ...h.ctx, env: undefined });
    const before = new Set(await h.store.list('state/questions'));
    handoff.submit(textEvent(), extrasFor(GROUP_1));
    await until(async () => (await h.store.list('state/questions')).find((n) => !before.has(n)));
    const seen = JSON.parse(await until(async () => (existsSync(out) ? readFile(out, 'utf8').then((t) => (t.endsWith('}') ? t : null)) : null)));
    const dump = JSON.stringify(seen.env);
    for (const value of [FAKE_LINE, FAKE_BRIDGE, FAKE_TOKEN]) assert.ok(!dump.includes(value));
    assert.ok(!('AAFC_TEST_MODE' in seen.env));
    assert.equal(seen.env.AAFC_ITEM_KIND, 'question');
    assert.match(seen.env.AAFC_ITEM_FILE, /^state\/questions\/q-\d{8}-\d{6}-[0-9a-f]{6}\.json$/);
    assert.equal(seen.env.AAFC_HOME, h.home);
  } finally {
    for (const n of names) {
      if (saved[n] === undefined) delete process.env[n];
      else process.env[n] = saved[n];
    }
  }
});

test('手番: 会話ごとに開いている手番は 1 件まで。閉じられる・閉じた物を閉じても変わらない', async () => {
  const h = await makeHarness();
  const conv = { type: 'group', id: GROUP_1, name: '週末の予定' };
  const payload = {
    context: { text: '履歴の本文', messages: [{ at: T0, speaker: 'みどりさん', text: 'こんにちは' }] },
    roster: [{ userId: USER_A, displayName: 'みどりさん' }],
    people: [{ userId: USER_A, status: 'seen', rev: 1 }],
  };
  const first = await h.handoff.createTask(conv, payload);
  assert.equal(first.created, true);
  assert.match(first.id, /^t-\d{8}-\d{6}-[0-9a-f]{6}$/);
  h.setNow('2030-01-12T03:15:30Z');
  const doc = await h.store.readJson(`state/tasks/${first.id}.json`);
  assert.ok(createSchema().validate('task', doc).ok);
  assert.deepEqual([doc.kind, doc.task, doc.conversation, doc.closedAt], ['task', 'people-build', conv, null]);
  assert.deepEqual(doc.context, payload.context);
  assert.deepEqual(doc.roster, payload.roster);
  assert.deepEqual(doc.people, payload.people);
  assert.deepEqual(await h.handoff.createTask(conv, payload), { id: first.id, created: false });
  const other = await h.handoff.createTask({ type: 'group', id: GROUP_2, name: null }, payload);
  assert.equal(other.created, true);
  assert.notEqual(other.id, first.id);
  assert.deepEqual(await h.handoff.nextOpenItem({ kind: 'task' }).then((r) => r.id), first.id);
  const closed = await h.handoff.closeTask(first.id);
  assert.deepEqual([closed.changed, closed.closedAt], [true, '2030-01-12T03:15:30.000Z']);
  h.setNow('2030-01-12T03:20:00Z');
  assert.deepEqual(await h.handoff.closeTask(first.id), { changed: false, closedAt: '2030-01-12T03:15:30.000Z' });
  assert.equal((await h.handoff.getItem(first.id)).state, 'closed');
  // 閉じれば、同じ会話に新しい手番を立てられる
  const again = await h.handoff.createTask(conv, payload);
  assert.equal(again.created, true);
  assert.notEqual(again.id, first.id);
  await assert.rejects(h.handoff.closeTask('t-20300112-031500-abcdef'), (e) => e.reason === 'item_not_found');
  await assert.rejects(h.handoff.closeTask('q-20300112-031500-abcdef'), (e) => e.reason === 'item_not_found');
  await assert.rejects(h.handoff.closeTask('../etc'), (e) => e.reason === 'item_not_found');
  await assert.rejects(h.handoff.createTask({ type: 'group', id: 'bad' }, payload), (e) => e.reason === 'store_error');
  await assert.rejects(h.handoff.createTask({ type: 'group', id: `C${hex('3')}`, name: null }, { context: { text: 'x' }, roster: [{ userId: 'bad', displayName: 'x' }] }), (e) => e.reason === 'store_error');
  // 手番は LINE へ何も出さない: 配達の記録も出来事の記録も増えない
  assert.deepEqual(await deliveries(h), []);
  assert.deepEqual(await events(h), []);
});

test('同時の手番: 同じ会話で 5 つ同時に立てても 1 件', async () => {
  const h = await makeHarness();
  const conv = { type: 'group', id: GROUP_1, name: null };
  const results = await Promise.all([1, 2, 3, 4, 5].map(() => h.handoff.createTask(conv, { context: { text: 'x' } })));
  assert.equal(results.filter((r) => r.created).length, 1);
  assert.equal(new Set(results.map((r) => r.id)).size, 1);
  assert.equal((await h.store.list('state/tasks')).length, 1);
});

test('次の 1 件と見る口: 質問と手番は古い順・答え済みと閉じた物は出ない・状態が分かる', async () => {
  const h = await makeHarness();
  assert.equal(await h.handoff.nextOpenItem(), null);
  h.setNow('2030-01-12T03:15:00Z');
  const t1 = await h.handoff.createTask({ type: 'group', id: GROUP_2, name: null }, { context: { text: '手番' } });
  h.setNow('2030-01-12T03:16:00Z');
  const q1 = await open(h, textEvent({ id: 'a' }));
  h.setNow('2030-01-12T03:17:00Z');
  const q2 = await open(h, textEvent({ id: 'b', conversation: GROUP_2 }), extrasFor(GROUP_2));
  const order = [];
  for (let n = 0; n < 3; n += 1) {
    const next = await h.handoff.nextOpenItem({ kind: 'any' });
    order.push([next.kind, next.id]);
    assert.equal(next.file, next.kind === 'task' ? `state/tasks/${next.id}.json` : `state/questions/${next.id}.json`);
    assert.deepEqual(Object.keys(next).sort(), ['file', 'id', 'item', 'kind']);
    if (next.kind === 'task') await h.handoff.closeTask(next.id);
    else await h.handoff.writeAnswer(next.id, { text: 'はい' });
  }
  assert.deepEqual(order, [['task', t1.id], ['question', q1.id], ['question', q2.id]]);
  assert.equal(await h.handoff.nextOpenItem({ kind: 'any' }), null);
  assert.equal((await h.handoff.getItem(q1.id)).state, 'answered');
  assert.equal(await h.handoff.getItem('nope'), null);
  assert.equal(await h.handoff.getItem('q-20300112-031500-abcdef'), null);
  await assert.rejects(h.handoff.nextOpenItem({ kind: 'both' }), (e) => e.reason === 'usage_invalid');
  await h.handoff.poll();
  await Promise.all([q1.settled, q2.settled]);
});

test('出力と記録に本文と鍵が出ない: 出来事の記録・配達の記録・標準エラーの診断', async () => {
  const h = await makeHarness({ secrets: [FAKE_TOKEN, FAKE_BRIDGE] });
  const marker = `本文のしるし-${'k'.repeat(8)}`;
  const { id, settled } = await open(h, textEvent({ text: `${marker} ${FAKE_TOKEN}` }));
  h.fake.deliver = async () => {
    throw new Error(`届け方の失敗 ${FAKE_TOKEN} ${FAKE_BRIDGE}`);
  };
  await h.handoff.submit(textEvent({ id: 'ev-2', text: `${marker} 追い打ち` }), extrasFor(GROUP_1));
  h.fake.mentionError = () => refusal('mention_limit', `detail ${FAKE_TOKEN}`);
  await h.store.writeJson(`state/answers/${id}.json`, answerDoc(id, { text: `${marker} {a}`, mentions: { a: { userId: USER_B } } }));
  await h.handoff.poll();
  h.fake.mentionError = null;
  await h.handoff.writeAnswer(id, { text: `${marker} 答え` });
  // 届け方が投げた後は閉じず、届け方が戻った後の届け直しで閉じる
  await h.handoff.poll();
  h.fake.deliver = null;
  h.setNow('2030-01-12T04:00:00Z');
  await h.handoff.poll();
  await settled;
  h.setNow('2030-01-12T05:00:00Z');
  const later = await open(h, textEvent({ id: 'ev-3', text: marker }));
  h.setNow('2030-01-12T06:00:00Z');
  await h.handoff.poll();
  await later.settled;
  const recordText = [
    await readFile(join(h.home, 'state', 'deliveries.jsonl'), 'utf8'),
    await readFile(join(h.home, 'state', 'log', 'events-2030-01.jsonl'), 'utf8'),
    await readFile(join(h.home, 'state', 'rejections', `${id}.json`), 'utf8'),
    h.errLines.join(''),
  ].join('\n');
  assert.ok(!recordText.includes(marker));
  assert.ok(!recordText.includes(FAKE_TOKEN));
  assert.ok(!recordText.includes(FAKE_BRIDGE));
  assert.ok(!recordText.includes(h.home));
  assert.ok((await readFile(join(h.home, 'state', 'questions', `${id}.json`), 'utf8')).includes(marker));
});

test('流れ込む値: 記号・改行・波かっこ・絵文字・20,000 字までの長い本文がそのまま質問と答えを通る', async () => {
  const h = await makeHarness();
  const long = `${TRICKY}${'あ'.repeat(19000)}`;
  const { id, settled } = await open(h, textEvent({ text: long }));
  assert.equal((await question(h, id)).text, long);
  const huge = await open(h, textEvent({ conversation: GROUP_2, id: 'ev-big', text: 'x'.repeat(30000) }), extrasFor(GROUP_2));
  assert.equal((await question(h, huge.id)).text.length, 20000);
  const answerText = `${TRICKY}\n\n${'い'.repeat(4000)}\n\n{{そのまま}} {hoka}`;
  await h.handoff.writeAnswer(id, { text: answerText, mentions: { hoka: { userId: USER_B } } });
  await h.handoff.poll();
  await settled;
  assert.equal(h.calls.delivered[0].answer.text, answerText);
  const next = await open(h, textEvent({ id: 'ev-2', text: TRICKY }));
  assert.equal((await question(h, next.id)).threadHistory[0].answerText, capUnits(answerText, 2000));
  assert.equal((await question(h, next.id)).threadHistory[0].text.length, 2000);
});

test('書けない時: 理由の語つきで resolve し、出来事の記録に error を残す(投げない)', async () => {
  const h = await makeHarness();
  const result = await h.handoff.submit(textEvent(), { conversation: { type: 'group', id: 'not-an-id', name: null } });
  assert.deepEqual(result, { questionId: null, outcome: 'internal_error' });
  const evs = await events(h);
  assert.equal(evs.length, 1);
  assert.equal(evs[0].error, 'internal_error');
  assert.equal(evs[0].outcome, null);
  assert.deepEqual(await h.store.list('state/questions'), []);
  assert.match(h.errLines.join(''), /質問を書けませんでした reason=internal_error/);
});

// ---- 配達が確定するまで閉じない(届け方の内部の誤り) ----

test('届け方が投げたら閉じず、次の見回りで届け直す。届いたら閉じて約束が解ける', async () => {
  const h = await makeHarness();
  let throws = 1;
  h.fake.deliver = async () => {
    if (throws > 0) {
      throws -= 1;
      throw new Error(`届け方の失敗 ${FAKE_TOKEN}`);
    }
    return { status: 'delivered', via: 'push', reason: null };
  };
  const q = await open(h, textEvent({ id: 'ev-retry-1' }));
  let done = false;
  q.settled.then(() => {
    done = true;
  });
  await h.handoff.writeAnswer(q.id, { text: 'はい' });
  await h.handoff.poll();
  assert.equal((await question(h, q.id)).closedAt, null, '1 回目の誤りでは閉じない');
  assert.equal(done, false);
  assert.equal(h.calls.delivered.length, 1);
  h.setNow('2030-01-12T03:15:30Z');
  const stats = await h.handoff.poll();
  assert.equal(stats.recovered, 1, '次の見回りが consumed の答えを届け直す');
  assert.equal(h.calls.delivered.length, 2);
  assert.deepEqual(await q.settled, { questionId: q.id, outcome: 'delivered' });
  assert.equal((await question(h, q.id)).closeReason, 'answered');
  assert.equal((await deliveries(h)).filter((r) => r.id === q.id && r.status === 'failed').length, 0);
  await h.handoff.poll();
  assert.equal(h.calls.delivered.length, 2, '閉じた後は届けない');
  assert.equal(h.errLines.join('').includes(FAKE_TOKEN), false, '診断に誤りの文を出さない');
});

const at = (ms) => new Date(ms).toISOString();

test('届け方が投げ続けても、回数によらず閉じない。届け直しの行に回数・時刻・理由の語が残り、間隔の前は叩かず、間隔は回数で伸びて上限で止まる。戻った後に 1 回だけ届いて閉じる', async () => {
  const h = await makeHarness();
  h.fake.deliver = async () => {
    throw new reasons.ReasonError('store_error', 'fake');
  };
  const q = await open(h, textEvent({ id: 'ev-retry-2' }));
  let done = false;
  q.settled.then(() => {
    done = true;
  });
  await h.handoff.writeAnswer(q.id, { text: 'はい' });
  let now = Date.parse(T0);
  await h.handoff.poll();
  const calls = () => h.calls.delivered.filter((c) => c.question.id === q.id).length;
  assert.equal(calls(), 1);
  await h.handoff.poll();
  assert.equal(calls(), 1, '間隔の前は叩かない');
  assert.equal(retryDelayMs(1), RETRY_BASE_MS);
  assert.equal(retryDelayMs(6), RETRY_MAX_MS);
  assert.equal(retryDelayMs(7), RETRY_MAX_MS);
  for (let k = 1; k <= 8; k += 1) {
    h.setNow(at(now + retryDelayMs(k) - 1000));
    await h.handoff.poll();
    assert.equal(calls(), k, `${k} 回目の後: 間隔の前は叩かない`);
    now += retryDelayMs(k);
    h.setNow(at(now));
    await h.handoff.poll();
    assert.equal(calls(), k + 1, `${k} 回目の後: 間隔の後に届け直す`);
    assert.equal((await question(h, q.id)).closedAt, null, `${k + 1} 回 投げても閉じない`);
  }
  assert.equal(done, false, '配達が確定するまで約束は解けない');
  const rows = (await deliveries(h)).filter((row) => row.id === q.id);
  assert.equal(rows.filter((row) => row.status === 'retrying').length, 9);
  assert.equal(rows.filter((row) => row.status === 'failed').length, 0);
  assert.ok(rows.filter((row) => row.status === 'retrying').every((row) => row.reason === 'store_error' && reasons.isReason(row.reason)));
  assert.equal(Date.parse(rows.at(-1).at), now);
  const evs = (await events(h)).filter((e) => e.outcome === 'delivery_retrying');
  assert.equal(evs.length, 9);
  // 保存が戻った後: 1 回だけ届いて閉じる
  h.fake.deliver = null;
  now += retryDelayMs(9);
  h.setNow(at(now));
  await h.handoff.poll();
  assert.deepEqual(await q.settled, { questionId: q.id, outcome: 'delivered' });
  assert.equal((await question(h, q.id)).closeReason, 'answered');
  h.setNow(at(now + RETRY_MAX_MS * 2));
  await h.handoff.poll();
  assert.equal(calls(), 10, '閉じた後は届けない');
});

test('届け方が投げた後に常駐を起こし直しても、回数は数え直さずに続き、間隔を置いて consumed の答えを届け直して閉じる', async () => {
  const h = await makeHarness();
  h.fake.deliver = async () => {
    throw new Error('届け方の失敗');
  };
  const q = await open(h, textEvent({ id: 'ev-retry-4' }));
  await h.handoff.writeAnswer(q.id, { text: 'はい' });
  await h.handoff.poll();
  assert.equal((await question(h, q.id)).closedAt, null);
  const again = await makeHarnessOn(h);
  let throwsLeft = 1;
  again.ctx.parts.delivery.deliverAnswer = async (args) => {
    again.calls.delivered.push(args);
    if (throwsLeft > 0) {
      throwsLeft -= 1;
      throw new Error('届け方の失敗');
    }
    return { status: 'delivered', via: 'push', reason: null };
  };
  assert.equal((await again.handoff.poll()).recovered, 0, '起こした直後も、間隔の前は叩かない');
  let now = Date.parse(T0) + retryDelayMs(1);
  h.setNow(new Date(now).toISOString());
  assert.equal((await again.handoff.poll()).recovered, 1);
  assert.equal(again.calls.delivered.length, 1);
  assert.equal((await deliveries(h)).filter((row) => row.id === q.id && row.status === 'retrying').length, 2, '回数は起こし直しをまたいで続く');
  h.setNow(new Date(now + retryDelayMs(2) - 1000).toISOString());
  await again.handoff.poll();
  assert.equal(again.calls.delivered.length, 1, '2 回目の後の間隔(回数で伸びた間隔)の前は叩かない');
  now += retryDelayMs(2);
  h.setNow(new Date(now).toISOString());
  await again.handoff.poll();
  assert.equal(again.calls.delivered.length, 2);
  assert.equal(again.calls.delivered[1].question.id, q.id);
  assert.equal((await question(h, q.id)).closeReason, 'answered');
});

test('送り直しの上限を使った答え(delivery_unconfirmed)は、使い切った事を 1 回だけ残す。時計を進めても・起こし直しても行と出来事が増えず、閉じない。結果が変わった時だけ書く', async () => {
  const h = await makeHarness();
  const exhausted = () => new reasons.ReasonError('delivery_unconfirmed', 'resend budget used');
  h.fake.deliver = async () => {
    throw exhausted();
  };
  const q = await open(h, textEvent({ id: 'ev-retry-exhausted' }));
  await h.handoff.writeAnswer(q.id, { text: 'はい' });
  let now = Date.parse(T0);
  await h.handoff.poll();
  const calls = () => h.calls.delivered.filter((c) => c.question.id === q.id).length;
  const counts = async () => [
    (await deliveries(h)).filter((row) => row.id === q.id && row.status === 'retrying').length,
    (await events(h)).filter((e) => e.outcome === 'delivery_retrying').length,
  ];
  assert.deepEqual(await counts(), [1, 1], '使い切った事を 1 回 残す');
  for (let k = 1; k <= 12; k += 1) {
    now += RETRY_MAX_MS;
    h.setNow(at(now));
    await h.handoff.poll();
  }
  assert.equal(calls(), 13, '届け直しは 15 分ごとに続ける');
  assert.deepEqual(await counts(), [1, 1], '時計を進めても行と出来事が増えない');
  assert.equal((await question(h, q.id)).closedAt, null, '閉じない');
  assert.ok(h.store.exists(`state/answers/consumed/${q.id}.json`), '答えを捨てない');

  const again = await makeHarnessOn(h);
  let mode = 'exhausted';
  again.ctx.parts.delivery.deliverAnswer = async (args) => {
    again.calls.delivered.push(args);
    if (mode === 'exhausted') throw exhausted();
    if (mode === 'store') throw new reasons.ReasonError('store_error', 'fake');
    return { status: 'ready', via: null, reason: 'push_recipients_unknown' };
  };
  for (let k = 1; k <= 4; k += 1) {
    now += RETRY_MAX_MS;
    h.setNow(at(now));
    await again.handoff.poll();
  }
  assert.equal(again.calls.delivered.length, 4);
  assert.deepEqual(await counts(), [1, 1], '起こし直しの後も増えない');
  h.setNow(at(now + RETRY_MAX_MS - 1000));
  await again.handoff.poll();
  assert.equal(again.calls.delivered.length, 4, '使い切った答えは 15 分の前は叩かない');

  // 理由が変わった時は書く
  mode = 'store';
  now += RETRY_MAX_MS;
  h.setNow(at(now));
  await again.handoff.poll();
  assert.deepEqual(await counts(), [2, 2], '理由が変わった時は 1 行 書く');
  // 確定した時は閉じる
  mode = 'ready';
  now += retryDelayMs(2);
  h.setNow(at(now));
  await again.handoff.poll();
  assert.equal((await question(h, q.id)).closeReason, 'answered');
});

test('配達の記録に確定の行が在る答えは、届け直さずに閉じ、約束を解く(届け方が確定の後に投げた)', async () => {
  const h = await makeHarness();
  h.fake.deliver = async (args) => {
    // 送れて delivered を書いた後に、後始末で投げる形
    await h.store.appendJsonl('state/deliveries.jsonl', {
      id: args.question.id, kind: 'answer', conversationId: GROUP_1, status: 'delivered', via: 'reply', at: T0, reason: null,
      mergedInto: null, recipients: null, usedPeople: [], mentionCount: 0,
    });
    throw new Error('確定の後の失敗');
  };
  const q = await open(h, textEvent({ id: 'ev-retry-5' }));
  await h.handoff.writeAnswer(q.id, { text: 'はい' });
  await h.handoff.poll();
  assert.equal(h.calls.delivered.length, 1);
  await h.handoff.poll();
  assert.equal(h.calls.delivered.length, 1, '確定の行が在るので届け方を呼ばない');
  assert.deepEqual(await q.settled, { questionId: q.id, outcome: 'delivered' });
  assert.equal((await question(h, q.id)).closeReason, 'answered');
});

// ---- 古い文脈の印 ----

test('取り直せなかった時は、前に取れた抜粋を使い contextStale が true。取り直せたら false', async () => {
  const h = await makeHarness();
  h.fake.excerpts.set(GROUP_1, '前に取れた文脈');
  h.fake.stale.add(GROUP_1);
  h.fake.failFetch = true;
  const a = await open(h, textEvent({ id: 'ev-stale-1' }));
  const qa = await question(h, a.id);
  assert.equal(qa.contextExcerpt, '前に取れた文脈');
  assert.equal(qa.contextStale, true);
  assert.ok(createSchema().validate('question', qa).ok);
  h.fake.failFetch = false;
  const b = await open(h, textEvent({ id: 'ev-stale-2', conversation: GROUP_2 }), extrasFor(GROUP_2));
  assert.equal((await question(h, b.id)).contextStale, false, '抜粋が無ければ印は false');
  h.fake.excerpts.set(GROUP_2, '取れた文脈');
  h.fake.stale.add(GROUP_2);
  await h.handoff.writeAnswer(b.id, { text: 'はい' });
  await h.handoff.poll();
  const c = await open(h, textEvent({ id: 'ev-stale-3', conversation: GROUP_2 }), extrasFor(GROUP_2));
  const qc = await question(h, c.id);
  assert.equal(qc.contextExcerpt, '取れた文脈');
  assert.equal(qc.contextStale, false, '取り直せたら古い印は付かない');
});

test('使い切った答えの静かな届け直しの時刻は上書きの状態に残し、届け直しの直後に常駐を起こし直しても 15 分の前は叩かない。閉じたら消す', async () => {
  const h = await makeHarness();
  const exhausted = () => new reasons.ReasonError('delivery_unconfirmed', 'resend budget used');
  h.fake.deliver = async () => {
    throw exhausted();
  };
  const q = await open(h, textEvent({ id: 'ev-retry-quiet-restart' }));
  await h.handoff.writeAnswer(q.id, { text: 'はい' });
  let now = Date.parse(T0);
  await h.handoff.poll();
  now += RETRY_MAX_MS;
  h.setNow(at(now));
  await h.handoff.poll();
  assert.equal(h.calls.delivered.filter((c) => c.question.id === q.id).length, 2, '2 回目は静かな届け直し');
  const counts = async () => [
    (await deliveries(h)).filter((row) => row.id === q.id && row.status === 'retrying').length,
    (await events(h)).filter((e) => e.outcome === 'delivery_retrying').length,
  ];
  assert.deepEqual(await counts(), [1, 1], '静かな届け直しは行を足さない');
  const kept = await h.store.readJson(`state/retries/${q.id}.json`);
  assert.deepEqual(kept, { id: q.id, count: 1, lastAt: at(now), reason: 'delivery_unconfirmed' }, '最後に試した時刻を状態に残す');

  // 静かな届け直しの直後に起こし直す
  const again = await makeHarnessOn(h);
  let mode = 'exhausted';
  again.ctx.parts.delivery.deliverAnswer = async (args) => {
    again.calls.delivered.push(args);
    if (mode === 'exhausted') throw exhausted();
    return { status: 'ready', via: null, reason: 'push_recipients_unknown' };
  };
  h.setNow(at(now + 1000));
  await again.handoff.poll();
  assert.equal(again.calls.delivered.length, 0, '起こし直しても、静かな届け直しから 15 分の前は叩かない');
  h.setNow(at(now + RETRY_MAX_MS - 1000));
  await again.handoff.poll();
  assert.equal(again.calls.delivered.length, 0);
  now += RETRY_MAX_MS;
  h.setNow(at(now));
  await again.handoff.poll();
  assert.equal(again.calls.delivered.length, 1, '15 分の後に届け直す');
  assert.deepEqual(await counts(), [1, 1], '起こし直しの後も行を足さない');
  assert.equal((await h.store.readJson(`state/retries/${q.id}.json`)).lastAt, at(now), '時刻は上書き');

  // 確定したら閉じ、状態を消す
  mode = 'ready';
  now += RETRY_MAX_MS;
  h.setNow(at(now));
  await again.handoff.poll();
  assert.equal((await question(h, q.id)).closeReason, 'answered');
  assert.equal(await h.store.readJson(`state/retries/${q.id}.json`), null, '閉じたら消す');
});
