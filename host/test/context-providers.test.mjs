import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { createStore } from '../lib/core/store.mjs';
import { createClock } from '../lib/core/clock.mjs';
import { createLog } from '../lib/core/log.mjs';
import { createSchema } from '../lib/core/schema.mjs';
import * as reasons from '../lib/core/reasons.mjs';
import * as hmac from '../lib/core/hmac.mjs';
import { mergeConfig } from '../lib/core/config.mjs';
import { main } from '../lib/cli.mjs';
import { createContext } from '../lib/parts/context.mjs';

const TEXT_FILE = fileURLToPath(new URL('../../templates/context-providers/text-file.mjs', import.meta.url));
const SKELETON = fileURLToPath(new URL('../../templates/context-providers/skeleton.mjs', import.meta.url));
const README = fileURLToPath(new URL('../../templates/context-providers/README.md', import.meta.url));
const GROUP_A = 'C' + 'a'.repeat(32);
const GROUP_B = 'C' + 'b'.repeat(32);
const GROUP_C = 'C' + 'c'.repeat(32);
const NOW = '2030-01-12T03:15:00.000Z';
const NAME_A = '週末の予定';
const NAME_B = '発注の連絡';
const CONTRACT = 'context-provider/1';
const schema = createSchema();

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

async function makeHome() {
  const home = await tmp('aafc-prov-');
  await writeFile(join(home, '.test-home'), '');
  await mkdir(join(home, 'history'));
  return home;
}

const requestFor = (name, extra = {}) => ({
  contract: CONTRACT, kind: 'conversation-history', conversation: { type: 'group', id: GROUP_A, name }, reason: 'join', since: null, maxChars: 4000, ...extra,
});

// 見本の命令を本物の process で流し、頼みを標準入力に書く。
function runScript(script, input, { home, env, cwd } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script], {
      cwd: cwd ?? home,
      env: env ?? { AAFC_HOME: home, PATH: process.env.PATH ?? '' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.stdin.on('error', () => {});
    child.on('close', (code) => {
      let json = null;
      try {
        json = JSON.parse(stdout);
      } catch {
        // JSON でない出力は、各試験が見つける。
      }
      resolve({ code, stdout, stderr, json });
    });
    child.stdin.end(typeof input === 'string' ? input : JSON.stringify(input));
  });
}

function assertValid(result, label = '') {
  assert.equal(result.code, 0, `${label} exit`);
  assert.equal(result.stderr, '', `${label} stderr`);
  assert.ok(result.stdout.endsWith('\n') && result.stdout.indexOf('\n') === result.stdout.length - 1, `${label} 1 行の JSON`);
  assert.ok(result.json, `${label} JSON`);
  const checked = schema.validate('context-response', result.json);
  assert.ok(checked.ok, `${label} schema ${JSON.stringify(checked.errors)}`);
  if (result.json.status === 'unavailable') {
    assert.equal(result.json.text, '');
    assert.equal(result.json.matchedBy, 'none');
    assert.ok(['no_match', 'ambiguous', 'not_configured', 'error'].includes(result.json.reasonCode), label);
  } else {
    assert.equal(result.json.matchedBy, 'name-exact');
  }
}

async function put(home, file, content) {
  await writeFile(join(home, 'history', file), content);
}

test('読み込んだ見本の命令の場所と sha256 を出す(壊した写しを読んだかを照らすため)', (t) => {
  for (const path of [TEXT_FILE, SKELETON, fileURLToPath(new URL('../lib/parts/context.mjs', import.meta.url))]) {
    t.diagnostic(`loaded ${path} sha256=${createHash('sha256').update(readFileSync(path)).digest('hex')}`);
    assert.ok(existsSync(path));
  }
});

// ---- text-file: 通る例 ----

test('text-file: 会話の名前と同じ名前の文書を読み、末尾を返す(契約の欄・name-exact・出どころ text-file)', async () => {
  const home = await makeHome();
  await put(home, `${NAME_A}.txt`, 'みどり: 日曜は何時にしますか\n佐藤: 午後でお願いします\n');
  const r = await runScript(TEXT_FILE, requestFor(NAME_A), { home });
  assertValid(r);
  assert.equal(r.json.status, 'ok');
  assert.equal(r.json.matchedBy, 'name-exact');
  assert.equal(r.json.source, 'text-file');
  assert.equal(r.json.contract, CONTRACT);
  assert.equal(r.json.text, 'みどり: 日曜は何時にしますか\n佐藤: 午後でお願いします\n');
  assert.match(r.json.fetchedAt, /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,3})?Z$/);
  assert.equal(Object.hasOwn(r.json, 'reasonCode'), false);
});

