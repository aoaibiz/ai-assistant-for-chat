import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { core, main } from '../lib/cli.mjs';
import { createStore } from '../lib/core/store.mjs';
import { createSchema } from '../lib/core/schema.mjs';
import * as reasons from '../lib/core/reasons.mjs';
import { decodeText } from '../lib/commands/answer.mjs';
import { openHandoff } from '../lib/parts/handoff.mjs';

const CLI_MD = readFileSync(new URL('../../spec/cli.md', import.meta.url), 'utf8');
const ANSWER_URL = new URL('../lib/commands/answer.mjs', import.meta.url).href;
const TASK_URL = new URL('../lib/commands/task.mjs', import.meta.url).href;
const T0 = '2030-01-12T03:15:00Z';
const NOW_ISO = '2030-01-12T03:15:00.000Z';
const hex = (c) => c.repeat(32);
const USER_A = `U${hex('a')}`;
const USER_B = `U${hex('b')}`;
const GROUP_1 = `C${hex('1')}`;
const GROUP_2 = `C${hex('2')}`;
const TRICKY = `記号 "引用" 'single' \\ / { } {{x}} <tag> & % $ 改行\n2 行目\nタブ\t 絵文字 🍎👨‍👩‍👧 終わり`;
const MENTION_WORDS = ['mention_slot_mismatch', 'mention_target_unknown', 'mention_target_left', 'mention_limit', 'mention_not_in_direct', 'mention_all_disabled', 'mention_out_of_scope'];
const REWRITE_NEXT = (id) => `node host/bin/aafc.mjs answer ${id} --text-file <ファイル>`;

const temps = [];
after(async () => {
  for (const dir of temps) await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  delete globalThis.__aafcTestBuildParts;
});

const two = (n) => String(n).padStart(2, '0');
const qid = (minute, tail) => `q-20300112-03${two(minute)}00-${tail}`;
const tid = (minute, tail) => `t-20300112-03${two(minute)}00-${tail}`;
const at = (minute) => `2030-01-12T03:${two(minute)}:00.000Z`;
const lastJson = (text) => JSON.parse(text.trim().split('\n').at(-1));

// 1 通 5000 字までに、段落ごとに詰める(送り方の部品の代役)。
function splitText(text) {
  const out = [];
  let current = '';
  for (const para of text.split('\n\n')) {
    let rest = para;
    while (rest.length > 5000) {
      if (current !== '') out.push(current);
      current = '';
      out.push(rest.slice(0, 5000));
      rest = rest.slice(5000);
    }
    const joined = current === '' ? rest : `${current}\n\n${rest}`;
    if (joined.length > 5000) {
      out.push(current);
      current = rest;
    } else {
      current = joined;
    }
  }
  if (current !== '') out.push(current);
  return out;
}

let shimDir = null;
async function shim() {
  if (shimDir) return shimDir;
  const dir = await mkdtemp(join(tmpdir(), 'aafc-answertask-cmds-'));
  temps.push(dir);
  await writeFile(
    join(dir, 'answer.mjs'),
    `import { register as real } from ${JSON.stringify(ANSWER_URL)};\nexport function register(program) { real(program, { buildParts: (cmd) => globalThis.__aafcTestBuildParts(cmd) }); }\n`,
  );
  await writeFile(join(dir, 'task.mjs'), `export { register } from ${JSON.stringify(TASK_URL)};\n`);
  shimDir = pathToFileURL(`${dir}/`);
  return shimDir;
}

function fakeParts(rec) {
  return {
    context: { isStale: async () => false, fetchFor: async () => ({}), excerptFor: async () => null },
    people: {
      blockFor: async () => ({ requester: null, mentioned: [], roster: [] }),
      validateMentions: async (args) => {
        rec.validate.push(args);
        const err = rec.mentionError ? rec.mentionError(args) : null;
        if (err) throw err;
        return { count: Object.keys(args.mentions).length };
      },
      ensureBuildTask: async () => ({ taskId: null, created: false }),
    },
    delivery: {
      splitText,
      deliverAnswer: async (args) => {
        rec.delivered.push(args);
        return { status: 'delivered', via: 'reply', reason: null };
      },
    },
  };
}

