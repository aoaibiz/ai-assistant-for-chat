import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { COMMAND_NAMES, loadProgram, main } from '../lib/cli.mjs';
import { createStore } from '../lib/core/store.mjs';

const BIN = fileURLToPath(new URL('../bin/aafc.mjs', import.meta.url));
const CLI_MD = readFileSync(new URL('../../spec/cli.md', import.meta.url), 'utf8');
const GROUP_A = 'C' + 'a'.repeat(32);
const GROUP_B = 'C' + 'b'.repeat(32);
const USER_A = 'U' + 'a'.repeat(32);
const GROUP_UNKNOWN = 'C' + 'd'.repeat(32);
const NOW = '2030-01-12T03:15:00.000Z';
const NAME_A = '週末の予定';
const NAME_B = '発注の連絡';
const CONTRACT = 'context-provider/1';
const FAKE_SECRETS = {
  LINE_CHANNEL_SECRET: ['fake', 'channel', 'secret', 'A'.repeat(10)].join('_'),
  BRIDGE_SHARED_SECRET: ['fake', 'bridge', 'secret', 'B'.repeat(10)].join('_'),
  AAFC_ACCESS_TOKEN: ['fake', 'access', 'token', 'C'.repeat(10)].join('_'),
};

const made = [];
after(async () => {
  for (const dir of made) await rm(dir, { recursive: true, force: true });
});

async function tmp(prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  made.push(dir);
  return dir;
}

function sink() {
  const chunks = [];
  return { write: (s) => chunks.push(String(s)), text: () => chunks.join('') };
}

const seenReasons = new Set();
const seenExits = new Set();

async function run(home, argv, extraEnv = {}) {
  const stdout = sink();
  const stderr = sink();
  const env = { AAFC_HOME: home, AAFC_TEST_MODE: '1', AAFC_NOW: NOW, PATH: process.env.PATH ?? '', ...extraEnv };
  const code = await main(argv, { stdout, stderr, env });
  const result = { code, out: stdout.text(), err: stderr.text() };
  seenExits.add(code);
  if (argv.includes('--json')) {
    try {
      const parsed = JSON.parse(result.out);
      if (parsed.ok === false && typeof parsed.reason === 'string') seenReasons.add(parsed.reason);
      result.json = parsed;
    } catch {
      // JSON でない出力は、各試験が自分で確かめる。
    }
  }
  return result;
}

const okBody = (extra = {}) => ({
  contract: CONTRACT, status: 'ok', matchedBy: 'name-exact', source: 'fixture', fetchedAt: '2030-01-12T03:00:00.000Z', text: '履歴の本文', ...extra,
});

async function scriptProvider(dir, name, body, extraArgs = []) {
  const file = join(dir, `${name}.mjs`);
  const source = [
    "import { writeFileSync } from 'node:fs';",
    'const chunks = [];',
    'for await (const c of process.stdin) chunks.push(c);',
    "const raw = Buffer.concat(chunks).toString('utf8');",
    'const request = JSON.parse(raw);',
    'const respond = (o) => process.stdout.write(JSON.stringify(o));',
    'const capture = process.argv[2];',
    'if (capture) writeFileSync(capture, JSON.stringify({ raw, env: process.env, cwd: process.cwd(), argv: process.argv.slice(2), pid: process.pid }));',
    body,
  ].join('\n');
  await writeFile(file, source);
  return [process.execPath, file, ...extraArgs];
}

// 会話ごとに別の返りを出す provider(会話の ID と名前を本文に入れる)。
const BY_CONVERSATION = `respond({ ...${JSON.stringify(okBody())}, text: '履歴 ' + request.conversation.id + ' 名前=' + request.conversation.name });`;