test('text-file: 記号・改行・波かっこ・絵文字・長い 1 行の入った文書が、そのまま返る', async () => {
  const home = await makeHome();
  const body = `記号 "引用" 'single' \\ / { } {{x}} <tag> & % $ 改行\n2 行目\t🍎👨‍👩‍👧 終わり\n${'長い行 '.repeat(2000)}`;
  await put(home, `${NAME_A}.txt`, body);
  const r = await runScript(TEXT_FILE, requestFor(NAME_A, { maxChars: 100000 }), { home });
  assertValid(r);
  assert.equal(r.json.text, body);
});

test('text-file: 改行は CRLF・CR も LF にそろえ、先頭の BOM は外す。空の文書は ok で本文が空', async () => {
  const home = await makeHome();
  await put(home, 'crlf.txt', '\ufeffA\r\nB\rC\n');
  const r = await runScript(TEXT_FILE, requestFor('crlf'), { home });
  assertValid(r);
  assert.equal(r.json.text, 'A\nB\nC\n');
  await put(home, 'empty.txt', '');
  const e = await runScript(TEXT_FILE, requestFor('empty'), { home });
  assertValid(e);
  assert.deepEqual([e.json.status, e.json.text], ['ok', '']);
});

test('text-file: 置き場の中の別の置き場への symlink(history 自体)は辿れる', async () => {
  const home = await makeHome();
  await rm(join(home, 'history'), { recursive: true });
  await mkdir(join(home, 'real-history'));
  try {
    await symlink(join(home, 'real-history'), join(home, 'history'));
  } catch {
    return;
  }
  await writeFile(join(home, 'real-history', `${NAME_A}.txt`), '本物の置き場の文書');
  const r = await runScript(TEXT_FILE, requestFor(NAME_A), { home });
  assertValid(r);
  assert.equal(r.json.text, '本物の置き場の文書');
});

test('text-file: AAFC_HOME が無ければ cwd(置き場)を使う', async () => {
  const home = await makeHome();
  await put(home, `${NAME_A}.txt`, 'cwd の文書');
  const r = await runScript(TEXT_FILE, requestFor(NAME_A), { home, env: { PATH: process.env.PATH ?? '' } });
  assertValid(r);
  assert.equal(r.json.text, 'cwd の文書');
});

// ---- text-file: 完全一致だけ ----

test('text-file: 完全一致だけ拾う(前後に字が付いた名前・大文字小文字の違い・拡張子付きは no_match)', async () => {
  const home = await makeHome();
  await put(home, `${NAME_A}.txt`, 'A');
  await put(home, 'Family.txt', 'F');
  await put(home, `前${NAME_A}.txt`, 'prefix');
  await put(home, `${NAME_A}後.txt`, 'suffix');
  await put(home, `${NAME_A}.txt.bak`, 'backup');
  const misses = [
    `${NAME_A}2`, '週末', '予定', ` ${NAME_A}`, `${NAME_A} `, `${NAME_A}.txt`, `${NAME_A}\u3000`, 'family', 'FAMILY', 'Family ', 'amily', 'Family.', '前', '',
  ];
  for (const name of misses) {
    const r = await runScript(TEXT_FILE, requestFor(name), { home });
    assertValid(r, JSON.stringify(name));
    assert.deepEqual([r.json.status, r.json.reasonCode], ['unavailable', 'no_match'], JSON.stringify(name));
  }
  for (const [name, text] of [[NAME_A, 'A'], ['Family', 'F'], [`前${NAME_A}`, 'prefix'], [`${NAME_A}後`, 'suffix']]) {
    const r = await runScript(TEXT_FILE, requestFor(name), { home });
    assertValid(r, name);
    assert.equal(r.json.text, text);
  }
});

test('text-file: 名前が無い(null・数・空)会話は no_match。名前の無い 1 対 1 の会話も同じ', async () => {
  const home = await makeHome();
  await put(home, '.txt', 'hidden');
  await put(home, 'null.txt', 'x');
  for (const name of [null, 123, '', undefined, {}, ['a']]) {
    const r = await runScript(TEXT_FILE, requestFor(name), { home });
    assertValid(r, JSON.stringify(name));
    assert.equal(r.json.reasonCode, 'no_match');
  }
});