async function makeHome() {
  const home = await mkdtemp(join(tmpdir(), 'aafc-answertask-'));
  temps.push(home);
  await writeFile(join(home, '.test-home'), '');
  await writeFile(join(home, 'config.json'), `${JSON.stringify({ schema: 'aafc-config/1' })}\n`);
  const rec = { validate: [], delivered: [], mentionError: null };
  const parts = fakeParts(rec);
  const h = { home, rec, parts, store: createStore(home), env: { AAFC_HOME: home, AAFC_TEST_MODE: '1', AAFC_NOW: T0 }, built: 0 };
  return h;
}

function sink() {
  const chunks = [];
  return { write: (s) => chunks.push(String(s)), text: () => chunks.join('') };
}

async function run(h, argv, extra = {}) {
  const stdout = sink();
  const stderr = sink();
  globalThis.__aafcTestBuildParts = async (cmd) => {
    h.built += 1;
    const { handoff } = await openHandoff(cmd, { parts: h.parts, ports: { spawnImpl: () => ({ on() {}, unref() {} }) } });
    return { ...h.parts, handoff };
  };
  const code = await main(argv, { stdout, stderr, env: h.env, commandsDir: await shim(), stdin: extra.stdin, secrets: extra.secrets });
  return { code, out: stdout.text(), err: stderr.text() };
}

async function textFile(h, content, name = `t-${Math.random().toString(16).slice(2)}.txt`) {
  const path = join(h.home, '..', `aafc-input-${name}`);
  temps.push(path);
  await writeFile(path, content);
  return path;
}

function questionDoc(id, over = {}) {
  return {
    schema: 'aafc-question/1',
    id,
    kind: 'question',
    conversation: { type: 'group', id: GROUP_1, name: '週末の予定' },
    requesterUserId: USER_A,
    webhookEventId: `ev-${id.slice(-6)}`,
    receivedAt: at(10),
    eventTimestamp: at(10),
    lastActivityAt: at(10),
    text: '質問です',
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
    createdAt: at(10),
    conversation: { type: 'group', id: GROUP_2, name: null },
    context: { text: '履歴' },
    roster: [],
    people: [],
    closedAt: null,
    ...over,
  };
}

async function putQuestion(h, id, over = {}) {
  const doc = questionDoc(id, over);
  assert.ok(createSchema().validate('question', doc).ok);
  await h.store.writeJson(`state/questions/${id}.json`, doc);
  return doc;
}

async function putTask(h, id, over = {}) {
  const doc = taskDoc(id, over);
  assert.ok(createSchema().validate('task', doc).ok);
  await h.store.writeJson(`state/tasks/${id}.json`, doc);
  return doc;
}

async function snapshot(home) {
  const out = {};
  for (const name of await readdir(home, { recursive: true })) {
    const info = await stat(join(home, name));
    if (info.isFile()) out[name.split('\\').join('/')] = createHash('sha256').update(await readFile(join(home, name))).digest('hex');
  }
  return out;
}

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

async function refused(h, argv, extra) {
  const r = await run(h, [...argv, '--json'], extra);
  const body = lastJson(r.out);
  assert.equal(body.ok, false, argv.join(' '));
  assert.equal(body.exit, r.code, argv.join(' '));
  return { ...body, code: r.code, raw: r };
}