async function makeHome({ command, context = {}, config = true, nameFetchedAt = NOW } = {}) {
  const home = await tmp('aafc-cli-');
  await writeFile(join(home, '.test-home'), '');
  const dir = await tmp('aafc-cli-prov-');
  const store = createStore(home);
  const conv = (id, type, name) => ({
    schema: 'aafc-conversation/1', id, type, status: 'active', joinedAt: NOW, registeredAt: NOW, registeredBy: 'join-owner-present',
    speechStyle: 'formal', name: name === null ? null : { value: name, fetchedAt: nameFetchedAt }, context: { status: 'none', at: null },
  });
  await store.writeJson(`state/conversations/${GROUP_A}.json`, conv(GROUP_A, 'group', NAME_A));
  await store.writeJson(`state/conversations/${GROUP_B}.json`, conv(GROUP_B, 'group', NAME_B));
  await store.writeJson(`state/conversations/${USER_A}.json`, conv(USER_A, 'user', null));
  const cmd = command ?? (await scriptProvider(dir, 'by-conversation', BY_CONVERSATION));
  if (config) await writeFile(join(home, 'config.json'), JSON.stringify({ schema: 'aafc-config/1', context: { command: cmd, timeoutMs: 5000, ...context } }));
  return { home, dir, store, command: cmd };
}

function section() {
  const start = CLI_MD.indexOf('### `context`');
  return CLI_MD.slice(start, CLI_MD.indexOf('\n### ', start + 1));
}

function rowOf(label) {
  const m = new RegExp(`^\\| ${label} \\| (.*) \\|$`, 'm').exec(section());
  assert.ok(m, `${label} の行が cli.md に無い`);
  return m[1];
}

const ticks = (text) => [...text.matchAll(/`([^`]+)`/g)].map((m) => m[1]);

test('読み込んだ命令と部品の場所と sha256 を出す(壊した写しを読んだかを照らすため)', (t) => {
  for (const rel of ['../lib/commands/context.mjs', '../lib/parts/context.mjs', '../lib/cli.mjs']) {
    const path = fileURLToPath(new URL(rel, import.meta.url));
    t.diagnostic(`loaded ${path} sha256=${createHash('sha256').update(readFileSync(path)).digest('hex')}`);
    assert.ok(existsSync(path));
  }
});

// ---- 契約と同じ形 ----

test('登録の形: 命令 context は actions が show・refresh、位置の引数は 1 つ、選択肢なし(spec/cli.md と同じ)', async () => {
  const program = await loadProgram();
  assert.ok(COMMAND_NAMES.includes('context'));
  assert.equal(program.broken.has('context'), false);
  const def = program.registry.get('context');
  const actions = [...rowOf('引数').matchAll(/`context (show|refresh) </g)].map((m) => m[1]);
  assert.deepEqual([...def.actions].sort(), [...new Set(actions)].sort());
  assert.deepEqual(def.positionals, { min: 1, max: 1 });
  assert.deepEqual(def.options, {});
});

test('--json の鍵: refresh は共通の鍵だけ、show は共通の鍵と text(spec/cli.md の行と同じ)', async () => {
  const [common, extra] = rowOf('`--json` の鍵').split('。');
  const commonKeys = ticks(common);
  const showOnly = ticks(extra).filter((k) => k !== 'show');
  assert.deepEqual(showOnly, ['text']);
  const { home } = await makeHome();
  const refreshed = await run(home, ['context', 'refresh', GROUP_A, '--json']);
  assert.equal(refreshed.code, 0);
  assert.deepEqual(Object.keys(refreshed.json).sort(), ['command', 'ok', ...commonKeys].sort());
  assert.equal(refreshed.json.ok, true);
  assert.equal(refreshed.json.command, 'context');
  const shown = await run(home, ['context', 'show', GROUP_A, '--json']);
  assert.equal(shown.code, 0);
  assert.deepEqual(Object.keys(shown.json).sort(), ['command', 'ok', ...commonKeys, ...showOnly].sort());
  for (const key of commonKeys) assert.deepEqual(shown.json[key], refreshed.json[key], key);
});