test('text-file: 字の組み立てだけが違う同じ名前(濁点を 1 字・2 字)は、片方だけなら一致し、両方在れば ambiguous', async () => {
  const home = await makeHome();
  const nfc = 'がっこう';
  const nfd = nfc.normalize('NFD');
  assert.notEqual(nfc, nfd);
  await put(home, `${nfd}.txt`, 'NFD の文書');
  const one = await runScript(TEXT_FILE, requestFor(nfc), { home });
  assertValid(one);
  assert.equal(one.json.text, 'NFD の文書');
  await put(home, `${nfc}.txt`, 'NFC の文書');
  if ((await readdir(join(home, 'history'))).length < 2) return;
  const both = await runScript(TEXT_FILE, requestFor(nfc), { home });
  assertValid(both);
  assert.deepEqual([both.json.status, both.json.reasonCode, both.json.text], ['unavailable', 'ambiguous', '']);
});

// ---- text-file: 置き場の外を読まない ----

test('text-file: 置き場の外の文書を読まない(区切り・..・絶対 path・制御文字の入った名前は no_match)', async () => {
  const home = await makeHome();
  const marker = '置き場の外の秘密の文書-' + 'Q7'.repeat(8);
  await writeFile(join(home, 'secret.txt'), marker);
  await mkdir(join(home, 'outside'));
  await writeFile(join(home, 'outside', 'secret.txt'), marker);
  await mkdir(join(home, 'history', 'sub'));
  await writeFile(join(home, 'history', 'sub', 'inner.txt'), marker);
  await put(home, 'a..b.txt', marker);
  const names = [
    '../secret', '..', '../outside/secret', '../history/../secret', 'sub/inner', 'sub\\inner', ['', 'etc', 'passwd'].join('/'), ['C:', 'Windows', 'win'].join('\\'),
    '..\\secret', 'a..b', './x', [home, 'secret'].join('/'), '.\\x', 'a/../../secret', 'secret/', '/secret', '\\secret', 'a\u0000b', 'a\nb', 'x\u007f',
    '....//secret', '%2e%2e/secret',
  ];
  for (const name of names) {
    const r = await runScript(TEXT_FILE, requestFor(name), { home });
    assertValid(r, JSON.stringify(name));
    assert.equal(r.json.reasonCode, 'no_match', JSON.stringify(name));
    assert.ok(!r.stdout.includes(marker), `${JSON.stringify(name)} で置き場の外の文書が出た`);
  }
});

test('text-file: 置き場の中の symlink は辿らない(外の文書を指していても、中の文書を指していても no_match)', async () => {
  const home = await makeHome();
  const marker = '外の文書-' + 'Z3'.repeat(8);
  await mkdir(join(home, 'outside'));
  await writeFile(join(home, 'outside', 'secret.txt'), marker);
  await put(home, 'inside.txt', '中の文書');
  try {
    await symlink(join(home, 'outside', 'secret.txt'), join(home, 'history', 'out-link.txt'));
    await symlink('inside.txt', join(home, 'history', 'in-link.txt'));
  } catch {
    return;
  }
  for (const name of ['out-link', 'in-link']) {
    const r = await runScript(TEXT_FILE, requestFor(name), { home });
    assertValid(r, name);
    assert.equal(r.json.reasonCode, 'no_match', name);
    assert.ok(!r.stdout.includes(marker) && !r.stdout.includes('中の文書'));
  }
  assert.equal((await runScript(TEXT_FILE, requestFor('inside'), { home })).json.text, '中の文書');
});

test('text-file: 名前の文書が dir・見つからない時は no_match。置き場が無ければ not_configured・置き場がファイルなら error', async () => {
  const home = await makeHome();
  await mkdir(join(home, 'history', 'dirdoc.txt'));
  const d = await runScript(TEXT_FILE, requestFor('dirdoc'), { home });
  assertValid(d);
  assert.equal(d.json.reasonCode, 'no_match');
  const none = await tmp('aafc-prov-');
  const n = await runScript(TEXT_FILE, requestFor(NAME_A), { home: none });
  assertValid(n);
  assert.deepEqual([n.json.status, n.json.reasonCode], ['unavailable', 'not_configured']);
  const asFile = await tmp('aafc-prov-');
  await writeFile(join(asFile, 'history'), 'ファイル');
  const f = await runScript(TEXT_FILE, requestFor(NAME_A), { home: asFile });
  assertValid(f);
  assert.equal(f.json.reasonCode, 'error');
});