test('answer: 書く。人向けの 3 行・--json の鍵・ファイルの中身(置き場の外へ出ない)', async () => {
  const h = await makeHome();
  const id = qid(10, 'aaaaaa');
  await putQuestion(h, id);
  const file = await textFile(h, `${TRICKY}\n`);
  const human = await run(h, ['answer', id, '--text-file', file]);
  assert.equal(human.code, 0);
  assert.equal(human.out, `書きました: state/answers/${id}.json\n通数: 1\nメンション: 0\n`);
  assert.equal(human.err, '');
  assert.deepEqual(await h.store.readJson(`state/answers/${id}.json`), { schema: 'aafc-answer/1', id, text: TRICKY, answeredAt: NOW_ISO });
  const second = qid(11, 'bbbbbb');
  await putQuestion(h, second);
  const json = await run(h, ['answer', second, '--text-file', file, '--json']);
  assert.equal(json.code, 0);
  const body = lastJson(json.out);
  assert.deepEqual(Object.keys(body), ['ok', 'command', 'id', 'file', 'messages', 'mentionCount']);
  assert.deepEqual(body, { ok: true, command: 'answer', id: second, file: `state/answers/${second}.json`, messages: 1, mentionCount: 0 });
  assert.deepEqual(Object.keys(body).slice(2), specKeys('answer'));
  assert.equal(h.rec.validate.length, 0);
  assert.equal(h.rec.delivered.length, 0);
  assert.ok(!existsSync(join(h.home, 'state', 'answers', 'consumed')));
});

test('answer: --mention と --used。メンションは people の検査へ渡り、通れば書く', async () => {
  const h = await makeHome();
  const id = qid(10, 'aaaaaa');
  await putQuestion(h, id);
  const file = await textFile(h, '{hoka} さん、{everyone} 宛です {{そのまま}}');
  const r = await run(h, ['answer', id, '--text-file', file, '--mention', `hoka=${USER_B}`, '--mention', 'everyone=all', '--used', USER_B, '--used', USER_B, '--used', USER_A, '--json']);
  assert.equal(r.code, 0);
  assert.deepEqual(lastJson(r.out).mentionCount, 2);
  const doc = await h.store.readJson(`state/answers/${id}.json`);
  assert.deepEqual(doc.mentions, { hoka: { userId: USER_B }, everyone: { all: true } });
  assert.deepEqual(doc.usedPeople, [USER_B, USER_A]);
  assert.equal(h.rec.validate.length, 1);
  const call = h.rec.validate[0];
  assert.equal(call.scope, 'reply');
  assert.equal(call.requesterUserId, USER_A);
  assert.equal(call.text, '{hoka} さん、{everyone} 宛です {{そのまま}}');
  assert.deepEqual(call.conversation, { type: 'group', id: GROUP_1, name: '週末の予定' });
  assert.deepEqual(call.mentions, doc.mentions);
});

test('answer: 本文の読み方(標準入力 -・UTF-8 の BOM・UTF-16・CRLF・末尾の改行・長い本文・波かっこ)', async () => {
  const h = await makeHome();
  const make = async (n) => {
    const id = qid(10 + n, `a0000${n}`);
    await putQuestion(h, id, { receivedAt: at(10 + n) });
    return id;
  };
  const text = async (id) => (await h.store.readJson(`state/answers/${id}.json`)).text;
  let id = await make(1);
  const viaStdin = await run(h, ['answer', id, '--text-file', '-', '--json'], { stdin: Readable.from([Buffer.from('標準入力から\n', 'utf8'), Buffer.from('の本文 {a}\n\n\n')]) });
  assert.equal(viaStdin.code, 0);
  assert.equal(await text(id), '標準入力から\nの本文 {a}');
  id = await make(2);
  assert.equal((await run(h, ['answer', id, '--text-file', await textFile(h, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('BOM つき\r\n2 行目\r\n')]))])).code, 0);
  assert.equal(await text(id), 'BOM つき\n2 行目');
  id = await make(3);
  const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('UTF-16 の本文\r\n🍎', 'utf16le')]);
  assert.equal((await run(h, ['answer', id, '--text-file', await textFile(h, utf16)])).code, 0);
  assert.equal(await text(id), 'UTF-16 の本文\n🍎');
  assert.equal(decodeText(Buffer.from('a\r\nb\rc\n\n')), 'a\nb\nc');
  assert.equal(decodeText(Buffer.from([0xfe, 0xff, 0x00, 0x61, 0x00, 0x0a])), 'a');
  id = await make(4);
  const longText = `${TRICKY}\n\n${'あ'.repeat(4950)}\n\n${'い'.repeat(4950)}`;
  const long = await run(h, ['answer', id, '--text-file', await textFile(h, longText), '--json']);
  assert.equal(long.code, 0);
  assert.equal(lastJson(long.out).messages, 3);
  assert.equal(await text(id), longText);
  id = await make(5);
  assert.equal((await run(h, ['answer', id, '--text-file', await textFile(h, 'う'.repeat(25000)), '--json'])).code, 0);
  assert.equal((await text(id)).length, 25000);
});