test('人向けの出力: 状態・対応・取った時刻・字数の 4 行(show は空行の後に本文)', async () => {
  const prefixes = ticks(rowOf('人向けの出力').split('。')[0]).map((s) => s.split(':')[0]);
  assert.deepEqual(prefixes, ['状態', '対応', '取った時刻', '字数']);
  const { home } = await makeHome();
  const refreshed = await run(home, ['context', 'refresh', GROUP_A]);
  assert.equal(refreshed.code, 0);
  assert.equal(refreshed.err, '');
  const lines = refreshed.out.split('\n');
  assert.deepEqual(lines.map((l) => l.split(':')[0]), ['状態', '対応', '取った時刻', '字数', '']);
  assert.equal(lines[0], '状態: ok');
  assert.equal(lines[1], '対応: name-exact');
  assert.equal(lines[2], '取った時刻: 2030-01-12T03:00:00.000Z');
  assert.ok(!refreshed.out.includes('履歴'), 'refresh は本文を出さない');
  const shown = await run(home, ['context', 'show', GROUP_A]);
  assert.equal(shown.code, 0);
  const text = `履歴 ${GROUP_A} 名前=${NAME_A}`;
  assert.equal(shown.out, `状態: ok\n対応: name-exact\n取った時刻: 2030-01-12T03:00:00.000Z\n字数: ${Array.from(text).length}\n\n${text}\n`);
});

// ---- 通る例 ----

test('refresh: プロバイダを理由 refresh で呼び、保存し、会話の記録の context 欄を書く。show が同じ物を見せる', async () => {
  const dir = await tmp('aafc-cli-prov-');
  const capture = join(dir, 'capture.json');
  const command = await scriptProvider(dir, 'cap', `respond(${JSON.stringify(okBody())});`, [capture]);
  const { home, store } = await makeHome({ command });
  const r = await run(home, ['context', 'refresh', GROUP_A, '--json']);
  assert.equal(r.code, 0);
  assert.deepEqual(r.json, {
    ok: true, command: 'context', conversationId: GROUP_A, status: 'ok', matchedBy: 'name-exact', source: 'fixture',
    fetchedAt: '2030-01-12T03:00:00.000Z', savedAt: NOW, textChars: 5, reasonCode: null, outcome: null,
  });
  const request = JSON.parse((JSON.parse(await readFile(capture, 'utf8'))).raw);
  assert.equal(request.reason, 'refresh');
  assert.deepEqual(request.conversation, { type: 'group', id: GROUP_A, name: NAME_A });
  const saved = JSON.parse(await readFile(join(home, 'state/context', `${GROUP_A}.json`), 'utf8'));
  assert.equal(saved.reason, 'refresh');
  assert.equal(saved.outcome, null);
  assert.deepEqual((await store.readJson(`state/conversations/${GROUP_A}.json`)).context, { status: 'ok', at: NOW });
  const shown = await run(home, ['context', 'show', GROUP_A, '--json']);
  assert.equal(shown.json.text, '履歴の本文');
  assert.equal(shown.json.textChars, 5);
});

test('1 対 1 の会話(名前なし)でも refresh できる。名前は null で頼む', async () => {
  const dir = await tmp('aafc-cli-prov-');
  const capture = join(dir, 'capture.json');
  const command = await scriptProvider(dir, 'cap', `respond(${JSON.stringify(okBody())});`, [capture]);
  const { home } = await makeHome({ command });
  assert.equal((await run(home, ['context', 'refresh', USER_A])).code, 0);
  const request = JSON.parse((JSON.parse(await readFile(capture, 'utf8'))).raw);
  assert.deepEqual(request.conversation, { type: 'user', id: USER_A, name: null });
});

test('会話の名前の控えは寿命(retention.lineProfileHours)の内だけ使う。過ぎていれば null で頼む', async () => {
  for (const [label, fetchedAt, expected] of [['23 時間前', '2030-01-11T04:15:00.000Z', NAME_A], ['25 時間前', '2030-01-11T02:15:00.000Z', null]]) {
    const dir = await tmp('aafc-cli-prov-');
    const capture = join(dir, 'capture.json');
    const command = await scriptProvider(dir, 'cap', `respond(${JSON.stringify(okBody())});`, [capture]);
    const { home } = await makeHome({ command, nameFetchedAt: fetchedAt });
    assert.equal((await run(home, ['context', 'refresh', GROUP_A])).code, 0, label);
    const request = JSON.parse((JSON.parse(await readFile(capture, 'utf8'))).raw);
    assert.equal(request.conversation.name, expected, label);
  }
});