// ---- text-file: 大きい文書は maxChars で末尾から ----

test('text-file: 大きい文書は maxChars の字数で末尾から返す(対の字を割らない)', async () => {
  const home = await makeHome();
  const body = 'あ'.repeat(5000) + '🍎'.repeat(3) + 'い';
  await put(home, `${NAME_A}.txt`, body);
  const all = Array.from(body);
  for (const n of [1, 2, 3, 4, 5, 6, 7, 50, 4999, 5000, 5004, 5005, 100000]) {
    const r = await runScript(TEXT_FILE, requestFor(NAME_A, { maxChars: n }), { home });
    assertValid(r, `n=${n}`);
    assert.equal(r.json.text, all.slice(-n).join(''), `n=${n}`);
    assert.ok(!/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(r.json.text), `n=${n} 対の字が割れた`);
  }
  const zero = await runScript(TEXT_FILE, requestFor(NAME_A, { maxChars: 0 }), { home });
  assertValid(zero);
  assert.deepEqual([zero.json.status, zero.json.text], ['ok', '']);
});

test('text-file: 読む量は末尾だけ(20 MB の文書でも 2 秒以内)・行頭が欠けても字は割れない', async () => {
  const home = await makeHome();
  const head = Buffer.alloc(20 * 1024 * 1024, 'あ'.repeat(3));
  await put(home, `${NAME_A}.txt`, Buffer.concat([head.subarray(0, head.length - (head.length % 3)), Buffer.from('終わりの 1 行\n')]));
  const started = Date.now();
  for (const n of [50, 51, 1000]) {
    const r = await runScript(TEXT_FILE, requestFor(NAME_A, { maxChars: n }), { home });
    assertValid(r, `n=${n}`);
    assert.equal(Array.from(r.json.text).length, n);
    assert.ok(r.json.text.endsWith('終わりの 1 行\n'));
    assert.ok(!r.json.text.includes('\ufffd'));
  }
  assert.ok(Date.now() - started < 6000);
}, { timeout: 30000 });

test('text-file: UTF-8 でない文書は error(文字化けの本文を返さない)', async () => {
  const home = await makeHome();
  await put(home, 'sjis.txt', Buffer.from([0x82, 0xa0, 0x82, 0xa2, 0x0a]));
  const r = await runScript(TEXT_FILE, requestFor('sjis'), { home });
  assertValid(r);
  assert.deepEqual([r.json.status, r.json.reasonCode, r.json.text], ['unavailable', 'error', '']);
});

// ---- 見本の命令: 頼みの形 ----

test('見本の命令: 頼みが読めない・contract や kind が違う・maxChars が不正なら error(落ちず、1 行の JSON を返す)', async () => {
  const home = await makeHome();
  await put(home, `${NAME_A}.txt`, 'x');
  const good = requestFor(NAME_A);
  const bads = [
    '', 'not json', '[]', '42', 'null', '{',
    { ...good, contract: 'context-provider/2' }, { ...good, contract: undefined }, { ...good, kind: 'other' }, { ...good, kind: undefined },
    { ...good, maxChars: -1 }, { ...good, maxChars: 1.5 }, { ...good, maxChars: '100' }, { ...good, maxChars: undefined }, { ...good, maxChars: 16777217 },
  ];
  for (const script of [TEXT_FILE, SKELETON]) {
    for (const bad of bads) {
      if (script === SKELETON && typeof bad === 'object' && bad.maxChars !== good.maxChars) continue;
      const r = await runScript(script, bad, { home });
      assertValid(r, `${script.endsWith('skeleton.mjs') ? 'skeleton' : 'text-file'} ${JSON.stringify(bad)}`);
      assert.deepEqual([r.json.status, r.json.reasonCode], ['unavailable', 'error'], JSON.stringify(bad));
    }
  }
});

test('見本の命令: 返りに会話の名前や ID を写さない', async () => {
  const home = await makeHome();
  const name = '写してはいけない名前-' + 'N5'.repeat(4);
  for (const script of [TEXT_FILE, SKELETON]) {
    const r = await runScript(script, requestFor(name), { home });
    assertValid(r);
    assert.ok(!r.stdout.includes(name) && !r.stdout.includes(GROUP_A));
  }
});

// ---- skeleton ----