test('answer: 断り(終了コード 4)は理由の語と「次」つき。何も書かない', async () => {
  const h = await makeHome();
  const open = qid(10, 'aaaaaa');
  const closed = qid(11, 'bbbbbb');
  const answered = qid(12, 'cccccc');
  await putQuestion(h, open);
  await putQuestion(h, closed, { closedAt: at(40), closeReason: 'answer_timeout' });
  await putQuestion(h, answered);
  await h.store.writeJson(`state/answers/consumed/${answered}.json`, { schema: 'aafc-answer/1', id: answered, text: '先の答え', answeredAt: at(13) });
  const file = await textFile(h, 'はい');
  const before = await snapshot(h.home);
  const wait = 'node host/bin/aafc.mjs wait';
  const cases = [
    [[qid(50, 'ffffff')], 'item_not_found', wait],
    [[closed], 'question_closed', wait],
    [[answered], 'answer_exists', wait],
  ];
  for (const [[id], reason, next] of cases) {
    const body = await refused(h, ['answer', id, '--text-file', file]);
    assert.deepEqual([body.code, body.command, body.reason, body.exit, body.next], [4, 'answer', reason, 4, next], reason);
  }
  const blank = await refused(h, ['answer', open, '--text-file', await textFile(h, '  \n\t\n')]);
  assert.deepEqual([blank.reason, blank.detail, blank.next], ['answer_invalid', 'text_empty', REWRITE_NEXT(open)]);
  const empty = await refused(h, ['answer', open, '--text-file', await textFile(h, '')]);
  assert.equal(empty.reason, 'answer_invalid');
  const tooLong = await refused(h, ['answer', open, '--text-file', await textFile(h, 'あ'.repeat(25001))]);
  assert.deepEqual([tooLong.reason, tooLong.detail, tooLong.next], ['answer_too_long', 'chars=25001 max=25000', REWRITE_NEXT(open)]);
  const six = await refused(h, ['answer', open, '--text-file', await textFile(h, Array.from({ length: 6 }, (_, n) => `${n}`.repeat(4000)).join('\n\n'))]);
  assert.deepEqual([six.reason, six.detail], ['answer_too_long', 'messages=6 max=5']);
  const huge = await refused(h, ['answer', open, '--text-file', await textFile(h, Buffer.alloc(400001, 0x61))]);
  assert.deepEqual([huge.reason, huge.detail, huge.next], ['answer_too_long', 'file_size', REWRITE_NEXT(open)]);
  assert.deepEqual(await snapshot(h.home), before);
  // 人向けの出力
  const human = await run(h, ['answer', closed, '--text-file', file]);
  assert.equal(human.code, 4);
  assert.equal(human.out, '');
  const lines = human.err.trim().split('\n');
  assert.equal(lines[0], '断りました: question_closed');
  assert.match(lines[1], /^意味: /);
  assert.equal(lines.at(-1), `次: ${wait}`);
});

