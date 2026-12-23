import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { main } from '../lib/cli.mjs';
import { createStore } from '../lib/core/store.mjs';
import { createSchema } from '../lib/core/schema.mjs';
import * as reasons from '../lib/core/reasons.mjs';

const BIN = fileURLToPath(new URL('../bin/aafc.mjs', import.meta.url));
const CLI_MD = readFileSync(new URL('../../spec/cli.md', import.meta.url), 'utf8');
const T0 = '2030-01-12T03:15:00Z';
const hex = (c) => c.repeat(32);
const USER_A = `U${hex('a')}`;
const GROUP_1 = `C${hex('1')}`;
const GROUP_2 = `C${hex('2')}`;
const TRICKY = `記号 "引用" 'single' \\ / { } {{x}} <tag> & % $ 改行\n2 行目\r\nタブ\t 絵文字 🍎👨‍👩‍👧 終わり`;

const homes = [];
after(async () => {
  for (const home of homes) await rm(home, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const two = (n) => String(n).padStart(2, '0');
const qid = (minute, tail) => `q-20300112-03${two(minute)}00-${tail}`;
const tid = (minute, tail) => `t-20300112-03${two(minute)}00-${tail}`;
const at = (minute) => `2030-01-12T03:${two(minute)}:00.000Z`;

async function makeHome() {
  const home = await mkdtemp(join(tmpdir(), 'aafc-waitshow-'));
  homes.push(home);
  await writeFile(join(home, '.test-home'), '');
  await writeFile(join(home, 'config.json'), `${JSON.stringify({ schema: 'aafc-config/1', handoff: { pollMs: 50 } })}\n`);
  return { home, store: createStore(home), env: { AAFC_HOME: home, AAFC_TEST_MODE: '1', AAFC_NOW: T0 } };
}

function sink() {
  const chunks = [];
  return { write: (s) => chunks.push(String(s)), text: () => chunks.join('') };
}

async function run(h, argv, extra = {}) {
  const stdout = sink();
  const stderr = sink();
  const started = performance.now();
  const code = await main(argv, { stdout, stderr, env: h.env, signal: extra.signal, secrets: extra.secrets });
  return { code, out: stdout.text(), err: stderr.text(), ms: performance.now() - started };
}

const lastJson = (text) => JSON.parse(text.trim().split('\n').at(-1));

function questionDoc(id, over = {}) {
  return {
    schema: 'aafc-question/1',
    id,
    kind: 'question',
    conversation: { type: 'group', id: GROUP_1, name: '週末の予定' },
    requesterUserId: USER_A,
    webhookEventId: `ev-${id.slice(-6)}`,
    receivedAt: at(15),
    eventTimestamp: at(15),
    lastActivityAt: at(15),
    text: 'こんにちは',
    followUps: [],
    speechStyle: 'formal',
    threadHistory: [],
    contextExcerpt: null,
    people: { requester: null, mentioned: [], roster: [] },
    closedAt: null,
    closeReason: null,
    ...over,
  };
}

function taskDoc(id, over = {}) {
  return {
    schema: 'aafc-task/1',
    id,
    kind: 'task',
    task: 'people-build',
    createdAt: at(15),
    conversation: { type: 'group', id: GROUP_2, name: null },
    context: { text: '履歴の本文' },
    roster: [],
    people: [],
    closedAt: null,
    ...over,
  };
}

async function putQuestion(h, id, over = {}) {
  const doc = questionDoc(id, over);
  assert.ok(createSchema().validate('question', doc).ok, `question ${id}`);
  await h.store.writeJson(`state/questions/${id}.json`, doc);
  return doc;
}

async function putTask(h, id, over = {}) {
  const doc = taskDoc(id, over);
  assert.ok(createSchema().validate('task', doc).ok, `task ${id}`);
  await h.store.writeJson(`state/tasks/${id}.json`, doc);
  return doc;
}

const answerDoc = (id, over = {}) => ({ schema: 'aafc-answer/1', id, text: '答えです', answeredAt: at(16), ...over });

// 置き場の全 file の中身の指紋(命令が何も書かない事を確かめる)。
async function snapshot(home) {
  const out = {};
  for (const name of await readdir(home, { recursive: true })) {
    const full = join(home, name);
    const info = await stat(full);
    if (info.isFile()) out[name.split('\\').join('/')] = createHash('sha256').update(await readFile(full)).digest('hex');
  }
  return out;
}

// spec/cli.md の命令の節から、表の 1 行の中の語を取り出す。
function specRow(command, label) {
  const start = CLI_MD.indexOf(`### \`${command}\``);
  assert.ok(start >= 0, command);
  const end = CLI_MD.indexOf('\n### ', start + 5);
  const section = CLI_MD.slice(start, end === -1 ? undefined : end);
  const row = section.split('\n').find((l) => l.startsWith(`| ${label}`));
  assert.ok(row, `${command} ${label}`);
  return row.split('|')[2];
}

const backticked = (text) => [...text.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
const specKeys = (command) => backticked(specRow(command, '`--json` の鍵').replace(/[(（][^)）]*[)）]/g, ''));
const specReasons = (command) => backticked(specRow(command, '断る理由の語'));

test('wait: 一番 古い 1 件を出す。人向けは JSON の整形と標準エラーの「ファイル:」、--json は 4 つの鍵', async () => {
  const h = await makeHome();
  const newer = qid(20, 'bbbbbb');
  const older = qid(10, 'cccccc');
  await putQuestion(h, newer, { receivedAt: at(20), text: '新しい方' });
  const oldDoc = await putQuestion(h, older, { receivedAt: at(10), text: '古い方' });
  const human = await run(h, ['wait']);
  assert.equal(human.code, 0);
  assert.equal(human.out, `${JSON.stringify(oldDoc, null, 2)}\n`);
  assert.equal(human.err, `ファイル: state/questions/${older}.json\n`);
  const json = await run(h, ['wait', '--json']);
  assert.equal(json.code, 0);
  assert.equal(json.err, '');
  const body = lastJson(json.out);
  assert.deepEqual(Object.keys(body), ['ok', 'command', 'kind', 'id', 'file', 'item']);
  assert.deepEqual(body, { ok: true, command: 'wait', kind: 'question', id: older, file: `state/questions/${older}.json`, item: oldDoc });
  assert.deepEqual(Object.keys(body).slice(2).sort(), [...specKeys('wait')].sort());
});

test('wait: 古い順(質問は receivedAt・手番は createdAt・同じ時刻は番号の順)。答え済み・閉じた物は出ない。--kind で絞る', async () => {
  const h = await makeHome();
  const q1 = qid(10, 'aaaaaa');
  const q2 = qid(10, 'bbbbbb');
  const q3 = qid(30, 'cccccc');
  const t1 = tid(5, 'dddddd');
  const t2 = tid(40, 'eeeeee');
  await putQuestion(h, q1, { receivedAt: at(10) });
  await putQuestion(h, q2, { receivedAt: at(10) });
  await putQuestion(h, q3, { receivedAt: at(30) });
  await putTask(h, t1, { createdAt: at(5) });
  await putTask(h, t2, { createdAt: at(40) });
  const first = async (...args) => lastJson((await run(h, ['wait', '--json', ...args])).out);
  assert.equal((await first()).id, t1);
  assert.equal((await first('--kind', 'any')).id, t1);
  assert.equal((await first('--kind', 'question')).id, q1);
  assert.equal((await first('--kind', 'task')).id, t1);
  // 閉じた手番・閉じた質問は出ない
  await putTask(h, t1, { createdAt: at(5), closedAt: at(6) });
  assert.equal((await first()).id, q1);
  await putQuestion(h, q1, { receivedAt: at(10), closedAt: at(12), closeReason: 'answer_timeout' });
  assert.equal((await first()).id, q2);
  // 答えが在る質問(置いた直後も、取り込み済みも)は出ない
  await h.store.writeJson(`state/answers/${q2}.json`, answerDoc(q2));
  assert.equal((await first()).id, q3);
  await h.store.writeJson(`state/answers/consumed/${q3}.json`, answerDoc(q3));
  assert.equal((await first()).id, t2);
  assert.equal(lastJson((await run(h, ['wait', '--json', '--kind', 'question', '--timeout', '1'])).out).reason, 'wait_timeout');
  assert.equal((await first('--kind', 'task')).id, t2);
  await putTask(h, t2, { createdAt: at(40), closedAt: at(41) });
  const none = await run(h, ['wait', '--json', '--timeout', '1']);
  assert.equal(none.code, 6);
});

test('wait: 何も書かない。5 つ同時に流しても同じ 1 件を出す', async () => {
  const h = await makeHome();
  const id = qid(10, 'aaaaaa');
  await putQuestion(h, id);
  await putTask(h, tid(20, 'bbbbbb'), { createdAt: at(20) });
  const before = await snapshot(h.home);
  const results = await Promise.all([1, 2, 3, 4, 5].map(() => run(h, ['wait', '--json'])));
  for (const r of results) {
    assert.equal(r.code, 0);
    assert.equal(lastJson(r.out).id, id);
  }
  assert.deepEqual(await snapshot(h.home), before);
  const timed = await run(h, ['wait', '--json', '--kind', 'task', '--timeout', '1']);
  assert.equal(timed.code, 0);
  assert.deepEqual(await snapshot(h.home), before);
});

test('wait: --timeout を過ぎて 1 件も無ければ終了コード 6(wait_timeout)。人向けの 3 行と --json の形', async () => {
  const h = await makeHome();
  const json = await run(h, ['wait', '--json', '--timeout', '1']);
  assert.equal(json.code, 6);
  assert.ok(json.ms >= 900 && json.ms < 5000, `ms=${json.ms}`);
  assert.deepEqual(lastJson(json.out), {
    ok: false,
    command: 'wait',
    reason: 'wait_timeout',
    exit: 6,
    next: 'node host/bin/aafc.mjs wait',
    detail: 'timeout=1',
  });
  const human = await run(h, ['wait', '--timeout=1']);
  assert.equal(human.code, 6);
  assert.equal(human.out, '');
  const lines = human.err.trim().split('\n');
  assert.equal(lines[0], '時間内に 1 件もありません: wait_timeout');
  assert.match(lines[1], /^意味: /);
  assert.equal(lines.at(-1), '次: node host/bin/aafc.mjs wait');
  // 手番だけを見る時、質問は数えない
  await putQuestion(h, qid(10, 'aaaaaa'));
  const filtered = await run(h, ['wait', '--json', '--kind', 'task', '--timeout', '1']);
  assert.equal(filtered.code, 6);
});

test('wait: 待っている間に来た 1 件を出す。止める合図で終わる', async () => {
  const h = await makeHome();
  const waiting = run(h, ['wait', '--json']);
  await sleep(300);
  const id = qid(10, 'aaaaaa');
  await putQuestion(h, id, { text: '待ちの途中で来た' });
  const result = await waiting;
  assert.equal(result.code, 0);
  assert.equal(lastJson(result.out).id, id);
  assert.ok(result.ms < 3000, `ms=${result.ms}`);
  // 手番が後から来て、質問だけを見ている時は返らない
  const onlyQuestions = run(h, ['wait', '--json', '--kind', 'task', '--timeout', '2']);
  await sleep(200);
  const task = tid(11, 'bbbbbb');
  await putTask(h, task);
  assert.equal(lastJson((await onlyQuestions).out).id, task);
  // 止める合図
  await putQuestion(h, id, { closedAt: at(12), closeReason: 'answered' });
  await putTask(h, task, { closedAt: at(12) });
  const controller = new AbortController();
  const aborted = run(h, ['wait', '--json'], { signal: controller.signal });
  await sleep(250);
  controller.abort();
  const stopped = await aborted;
  assert.equal(stopped.code, 6);
  assert.equal(lastJson(stopped.out).reason, 'wait_timeout');
  assert.ok(stopped.ms < 3000);
});

test('wait: 引数の誤り(usage_invalid)・置き場が無い(home_missing)', async () => {
  const h = await makeHome();
  const cases = [
    [['wait', '--timeout', 'abc'], 'usage_invalid'],
    [['wait', '--timeout'], 'usage_invalid'],
    [['wait', '--timeout', '-1'], 'usage_invalid'],
    [['wait', '--kind', 'both'], 'usage_invalid'],
    [['wait', '--kind', 'task', '--kind', 'task'], 'usage_invalid'],
    [['wait', 'extra'], 'usage_invalid'],
    [['wait', '--unknown'], 'usage_invalid'],
  ];
  for (const [argv, reason] of cases) {
    const r = await run(h, [...argv, '--json']);
    assert.equal(r.code, 2, argv.join(' '));
    const body = lastJson(r.out);
    assert.deepEqual([body.ok, body.command, body.reason, body.exit], [false, 'wait', reason, 2], argv.join(' '));
    assert.ok(!r.err.includes('node:'));
  }
  const negative = lastJson((await run(h, ['wait', '--timeout', '-5', '--json'])).out);
  assert.equal(negative.detail, 'timeout_negative');
  const missing = { ...h, env: { ...h.env, AAFC_HOME: `${h.home}-none` } };
  const r = await run(missing, ['wait', '--json', '--timeout', '1']);
  assert.equal(r.code, 3);
  assert.deepEqual([lastJson(r.out).reason, lastJson(r.out).next], ['home_missing', 'node host/bin/aafc.mjs init']);
});

test('wait: 読めない質問のファイルは飛ばして、読める 1 件を出す。記号・波かっこ・長い本文がそのまま出る', async () => {
  const h = await makeHome();
  await mkdir(join(h.home, 'state', 'questions'), { recursive: true });
  await writeFile(join(h.home, 'state', 'questions', `${qid(1, 'ffffff')}.json`), '{"schema": "aafc-question/1", "id": ');
  const id = qid(10, 'aaaaaa');
  const long = `${TRICKY}${'あ'.repeat(19000)}`;
  await putQuestion(h, id, { text: long, followUps: [{ at: at(11), text: '追い打ち {x}\n2 行目', requesterUserId: null }] });
  const r = await run(h, ['wait', '--json']);
  assert.equal(r.code, 0);
  const body = lastJson(r.out);
  assert.equal(body.id, id);
  assert.equal(body.item.text, long);
  assert.equal(body.item.followUps[0].text, '追い打ち {x}\n2 行目');
  const human = await run(h, ['wait']);
  assert.equal(JSON.parse(human.out).text, long);
});

test('wait の失敗の語は spec/cli.md の「断る理由の語」の内・--json の鍵は spec のとおり', async () => {
  const listed = specReasons('wait');
  assert.deepEqual(listed, ['wait_timeout', 'home_missing', 'usage_invalid', 'internal_error', 'store_busy', 'store_error']);
  for (const word of listed) assert.ok(reasons.isReason(word), word);
  assert.equal(reasons.exitFor('wait_timeout'), 6);
  assert.deepEqual(specKeys('wait'), ['kind', 'id', 'file', 'item']);
  const h = await makeHome();
  const used = new Set();
  for (const argv of [['wait', '--timeout', '1'], ['wait', '--timeout', 'x'], ['wait', '--kind', 'x']]) {
    const body = lastJson((await run(h, [...argv, '--json'])).out);
    used.add(body.reason);
  }
  for (const word of used) assert.ok(listed.includes(word), word);
});

test('show: 質問の 4 つの状態(open・answered・closed)と --json の鍵、人向けの形', async () => {
  const h = await makeHome();
  const open = qid(10, 'aaaaaa');
  const answered = qid(11, 'bbbbbb');
  const consumed = qid(12, 'cccccc');
  const closedAnswered = qid(13, 'dddddd');
  const timedOut = qid(14, 'eeeeee');
  const docs = {};
  for (const id of [open, answered, consumed, closedAnswered, timedOut]) docs[id] = await putQuestion(h, id, { text: `本文 ${id.slice(-6)} ${TRICKY}` });
  await h.store.writeJson(`state/answers/${answered}.json`, answerDoc(answered, { text: '置いたばかりの答え' }));
  await h.store.writeJson(`state/answers/consumed/${consumed}.json`, answerDoc(consumed, { text: '取り込み済みの答え' }));
  docs[closedAnswered] = await putQuestion(h, closedAnswered, { closedAt: at(20), closeReason: 'answered' });
  await h.store.writeJson(`state/answers/consumed/${closedAnswered}.json`, answerDoc(closedAnswered));
  docs[timedOut] = await putQuestion(h, timedOut, { closedAt: at(45), closeReason: 'answer_timeout' });
  const expectState = { [open]: 'open', [answered]: 'answered', [consumed]: 'answered', [closedAnswered]: 'answered', [timedOut]: 'closed' };
  for (const [id, state] of Object.entries(expectState)) {
    const json = await run(h, ['show', id, '--json']);
    assert.equal(json.code, 0, id);
    const body = lastJson(json.out);
    assert.deepEqual(Object.keys(body), ['ok', 'command', 'kind', 'id', 'file', 'state', 'item', 'answer', 'rejection']);
    assert.deepEqual([body.kind, body.id, body.file, body.state], ['question', id, `state/questions/${id}.json`, state]);
    assert.deepEqual(body.item, docs[id]);
    assert.equal(body.rejection, null);
  }
  const shown = async (id) => lastJson((await run(h, ['show', id, '--json'])).out);
  assert.equal((await shown(open)).answer, null);
  assert.equal((await shown(answered)).answer.text, '置いたばかりの答え');
  assert.equal((await shown(consumed)).answer.text, '取り込み済みの答え');
  assert.equal((await shown(timedOut)).answer, null);
  const humanOpen = await run(h, ['show', open]);
  assert.equal(humanOpen.code, 0);
  assert.equal(humanOpen.out, `${JSON.stringify(docs[open], null, 2)}\n状態: open\n`);
  assert.equal(humanOpen.err, '');
  const humanAnswered = await run(h, ['show', answered]);
  assert.equal(humanAnswered.out, `${JSON.stringify(docs[answered], null, 2)}\n答え:\n${JSON.stringify(answerDoc(answered, { text: '置いたばかりの答え' }), null, 2)}\n状態: answered\n`);
  assert.deepEqual(specKeys('show'), ['kind', 'id', 'file', 'state', 'item', 'answer', 'rejection']);
  assert.equal((await run(h, ['show', timedOut])).out.trim().split('\n').at(-1), '状態: closed');
});

test('show: 検査の最新の落ちを添える(答えが無い間も、直して通った後も)', async () => {
  const h = await makeHome();
  const id = qid(10, 'aaaaaa');
  await putQuestion(h, id);
  const rejection = { schema: 'aafc-rejection/1', id, kind: 'answer', reason: 'mention_limit', detail: '検査の詳細', at: at(16) };
  await h.store.writeJson(`state/rejections/${id}.json`, rejection);
  const json = lastJson((await run(h, ['show', id, '--json'])).out);
  assert.deepEqual(json.rejection, rejection);
  assert.equal(json.state, 'open');
  assert.equal(json.answer, null);
  const human = await run(h, ['show', id]);
  assert.equal(human.out, `${JSON.stringify(await h.store.readJson(`state/questions/${id}.json`), null, 2)}\n検査の落ち:\n${JSON.stringify(rejection, null, 2)}\n状態: open\n`);
  await h.store.writeJson(`state/answers/${id}.json`, answerDoc(id));
  const after = lastJson((await run(h, ['show', id, '--json'])).out);
  assert.equal(after.state, 'answered');
  assert.equal(after.rejection.reason, 'mention_limit');
});

test('show: 手番(open・closed)', async () => {
  const h = await makeHome();
  const open = tid(10, 'aaaaaa');
  const closed = tid(11, 'bbbbbb');
  const openDoc = await putTask(h, open);
  const closedDoc = await putTask(h, closed, { closedAt: at(20) });
  const a = lastJson((await run(h, ['show', open, '--json'])).out);
  assert.deepEqual([a.kind, a.id, a.file, a.state, a.answer, a.rejection], ['task', open, `state/tasks/${open}.json`, 'open', null, null]);
  assert.deepEqual(a.item, openDoc);
  const b = lastJson((await run(h, ['show', closed, '--json'])).out);
  assert.deepEqual([b.state, b.item], ['closed', closedDoc]);
  assert.equal((await run(h, ['show', closed])).out, `${JSON.stringify(closedDoc, null, 2)}\n状態: closed\n`);
});

test('show: 番号の誤り(usage_invalid)・無い番号(item_not_found)・置き場が無い(home_missing)。何も書かない', async () => {
  const h = await makeHome();
  await putQuestion(h, qid(10, 'aaaaaa'));
  const before = await snapshot(h.home);
  const usage = [['show'], ['show', 'nope'], ['show', '../state/access'], ['show', 'q-1'], ['show', qid(10, 'aaaaaa'), 'extra'], ['show', 'Q-20300112-031000-aaaaaa'], ['show', '--bad']];
  for (const argv of usage) {
    const r = await run(h, [...argv, '--json']);
    assert.equal(r.code, 2, argv.join(' '));
    assert.equal(lastJson(r.out).reason, 'usage_invalid');
  }
  const missingQ = await run(h, ['show', qid(50, 'ffffff'), '--json']);
  assert.equal(missingQ.code, 4);
  assert.deepEqual(lastJson(missingQ.out), { ok: false, command: 'show', reason: 'item_not_found', exit: 4, next: 'node host/bin/aafc.mjs wait', detail: null });
  const missingT = await run(h, ['show', tid(50, 'ffffff')]);
  assert.equal(missingT.code, 4);
  assert.match(missingT.err, /^断りました: item_not_found\n意味: /);
  assert.match(missingT.err, /次: node host\/bin\/aafc\.mjs wait\n$/);
  const gone = { ...h, env: { ...h.env, AAFC_HOME: `${h.home}-none` } };
  const r = await run(gone, ['show', qid(10, 'aaaaaa'), '--json']);
  assert.deepEqual([r.code, lastJson(r.out).reason], [3, 'home_missing']);
  assert.deepEqual(await snapshot(h.home), before);
  const listed = specReasons('show');
  assert.deepEqual(listed, ['item_not_found', 'home_missing', 'usage_invalid', 'internal_error', 'store_busy', 'store_error']);
  for (const word of ['item_not_found', 'home_missing', 'usage_invalid']) assert.ok(listed.includes(word));
});

test('show: 置き場の秘密と絶対 path は出力に出ない(芯が最後に伏せる)', async () => {
  const h = await makeHome();
  const secret = ['fake', 'shared', 'secret', 'W'.repeat(12)].join('-');
  const id = qid(10, 'aaaaaa');
  await putQuestion(h, id, { text: `本文 ${secret}` });
  const r = await run(h, ['show', id], { secrets: [secret] });
  assert.equal(r.code, 0);
  assert.ok(!r.out.includes(secret));
  assert.ok(r.out.includes('[伏せた値]'));
});

test('本物の入口(host/bin/aafc.mjs)を別の process で: wait・show・task の出力と終了コード', async () => {
  const h = await makeHome();
  const id = qid(10, 'aaaaaa');
  const task = tid(11, 'bbbbbb');
  const doc = await putQuestion(h, id, { text: TRICKY });
  await putTask(h, task, { createdAt: at(20) });
  const env = { PATH: process.env.PATH ?? '', ...h.env };
  const call = (args) => spawnSync(process.execPath, [BIN, ...args], { env, encoding: 'utf8', timeout: 30000 });
  const waited = call(['wait', '--json']);
  assert.equal(waited.status, 0);
  assert.deepEqual(JSON.parse(waited.stdout), { ok: true, command: 'wait', kind: 'question', id, file: `state/questions/${id}.json`, item: doc });
  const shown = call(['show', id, '--json']);
  assert.equal(shown.status, 0);
  assert.deepEqual([JSON.parse(shown.stdout).state, JSON.parse(shown.stdout).item.text], ['open', TRICKY]);
  const closed = call(['task', 'done', task, '--json']);
  assert.equal(closed.status, 0);
  assert.equal(JSON.parse(closed.stdout).changed, true);
  const none = call(['wait', '--json', '--kind', 'task', '--timeout', '1']);
  assert.equal(none.status, 6);
  assert.equal(JSON.parse(none.stdout).reason, 'wait_timeout');
  const missing = call(['show', qid(50, 'ffffff'), '--json']);
  assert.equal(missing.status, 4);
  assert.equal(JSON.parse(missing.stdout).reason, 'item_not_found');
  const bad = call(['task', 'done', 'nope']);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /^使い方の誤り: usage_invalid\n/);
});