test('show は保存した物を読むだけ。プロバイダを起こさない', async () => {
  const dir = await tmp('aafc-cli-prov-');
  const marker = join(dir, 'called.txt');
  const command = await scriptProvider(dir, 'mark', `import('node:fs').then((fs) => fs.writeFileSync(${JSON.stringify(marker)}, 'x')); respond(${JSON.stringify(okBody())});`);
  const { home, store } = await makeHome({ command });
  await store.writeJson(`state/context/${GROUP_A}.json`, { ...okBody({ text: '保存済み' }), conversationId: GROUP_A, reason: 'join', savedAt: NOW, outcome: null });
  const r = await run(home, ['context', 'show', GROUP_A, '--json']);
  assert.equal(r.code, 0);
  assert.equal(r.json.text, '保存済み');
  assert.equal(existsSync(marker), false);
});

test('show: 取れなかった記録は終了コード 0 で、状態 unavailable・reasonCode・outcome を見せ、本文は空', async () => {
  const { home, store } = await makeHome();
  await store.writeJson(`state/context/${GROUP_A}.json`, {
    contract: CONTRACT, status: 'unavailable', matchedBy: 'none', reasonCode: 'no_match', text: '', conversationId: GROUP_A, reason: 'join', savedAt: NOW, outcome: 'context_unavailable',
  });
  const r = await run(home, ['context', 'show', GROUP_A, '--json']);
  assert.equal(r.code, 0);
  assert.deepEqual(r.json, {
    ok: true, command: 'context', conversationId: GROUP_A, status: 'unavailable', matchedBy: 'none', source: null, fetchedAt: null, savedAt: NOW,
    textChars: 0, reasonCode: 'no_match', outcome: 'context_unavailable', text: '',
  });
  const human = await run(home, ['context', 'show', GROUP_A]);
  assert.equal(human.code, 0);
  assert.equal(human.out, `状態: unavailable\n対応: none\n取った時刻: ${NOW}\n字数: 0\n`);
});

test('字数は Unicode の字の数(絵文字も 1 字)。本文の記号・改行・波かっこはそのまま出る', async () => {
  const { home, store } = await makeHome();
  const text = '🍎🍎a {x} {{y}} "q" \\ 改行\n2 行目';
  await store.writeJson(`state/context/${GROUP_A}.json`, { ...okBody({ text }), conversationId: GROUP_A, reason: 'join', savedAt: NOW, outcome: null });
  const r = await run(home, ['context', 'show', GROUP_A, '--json']);
  assert.equal(r.json.textChars, Array.from(text).length);
  assert.equal(r.json.text, text);
  assert.ok((await run(home, ['context', 'show', GROUP_A])).out.endsWith(`\n\n${text}\n`));
});

// ---- ほかの会話の文脈が出ない ----

test('ほかの会話の文脈が出ない: A の返りは B の show の人向け・--json のどちらにも 1 字も出ない', async () => {
  const { home } = await makeHome();
  assert.equal((await run(home, ['context', 'refresh', GROUP_A])).code, 0);
  assert.equal((await run(home, ['context', 'refresh', GROUP_B])).code, 0);
  const a = await run(home, ['context', 'show', GROUP_A, '--json']);
  const b = await run(home, ['context', 'show', GROUP_B, '--json']);
  assert.equal(a.json.text, `履歴 ${GROUP_A} 名前=${NAME_A}`);
  assert.equal(b.json.text, `履歴 ${GROUP_B} 名前=${NAME_B}`);
  const bAll = b.out + (await run(home, ['context', 'show', GROUP_B])).out;
  for (const piece of [GROUP_A, NAME_A, '履歴 ' + GROUP_A]) assert.ok(!bAll.includes(piece), `B の出力に A の ${piece.slice(0, 6)} が出ている`);
  // まだ取っていない会話(1 対 1)には、何も出ない。
  const u = await run(home, ['context', 'show', USER_A, '--json']);
  assert.equal(u.code, 4);
  assert.ok(!u.out.includes(NAME_A) && !u.out.includes(NAME_B));
});