test('answer: メンションの検査落ちの 7 語と answer_invalid は、そのまま語と終了コード 4 で返り、「次」は同じ命令', async () => {
  const h = await makeHome();
  const id = qid(10, 'aaaaaa');
  await putQuestion(h, id);
  const file = await textFile(h, '{hoka} さんへ');
  const before = await snapshot(h.home);
  for (const word of MENTION_WORDS) {
    h.rec.mentionError = () => new reasons.ReasonError(word, `検査 ${word}`);
    const body = await refused(h, ['answer', id, '--text-file', file, '--mention', `hoka=${USER_B}`]);
    assert.deepEqual([body.code, body.reason, body.detail, body.next], [4, word, `検査 ${word}`, REWRITE_NEXT(id)], word);
  }
  h.rec.mentionError = () => new reasons.ReasonError('answer_invalid', 'mentions slot');
  const invalid = await refused(h, ['answer', id, '--text-file', file, '--mention', `hoka=${USER_B}`]);
  assert.deepEqual([invalid.reason, invalid.next], ['answer_invalid', REWRITE_NEXT(id)]);
  assert.deepEqual(await snapshot(h.home), before);
  // 語の一覧の外の語・語の無い失敗は internal_error(値を出さない)
  h.rec.mentionError = () => new reasons.ReasonError('rev_mismatch', 'x');
  const outside = await refused(h, ['answer', id, '--text-file', file, '--mention', `hoka=${USER_B}`]);
  assert.deepEqual([outside.code, outside.reason, outside.detail], [3, 'internal_error', 'reason:rev_mismatch']);
  const secret = ['fake', 'inner', 'secret', 'V'.repeat(10)].join('-');
  h.rec.mentionError = () => new Error(`内部の失敗 ${secret}`);
  const plain = await refused(h, ['answer', id, '--text-file', file, '--mention', `hoka=${USER_B}`], { secrets: [secret] });
  assert.deepEqual([plain.code, plain.reason], [3, 'internal_error']);
  assert.ok(!plain.raw.out.includes(secret) && !plain.raw.err.includes(secret));
  assert.deepEqual(await snapshot(h.home), before);
  // 通れば書ける
  h.rec.mentionError = null;
  assert.equal((await run(h, ['answer', id, '--text-file', file, '--mention', `hoka=${USER_B}`])).code, 0);
});

test('answer: 引数の誤り(2・usage_invalid)は何も書かず、people も呼ばない', async () => {
  const h = await makeHome();
  const id = qid(10, 'aaaaaa');
  await putQuestion(h, id);
  const file = await textFile(h, 'はい');
  const before = await snapshot(h.home);
  const cases = [
    [['answer'], 'positional'],
    [['answer', id], 'text_file_required'],
    [['answer', id, '--text-file', file, 'extra'], 'positional'],
    [['answer', 'nope', '--text-file', file], 'id_form'],
    [['answer', '../x', '--text-file', file], 'id_form'],
    [['answer', 't-20300112-031000-aaaaaa', '--text-file', file], 'id_form'],
    [['answer', id, '--text-file', ''], 'text_file_required'],
    [['answer', id, '--text-file', join(h.home, 'none.txt')], 'text_file_unreadable'],
    [['answer', id, '--text-file', file, '--mention', 'hoka'], 'mention_form'],
    [['answer', id, '--text-file', file, '--mention', '=all'], 'mention_form'],
    [['answer', id, '--text-file', file, '--mention', `bad slot=${USER_B}`], 'mention_slot_form'],
    [['answer', id, '--text-file', file, '--mention', `${'s'.repeat(21)}=${USER_B}`], 'mention_slot_form'],
    [['answer', id, '--text-file', file, '--mention', `a=${USER_B}`, '--mention', 'a=all'], 'mention_slot_twice'],
    [['answer', id, '--text-file', file, '--mention', 'a=U123'], 'mention_target_form'],
    [['answer', id, '--text-file', file, '--mention', 'a=ALL'], 'mention_target_form'],
    [['answer', id, '--text-file', file, '--used', 'U123'], 'used_form'],
    [['answer', id, '--text-file', file, '--text-file', file], 'twice'],
    [['answer', id, '--text-file', file, '--unknown'], 'unknown'],
  ];
  for (const [argv, mark] of cases) {
    const body = await refused(h, argv);
    assert.deepEqual([body.code, body.reason], [2, 'usage_invalid'], argv.join(' '));
    assert.ok(String(body.detail).includes(mark), `${mark}: ${body.detail}`);
  }
  assert.equal(h.rec.validate.length, 0);
  assert.equal(h.built, 0);
  assert.deepEqual(await snapshot(h.home), before);
  const gone = { ...h, env: { ...h.env, AAFC_HOME: `${h.home}-none` } };
  const missing = await refused(gone, ['answer', id, '--text-file', file]);
  assert.deepEqual([missing.code, missing.reason, missing.next], [3, 'home_missing', 'node host/bin/aafc.mjs init']);
});