test('skeleton: 契約どおりに not_configured を返すだけ(終了コード 0・出どころ null・schema に合う)', async () => {
  const home = await makeHome();
  const r = await runScript(SKELETON, requestFor(NAME_A), { home });
  assertValid(r);
  assert.deepEqual(r.json, { contract: CONTRACT, status: 'unavailable', matchedBy: 'none', source: null, fetchedAt: null, text: '', reasonCode: 'not_configured' });
  for (const reason of ['join', 'refresh', 'question']) {
    assert.equal((await runScript(SKELETON, requestFor(NAME_A, { reason }), { home })).json.reasonCode, 'not_configured');
  }
});

// ---- 部品と見本を本物の process でつなぐ ----

async function realPart(home, command, context = {}) {
  const store = createStore(home);
  const clockEnv = { AAFC_TEST_MODE: '1', AAFC_NOW: NOW };
  const clock = createClock({ home, env: clockEnv });
  const stderr = sink();
  const log = createLog({ store, clock, schema, stderr, home });
  const config = mergeConfig({ context: { command, ...context } });
  const ctx = { home, config, store, clock, log, reasons, schema, hmac, ports: { spawnImpl: spawn }, env: { PATH: process.env.PATH ?? '' } };
  return { part: createContext(ctx), store, stderr, clockEnv };
}

test('つなぐ: 部品が text-file を起こし、会話ごとに自分の文書だけを置く(A の文書は B に出ない)', async () => {
  const home = await makeHome();
  const markerA = 'みどりさんの予定-' + 'A1'.repeat(6);
  const markerB = '佐藤さんの発注-' + 'Q7'.repeat(6);
  await put(home, `${NAME_A}.txt`, `${markerA}\n`);
  await put(home, `${NAME_B}.txt`, `${markerB}\n`);
  const { part, store } = await realPart(home, [process.execPath, TEXT_FILE]);
  const results = await Promise.all([
    part.fetchFor({ type: 'group', id: GROUP_A, name: NAME_A }, 'join'),
    part.fetchFor({ type: 'group', id: GROUP_B, name: NAME_B }, 'join'),
    part.fetchFor({ type: 'group', id: GROUP_C, name: '文書の無い会話' }, 'join'),
  ]);
  assert.deepEqual(results.map((r) => [r.status, r.outcome]), [['ok', null], ['ok', null], ['unavailable', 'context_unavailable']]);
  assert.equal(await part.excerptFor(GROUP_A), `${markerA}\n`);
  assert.equal(await part.excerptFor(GROUP_B), `${markerB}\n`);
  assert.equal(await part.excerptFor(GROUP_C), null);
  assert.ok(!JSON.stringify(await part.get(GROUP_B)).includes(markerA));
  assert.ok(!JSON.stringify(await part.get(GROUP_A)).includes(markerB));
  assert.equal((await part.get(GROUP_C)).reasonCode, 'no_match');
  const rows = (await store.readJsonl('state/log/events-2030-01.jsonl')).rows;
  assert.deepEqual(rows.map((r) => [r.conversationId, r.outcome]), [[GROUP_C, 'context_unavailable']]);
});

test('つなぐ: 会話の名前を取り違えた(同じ名前の別の文書・別の会話の名前)時も、名前の文書だけが出る', async () => {
  const home = await makeHome();
  await put(home, `${NAME_A}.txt`, 'A の履歴');
  await put(home, `${NAME_B}.txt`, 'B の履歴');
  const { part } = await realPart(home, [process.execPath, TEXT_FILE]);
  await part.fetchFor({ type: 'group', id: GROUP_A, name: NAME_A }, 'join');
  await part.fetchFor({ type: 'group', id: GROUP_B, name: null }, 'join');
  assert.equal(await part.excerptFor(GROUP_A), 'A の履歴');
  assert.equal(await part.excerptFor(GROUP_B), null);
});

test('つなぐ: シェルの記号の入った会話の名前でも、別の命令は走らず、置き場の外も読まない', async () => {
  const home = await makeHome();
  await writeFile(join(home, 'secret.txt'), '外の文書');
  const { part } = await realPart(home, [process.execPath, TEXT_FILE]);
  for (const name of ['; touch PWNED #', '$(touch PWNED)', '`touch PWNED`', 'a && touch PWNED', '../secret', '..', 'x | touch PWNED']) {
    const r = await part.fetchFor({ type: 'group', id: GROUP_A, name }, 'question');
    assert.deepEqual([r.status, r.outcome], ['unavailable', 'context_unavailable'], name);
    assert.equal(await part.excerptFor(GROUP_A), null);
    for (const where of [home, join(home, 'history'), process.cwd()]) assert.equal(existsSync(join(where, 'PWNED')), false);
  }
});