test('ほかの会話の文脈が出ない: A の保存ファイルが B の名前で置かれても、B の show は断る', async () => {
  const { home } = await makeHome();
  await run(home, ['context', 'refresh', GROUP_A]);
  await writeFile(join(home, 'state/context', `${GROUP_B}.json`), await readFile(join(home, 'state/context', `${GROUP_A}.json`), 'utf8'));
  const r = await run(home, ['context', 'show', GROUP_B, '--json']);
  assert.equal(r.code, 4);
  assert.equal(r.json.reason, 'context_invalid');
  assert.ok(!r.out.includes(NAME_A) && !r.out.includes('履歴'));
  const human = await run(home, ['context', 'show', GROUP_B]);
  assert.equal(human.code, 4);
  assert.ok(!human.out.includes('履歴') && !human.err.includes('履歴'));
});

// ---- 断られる例 ----

test('断り: プロバイダが unavailable(no_match)なら終了コード 4・context_unavailable・次は doctor --stage 3', async () => {
  const dir = await tmp('aafc-cli-prov-');
  const command = await scriptProvider(dir, 'nm', `respond({ contract: ${JSON.stringify(CONTRACT)}, status: 'unavailable', matchedBy: 'none', source: null, fetchedAt: null, text: '', reasonCode: 'no_match' });`);
  const { home } = await makeHome({ command });
  const r = await run(home, ['context', 'refresh', GROUP_A, '--json']);
  assert.equal(r.code, 4);
  assert.deepEqual(r.json, { ok: false, command: 'context', reason: 'context_unavailable', exit: 4, next: 'node host/bin/aafc.mjs doctor --stage 3', detail: 'provider no_match' });
  const human = await run(home, ['context', 'refresh', GROUP_A]);
  assert.equal(human.code, 4);
  assert.equal(human.out, '');
  assert.equal(human.err, '断りました: context_unavailable\n意味: 文脈が取れなかった\n詳しく: provider no_match\n次: node host/bin/aafc.mjs doctor --stage 3\n');
  // 取れなかった記録は残り、show で見える(終了コード 0)。
  const shown = await run(home, ['context', 'show', GROUP_A, '--json']);
  assert.equal(shown.code, 0);
  assert.equal(shown.json.status, 'unavailable');
  assert.equal(shown.json.reasonCode, 'no_match');
});

test('断り: 時間切れは context_timeout・次は context refresh <会話の ID>(ID は値に置き換わる)', async () => {
  const dir = await tmp('aafc-cli-prov-');
  const command = await scriptProvider(dir, 'hang', 'setTimeout(() => respond({}), 20000);');
  const { home } = await makeHome({ command, context: { timeoutMs: 1000 } });
  const r = await run(home, ['context', 'refresh', GROUP_A, '--json']);
  assert.equal(r.code, 4);
  assert.equal(r.json.reason, 'context_timeout');
  assert.equal(r.json.next, `node host/bin/aafc.mjs context refresh ${GROUP_A}`);
  assert.match(r.json.detail, /^timeout 1000ms$/);
}, { timeout: 20000 });

test('断り: 返りの形が違う・大きすぎるは context_invalid', async () => {
  const dir = await tmp('aafc-cli-prov-');
  const junk = await scriptProvider(dir, 'junk', 'process.stdout.write("履歴なし");');
  const big = await scriptProvider(dir, 'big', "process.stdout.write('z'.repeat(5000));");
  for (const [command, context, detail] of [[junk, {}, 'not_json'], [big, { maxBytes: 1024 }, 'stdout_over_limit']]) {
    const { home } = await makeHome({ command, context });
    const r = await run(home, ['context', 'refresh', GROUP_A, '--json']);
    assert.equal(r.code, 4);
    assert.equal(r.json.reason, 'context_invalid');
    assert.equal(r.json.detail, detail);
    assert.equal(r.json.next, `node host/bin/aafc.mjs context refresh ${GROUP_A}`);
  }
});