test('answer: 命令の道とファイルを置く道は同じ検査: 同じ入力は同じ理由の語', async () => {
  const h = await makeHome();
  const cases = [
    { name: 'blank', text: '   ', reason: 'answer_invalid' },
    { name: 'chars', text: 'あ'.repeat(25001), reason: 'answer_too_long' },
    { name: 'six', text: Array.from({ length: 6 }, (_, n) => `${n}`.repeat(4000)).join('\n\n'), reason: 'answer_too_long' },
    ...MENTION_WORDS.map((word) => ({ name: word, text: '{hoka} さんへ', mentions: { hoka: { userId: USER_B } }, error: word, reason: word })),
    { name: 'ok', text: 'はい {x}', reason: null },
  ];
  const cmdLike = { core, home: h.home, env: h.env, stdio: { stderr: sink() } };
  const { handoff } = await openHandoff(cmdLike, { parts: h.parts });
  let minute = 10;
  for (const c of cases) {
    minute += 1;
    const viaCommand = qid(minute, 'a00001');
    const viaFile = qid(minute, 'b00002');
    await putQuestion(h, viaCommand, { receivedAt: at(minute) });
    await putQuestion(h, viaFile, { receivedAt: at(minute), conversation: { type: 'group', id: GROUP_2, name: null } });
    h.rec.mentionError = c.error ? () => new reasons.ReasonError(c.error, 'same') : null;
    const argv = ['answer', viaCommand, '--text-file', await textFile(h, c.text)];
    if (c.mentions) argv.push('--mention', `hoka=${USER_B}`);
    const commandResult = await refused(h, argv).catch(() => null);
    if (c.reason === null) assert.ok(existsSync(join(h.home, 'state', 'answers', `${viaCommand}.json`)), c.name);
    const direct = { schema: 'aafc-answer/1', id: viaFile, text: c.text, answeredAt: NOW_ISO, ...(c.mentions ? { mentions: c.mentions } : {}) };
    await h.store.writeJson(`state/answers/${viaFile}.json`, direct);
    await handoff.poll();
    const rejection = await h.store.readJson(`state/rejections/${viaFile}.json`);
    if (c.reason === null) {
      assert.equal(commandResult, null, c.name);
      assert.equal(rejection, null, c.name);
      assert.ok(existsSync(join(h.home, 'state', 'answers', 'consumed', `${viaFile}.json`)));
    } else {
      assert.equal(commandResult.reason, c.reason, c.name);
      assert.equal(rejection.reason, c.reason, c.name);
      assert.equal(commandResult.detail ?? null, rejection.detail ?? null, c.name);
    }
  }
});

test('answer: 同時に書く(6 本)と 1 本だけ通り、残りは answer_exists', async () => {
  const h = await makeHome();
  const id = qid(10, 'aaaaaa');
  await putQuestion(h, id);
  const files = await Promise.all([1, 2, 3, 4, 5, 6].map((n) => textFile(h, `答え ${n}`)));
  const results = await Promise.all(files.map((file) => run(h, ['answer', id, '--text-file', file, '--json'])));
  assert.equal(results.filter((r) => r.code === 0).length, 1);
  const others = results.filter((r) => r.code !== 0).map((r) => lastJson(r.out));
  assert.equal(others.length, 5);
  assert.ok(others.every((b) => b.reason === 'answer_exists' && b.exit === 4));
  const winner = results.findIndex((r) => r.code === 0) + 1;
  assert.equal((await h.store.readJson(`state/answers/${id}.json`)).text, `答え ${winner}`);
  assert.deepEqual((await readdir(join(h.home, 'state', 'answers'))).sort(), [`${id}.json`]);
});