test('つなぐ: 部品が頼む maxChars(maxBytes の 8 分の 1)に従って大きい文書の末尾だけが保存される', async () => {
  const home = await makeHome();
  const body = `${'あ'.repeat(600000)}終わり`;
  await put(home, `${NAME_A}.txt`, body);
  const { part } = await realPart(home, [process.execPath, TEXT_FILE], { excerptChars: 20 });
  assert.equal((await part.fetchFor({ type: 'group', id: GROUP_A, name: NAME_A }, 'refresh')).status, 'ok');
  const saved = await part.get(GROUP_A);
  assert.equal(Array.from(saved.text).length, Math.floor(1048576 / 8));
  assert.ok(saved.text.endsWith('終わり'));
  assert.equal(await part.excerptFor(GROUP_A), `${'あ'.repeat(17)}終わり`);
});

test('つなぐ: skeleton を起こすと not_configured の unavailable になり、質問は文脈なしで進める', async () => {
  const home = await makeHome();
  const { part } = await realPart(home, [process.execPath, SKELETON]);
  assert.deepEqual(await part.fetchFor({ type: 'group', id: GROUP_A, name: NAME_A }, 'join'), { status: 'unavailable', outcome: 'context_unavailable', savedAt: NOW });
  assert.equal((await part.get(GROUP_A)).reasonCode, 'not_configured');
  assert.equal(await part.excerptFor(GROUP_A), null);
});

test('つなぐ: 命令 context refresh と show が、同梱の text-file で通る(人向けの出力・--json)', async () => {
  const home = await makeHome();
  const store = createStore(home);
  const doc = 'みどり: 日曜でいいですか\n佐藤: はい\n';
  await put(home, `${NAME_A}.txt`, doc);
  await store.writeJson(`state/conversations/${GROUP_A}.json`, {
    schema: 'aafc-conversation/1', id: GROUP_A, type: 'group', status: 'active', joinedAt: NOW, registeredAt: NOW, registeredBy: 'join-owner-present',
    speechStyle: 'formal', name: { value: NAME_A, fetchedAt: NOW }, context: { status: 'none', at: null },
  });
  await writeFile(join(home, 'config.json'), JSON.stringify({ schema: 'aafc-config/1', context: { command: [process.execPath, TEXT_FILE] } }));
  const env = { AAFC_HOME: home, AAFC_TEST_MODE: '1', AAFC_NOW: NOW, PATH: process.env.PATH ?? '' };
  const run = async (argv) => {
    const out = sink();
    const err = sink();
    const code = await main(argv, { stdout: out, stderr: err, env });
    return { code, out: out.text(), err: err.text() };
  };
  const refreshed = await run(['context', 'refresh', GROUP_A, '--json']);
  assert.equal(refreshed.code, 0, refreshed.err);
  const data = JSON.parse(refreshed.out);
  assert.deepEqual([data.status, data.matchedBy, data.source, data.reasonCode, data.outcome, data.textChars], ['ok', 'name-exact', 'text-file', null, null, Array.from(doc).length]);
  const shown = await run(['context', 'show', GROUP_A]);
  assert.equal(shown.code, 0);
  assert.ok(shown.out.startsWith('状態: ok\n対応: name-exact\n取った時刻: '));
  assert.ok(shown.out.endsWith(`\n字数: ${Array.from(doc).length}\n\n${doc}\n`));
  assert.deepEqual((await store.readJson(`state/conversations/${GROUP_A}.json`)).context, { status: 'ok', at: NOW });
});

// ---- README ----

test('README: 同梱の 2 本と置き場の名前・命令の形(node host/bin/aafc.mjs)が書いてあり、絶対 path が無い', () => {
  const text = readFileSync(README, 'utf8');
  for (const piece of ['text-file.mjs', 'skeleton.mjs', 'history/', 'node host/bin/aafc.mjs context refresh', 'node host/bin/aafc.mjs context show', '../../spec/context-provider.md']) {
    assert.ok(text.includes(piece), `${piece} が README に無い`);
  }
  assert.ok(existsSync(fileURLToPath(new URL('../../spec/context-provider.md', import.meta.url))));
  assert.ok(!/(^|[\s`(])\/(home|Users|tmp|etc|var)\//.test(text), '絶対 path が在る');
});