test('断り: 命令が起こせない・設定が無いは context_unavailable。config.json が無いは home_missing・形が違うは internal_error', async () => {
  const dir = await tmp('aafc-cli-prov-');
  const missing = await makeHome({ command: [join(dir, 'no-such-command')] });
  const a = await run(missing.home, ['context', 'refresh', GROUP_A, '--json']);
  assert.equal(a.code, 4);
  assert.deepEqual([a.json.reason, a.json.detail], ['context_unavailable', 'spawn ENOENT']);

  const unset = await makeHome({ config: false });
  await writeFile(join(unset.home, 'config.json'), JSON.stringify({ schema: 'aafc-config/1' }));
  const b = await run(unset.home, ['context', 'refresh', GROUP_A, '--json']);
  assert.equal(b.code, 4);
  assert.deepEqual([b.json.reason, b.json.detail], ['context_unavailable', 'context.command not set']);

  const noConfig = await makeHome({ config: false });
  const c = await run(noConfig.home, ['context', 'refresh', GROUP_A, '--json']);
  assert.equal(c.code, 3);
  assert.equal(c.json.reason, 'home_missing');

  const badConfig = await makeHome({ config: false });
  await writeFile(join(badConfig.home, 'config.json'), JSON.stringify({ schema: 'aafc-config/1', context: { timeoutMs: 5 } }));
  const d = await run(badConfig.home, ['context', 'refresh', GROUP_A, '--json']);
  assert.equal(d.code, 3);
  assert.equal(d.json.reason, 'internal_error');
  assert.match(d.json.detail, /^config_invalid/);
});

test('断り: show で、保存した文脈が無ければ context_unavailable、形の違う記録なら context_invalid', async () => {
  const { home } = await makeHome();
  const none = await run(home, ['context', 'show', GROUP_A, '--json']);
  assert.deepEqual([none.code, none.json.reason, none.json.detail], [4, 'context_unavailable', 'no_saved_context']);
  assert.equal(none.json.next, `node host/bin/aafc.mjs doctor --stage 3`);
  await mkdir(join(home, 'state/context'), { recursive: true });
  for (const body of ['{"contract":"other/1","status":"ok","text":"x"}', '[]', '{"contract":"context-provider/1","status":"ok","text":"x"}', '{"a":1}']) {
    await writeFile(join(home, 'state/context', `${GROUP_A}.json`), body);
    const r = await run(home, ['context', 'show', GROUP_A, '--json']);
    assert.deepEqual([r.code, r.json.reason], [4, 'context_invalid'], body);
  }
});

test('conversation_unknown: 会話の記録が無い ID は show も refresh も終了コード 4', async () => {
  const { home } = await makeHome();
  for (const action of ['show', 'refresh']) {
    const r = await run(home, ['context', action, GROUP_UNKNOWN, '--json']);
    assert.deepEqual(r.json, { ok: false, command: 'context', reason: 'conversation_unknown', exit: 4, next: 'node host/bin/aafc.mjs allow list', detail: null });
  }
  assert.equal(existsSync(join(home, 'state/context')), false);
  // 文脈の保存だけが在って会話の記録が無い時も、見せない。
  await mkdir(join(home, 'state/context'), { recursive: true });
  await writeFile(join(home, 'state/context', `${GROUP_UNKNOWN}.json`), JSON.stringify({ ...okBody(), conversationId: GROUP_UNKNOWN, reason: 'join', savedAt: NOW, outcome: null }));
  assert.equal((await run(home, ['context', 'show', GROUP_UNKNOWN, '--json'])).json.reason, 'conversation_unknown');
});