test('answer: 止まった書き手の古い錠は外して進む。生きた錠が在り続ける間は store_busy(3)', async () => {
  const h = await makeHome();
  const id = qid(10, 'aaaaaa');
  await putQuestion(h, id);
  const file = await textFile(h, 'はい');
  const lockDir = join(h.home, 'state', 'locks', `answer-${id}.lock`);
  await mkdir(lockDir, { recursive: true });
  await writeFile(join(lockDir, 'owner.json'), `${JSON.stringify({ pid: 999999, token: 'dead', at: '2030-01-01T00:00:00.000Z' })}\n`);
  const old = new Date(Date.now() - 120000);
  await utimes(join(lockDir, 'owner.json'), old, old);
  await utimes(lockDir, old, old);
  const started = Date.now();
  const r = await run(h, ['answer', id, '--text-file', file, '--json']);
  assert.equal(r.code, 0);
  assert.ok(Date.now() - started < 9000);
  const other = qid(11, 'bbbbbb');
  await putQuestion(h, other);
  const lock = await h.store.acquireLock(`answer-${other}`);
  try {
    const busy = await refused(h, ['answer', other, '--text-file', file]);
    assert.deepEqual([busy.code, busy.reason], [3, 'store_busy']);
  } finally {
    await lock.release();
  }
  assert.ok(!existsSync(join(h.home, 'state', 'answers', `${other}.json`)));
});

test('answer の失敗の語は spec/cli.md の「断る理由の語」の内', async () => {
  const listed = specReasons('answer');
  assert.deepEqual(listed, [
    'item_not_found', 'question_closed', 'answer_exists', 'answer_invalid', 'answer_too_long', ...MENTION_WORDS,
    'home_missing', 'usage_invalid', 'internal_error', 'store_busy', 'store_error',
  ]);
  for (const word of listed) assert.ok(reasons.isReason(word), word);
  for (const word of [...MENTION_WORDS, 'answer_invalid', 'answer_too_long', 'question_closed', 'answer_exists', 'item_not_found']) assert.equal(reasons.exitFor(word), 4, word);
  assert.deepEqual(specKeys('answer'), ['id', 'file', 'messages', 'mentionCount']);
  const h = await makeHome();
  const id = qid(10, 'aaaaaa');
  await putQuestion(h, id);
  const file = await textFile(h, 'はい');
  const used = new Set();
  for (const argv of [['answer', id], ['answer', qid(50, 'ffffff'), '--text-file', file], ['answer', id, '--text-file', await textFile(h, ' ')]]) {
    used.add((await refused(h, argv)).reason);
  }
  for (const word of used) assert.ok(listed.includes(word), word);
});

test('task done: 手番を閉じる。閉じた物を閉じても変わらず 0。--json の鍵', async () => {
  const h = await makeHome();
  const id = tid(10, 'aaaaaa');
  await putTask(h, id);
  const first = await run(h, ['task', 'done', id]);
  assert.equal(first.code, 0);
  assert.equal(first.out, `閉じました: ${id}\n`);
  assert.equal((await h.store.readJson(`state/tasks/${id}.json`)).closedAt, NOW_ISO);
  h.env.AAFC_NOW = '2030-01-12T04:00:00Z';
  const again = await run(h, ['task', 'done', id]);
  assert.equal(again.code, 0);
  assert.equal(again.out, `閉じてあります: ${id}\n`);
  const json = await run(h, ['task', 'done', id, '--json']);
  const body = lastJson(json.out);
  assert.deepEqual(Object.keys(body), ['ok', 'command', 'id', 'changed', 'closedAt']);
  assert.deepEqual(body, { ok: true, command: 'task', id, changed: false, closedAt: NOW_ISO });
  assert.deepEqual(Object.keys(body).slice(2), specKeys('task'));
  assert.equal((await h.store.readJson(`state/tasks/${id}.json`)).closedAt, NOW_ISO);
  const second = tid(11, 'bbbbbb');
  await putTask(h, second);
  const viaJson = lastJson((await run(h, ['task', 'done', second, '--json'])).out);
  assert.deepEqual([viaJson.changed, viaJson.closedAt], [true, '2030-01-12T04:00:00.000Z']);
});