test('usage_invalid: 位置の引数の数・知らない動き・会話の ID の形・知らない選択肢は終了コード 2', async () => {
  const { home } = await makeHome();
  const cases = [
    ['context'], ['context', 'show'], ['context', 'refresh'], ['context', 'show', GROUP_A, GROUP_B], ['context', 'foo', GROUP_A],
    ['context', 'show', 'not-an-id'], ['context', 'show', '../state/access'], ['context', 'show', GROUP_A.toUpperCase()],
    ['context', 'show', GROUP_A, '--text'], ['context', 'show', GROUP_A, '--refresh'], ['context', 'refresh', GROUP_A, '-x'], ['context', 'show', '--json'],
  ];
  for (const argv of cases) {
    const r = await run(home, [...argv, '--json']);
    assert.equal(r.code, 2, argv.join(' '));
    assert.equal(r.json.reason, 'usage_invalid', argv.join(' '));
    assert.equal(r.json.exit, 2);
  }
  const human = await run(home, ['context', 'show', 'not-an-id']);
  assert.equal(human.code, 2);
  assert.ok(human.err.startsWith('使い方の誤り: usage_invalid\n'));
});

test('home_missing: 置き場が無ければ終了コード 3', async () => {
  const base = await tmp('aafc-cli-none-');
  const r = await run(join(base, 'no-such-home'), ['context', 'show', GROUP_A, '--json']);
  assert.deepEqual([r.code, r.json.reason, r.json.exit, r.json.next], [3, 'home_missing', 3, 'node host/bin/aafc.mjs init']);
});

test('store_error: 会話の記録・保存した文脈が壊れていれば終了コード 3(中身を出さない)', async () => {
  const { home } = await makeHome();
  await writeFile(join(home, 'state/conversations', `${GROUP_B}.json`), '{"id": "途中で切れた');
  const a = await run(home, ['context', 'show', GROUP_B, '--json']);
  assert.deepEqual([a.code, a.json.reason, a.json.exit], [3, 'store_error', 3]);
  assert.ok(!a.out.includes('途中で切れた'));
  await mkdir(join(home, 'state/context'), { recursive: true });
  await writeFile(join(home, 'state/context', `${GROUP_A}.json`), '{"contract": "context-provider/1", "te');
  const b = await run(home, ['context', 'show', GROUP_A, '--json']);
  assert.deepEqual([b.code, b.json.reason], [3, 'store_error']);
  assert.ok(!b.out.includes(home), '絶対 path が出ている');
});

test('store_busy: 保存の錠が取れなければ終了コード 3', async () => {
  const { home } = await makeHome();
  const lock = await createStore(home).acquireLock(`context-${GROUP_A}`);
  try {
    const r = await run(home, ['context', 'refresh', GROUP_A, '--json']);
    assert.deepEqual([r.code, r.json.reason, r.json.exit], [3, 'store_busy', 3]);
  } finally {
    await lock.release();
  }
  assert.equal((await run(home, ['context', 'refresh', GROUP_A])).code, 0);
}, { timeout: 60000 });

// ---- 値を出さない・絶対 path を出さない ----

test('値を出さない: 作り物の鍵を環境に入れても、起こした命令に渡らず、出力・保存に出ない。絶対 path も出ない', async () => {
  const dir = await tmp('aafc-cli-prov-');
  const capture = join(dir, 'capture.json');
  const command = await scriptProvider(dir, 'cap', `respond(${JSON.stringify(okBody())});`, [capture]);
  const { home } = await makeHome({ command });
  const outputs = [];
  for (const argv of [['context', 'refresh', GROUP_A], ['context', 'show', GROUP_A], ['context', 'refresh', GROUP_A, '--json'], ['context', 'show', GROUP_A, '--json'], ['context', 'show', GROUP_B], ['context', 'show', GROUP_UNKNOWN]]) {
    const r = await run(home, argv, FAKE_SECRETS);
    outputs.push(r.out, r.err);
  }
  const got = JSON.parse(await readFile(capture, 'utf8'));
  for (const name of Object.keys(FAKE_SECRETS)) assert.equal(Object.hasOwn(got.env, name), false);
  for (const name of ['AAFC_NOW', 'AAFC_TEST_MODE']) assert.equal(Object.hasOwn(got.env, name), false);
  const joined = [...outputs, await readFile(join(home, 'state/context', `${GROUP_A}.json`), 'utf8')].join('\n');
  for (const value of Object.values(FAKE_SECRETS)) assert.ok(!joined.includes(value));
  assert.ok(!outputs.join('\n').includes(home), '絶対 path が出ている');
});