test('task done: LINE へ何も出さない(配達の記録も出来事の記録も増えず、ほかの file は変わらない)。質問は閉じない', async () => {
  const h = await makeHome();
  const task = tid(10, 'aaaaaa');
  const question = qid(10, 'bbbbbb');
  await putTask(h, task);
  await putQuestion(h, question);
  const before = await snapshot(h.home);
  assert.equal((await run(h, ['task', 'done', task])).code, 0);
  const after = await snapshot(h.home);
  const changed = Object.keys(after).filter((k) => before[k] !== after[k]);
  assert.deepEqual(changed, [`state/tasks/${task}.json`]);
  assert.equal(h.rec.delivered.length, 0);
  assert.equal((await h.store.readJson(`state/questions/${question}.json`)).closedAt, null);
});

test('task done: 同時に 5 本流しても閉じるのは 1 本(changed は 1 つだけ true)', async () => {
  const h = await makeHome();
  const id = tid(10, 'aaaaaa');
  await putTask(h, id);
  const results = await Promise.all([1, 2, 3, 4, 5].map(() => run(h, ['task', 'done', id, '--json'])));
  assert.ok(results.every((r) => r.code === 0));
  assert.equal(results.filter((r) => lastJson(r.out).changed).length, 1);
  assert.equal(new Set(results.map((r) => lastJson(r.out).closedAt)).size, 1);
});

test('task done: 断り(item_not_found は 4)と引数の誤り(2)・置き場が無い(3)', async () => {
  const h = await makeHome();
  await putTask(h, tid(10, 'aaaaaa'));
  const before = await snapshot(h.home);
  const missing = await refused(h, ['task', 'done', tid(50, 'ffffff')]);
  assert.deepEqual([missing.code, missing.command, missing.reason, missing.next], [4, 'task', 'item_not_found', 'node host/bin/aafc.mjs wait']);
  const usage = [
    ['task'],
    ['task', 'done'],
    ['task', 'open', tid(10, 'aaaaaa')],
    ['task', 'done', 'nope'],
    ['task', 'done', qid(10, 'aaaaaa')],
    ['task', 'done', '../x'],
    ['task', 'done', tid(10, 'aaaaaa'), 'extra'],
    ['task', 'done', tid(10, 'aaaaaa'), '--bad'],
  ];
  for (const argv of usage) {
    const body = await refused(h, argv);
    assert.deepEqual([body.code, body.reason], [2, 'usage_invalid'], argv.join(' '));
  }
  assert.deepEqual(await snapshot(h.home), before);
  const gone = { ...h, env: { ...h.env, AAFC_HOME: `${h.home}-none` } };
  const home = await refused(gone, ['task', 'done', tid(10, 'aaaaaa')]);
  assert.deepEqual([home.code, home.reason], [3, 'home_missing']);
  const listed = specReasons('task');
  assert.deepEqual(listed, ['item_not_found', 'home_missing', 'usage_invalid', 'internal_error', 'store_busy', 'store_error']);
  for (const word of [missing.reason, 'usage_invalid', 'home_missing']) assert.ok(listed.includes(word), word);
  assert.equal(specRow('task', '次').includes('wait'), true);
});