test('シェルの記号の入った会話の名前でも、refresh で別の命令は走らない', async () => {
  const dir = await tmp('aafc-cli-prov-');
  const capture = join(dir, 'capture.json');
  const command = await scriptProvider(dir, 'cap', `respond(${JSON.stringify(okBody())});`, [capture]);
  const { home, store } = await makeHome({ command });
  const name = '"; touch PWNED; $(touch PWNED) `touch PWNED` #';
  const rec = await store.readJson(`state/conversations/${GROUP_A}.json`);
  await store.writeJson(`state/conversations/${GROUP_A}.json`, { ...rec, name: { value: name, fetchedAt: NOW } });
  assert.equal((await run(home, ['context', 'refresh', GROUP_A])).code, 0);
  const got = JSON.parse(await readFile(capture, 'utf8'));
  assert.equal(JSON.parse(got.raw).conversation.name, name);
  assert.deepEqual(got.argv, [capture]);
  for (const where of [home, dir, process.cwd()]) assert.equal(existsSync(join(where, 'PWNED')), false);
});

// ---- 入口(本物の process)と --help ----

test('入口 host/bin/aafc.mjs を本物の process で流しても、同じ JSON・終了コードが出る', async () => {
  const { home } = await makeHome();
  const env = { AAFC_HOME: home, AAFC_TEST_MODE: '1', AAFC_NOW: NOW, PATH: process.env.PATH ?? '' };
  const refreshed = spawnSync(process.execPath, [BIN, 'context', 'refresh', GROUP_A, '--json'], { env, encoding: 'utf8' });
  assert.equal(refreshed.status, 0, refreshed.stderr);
  assert.equal(JSON.parse(refreshed.stdout).status, 'ok');
  const shown = spawnSync(process.execPath, [BIN, 'context', 'show', GROUP_A, '--json'], { env, encoding: 'utf8' });
  assert.equal(shown.status, 0);
  assert.equal(JSON.parse(shown.stdout).text, `履歴 ${GROUP_A} 名前=${NAME_A}`);
  const refused = spawnSync(process.execPath, [BIN, 'context', 'show', GROUP_UNKNOWN, '--json'], { env, encoding: 'utf8' });
  assert.equal(refused.status, 4);
  assert.equal(JSON.parse(refused.stdout).reason, 'conversation_unknown');
  const misuse = spawnSync(process.execPath, [BIN, 'context', 'show'], { env, encoding: 'utf8' });
  assert.equal(misuse.status, 2);
  assert.ok(misuse.stderr.startsWith('使い方の誤り: usage_invalid'));
});

test('--help: 使い方を出して終了コード 0。命令の一覧に context が出る', async () => {
  const { home } = await makeHome();
  const help = await run(home, ['context', '--help']);
  assert.equal(help.code, 0);
  assert.match(help.out, /context show\|refresh <会話の ID>/);
  const all = await run(home, ['--help']);
  assert.match(all.out, /context\s+会話の文脈を見る・取り直す/);
});

// ---- 最後に: 試した断りの語と終了コードが、契約の行の中にある事 ----

test('試した終了コードと理由の語は、spec/cli.md の context の行の中だけ。契約の語の試していない物を数える', () => {
  const listedReasons = ticks(rowOf('断る理由の語'));
  const listedExits = rowOf('終了コード').split('・').map(Number);
  assert.deepEqual(listedExits, [0, 2, 3, 4]);
  for (const word of seenReasons) assert.ok(listedReasons.includes(word), `${word} は契約の語に無い`);
  for (const code of seenExits) assert.ok(listedExits.includes(code), `終了コード ${code} は契約に無い`);
  const untried = listedReasons.filter((w) => !seenReasons.has(w));
  assert.deepEqual(untried, [], '試していない語');
  assert.deepEqual([...seenExits].sort(), [0, 2, 3, 4]);
});
