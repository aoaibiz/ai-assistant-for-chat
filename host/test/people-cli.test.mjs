import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { COMMAND_NAMES, main } from '../lib/cli.mjs';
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
const ENTRY = 'node host/bin/aafc.mjs';
const BIN = fileURLToPath(new URL('../bin/aafc.mjs', import.meta.url));
const CLI_MD = readFileSync(new URL('../../spec/cli.md', import.meta.url), 'utf8');
const FAKE_SECRET = ['fake', 'bridge', 'secret', 'Q'.repeat(12)].join('_');
const FAKE_TOKEN = ['fake', 'access', 'token', 'Z'.repeat(12)].join('_');

const temps = [];
after(async () => {
  for (const dir of temps) await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
});

// この試験で出た断りの語と終了コード(最後に spec/cli.md と照らす)。
const observed = new Map();
const keysSeen = new Map();

function sink() {
  const chunks = [];
  return { write: (s) => chunks.push(String(s)), text: () => chunks.join('') };
}

async function newHome({ config = { schema: 'aafc-config/1', people: { notesCap: 5 } }, seed = true } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'aafc-people-cli-'));
  temps.push(home);
  await writeFile(join(home, '.test-home'), '');
  if (config) await writeFile(join(home, 'config.json'), JSON.stringify(config));
  await mkdir(join(home, 'secrets'));
  await writeFile(join(home, 'secrets', 'bridge-shared-secret'), `${FAKE_SECRET}\n`);
  await writeFile(join(home, 'secrets', 'channel-access-token.json'), JSON.stringify({ accessToken: FAKE_TOKEN }));
  const env = { AAFC_HOME: home, AAFC_TEST_MODE: '1', AAFC_NOW: T0 };
  const ctx = {
    home,
    config: mergeConfig({}),
    store: createStore(home),
    clock: createClock({ home, env }),
    log: { diag() {} },
    reasons,
    schema: createSchema(),
    parts: {},
    ports: {},
    secrets: {},
  };
  const people = createPeople(ctx);
  if (seed) {
    await people.observe({ type: 'group', id: G1 }, U1);
    await people.observe({ type: 'group', id: G1 }, U2);
    await people.observe({ type: 'group', id: G2 }, U1);
  }
  return { home, env, people, ctx };
}

async function run(env, argv) {
  const stdout = sink();
  const stderr = sink();
  const code = await main(argv, { stdout, stderr, env });
  const out = stdout.text();
  const err = stderr.text();
  const json = argv.includes('--json') ? JSON.parse(out.trim().split('\n').at(-1)) : null;
  if (code !== 0) {
    const word = json ? json.reason : err.split('\n')[0].split(' ')[1];
    observed.set(word, code);
  } else if (json && argv[0] === 'people' && !argv.includes('--help')) {
    keysSeen.set(argv[1], Object.keys(json).filter((k) => k !== 'ok' && k !== 'command'));
  }
  return { code, out, err, json };
}

const SET_BASE = (id, rev) => ['people', 'set', id, '--rev', String(rev), '--basis', 'provider', '--basis-conversation', G1];

function section() {
  const start = CLI_MD.indexOf('### `people`');
  const next = CLI_MD.indexOf('\n### ', start + 5);
  return CLI_MD.slice(start, next === -1 ? undefined : next);
}
function cell(label) {
  const line = section().split('\n').find((l) => l.startsWith(`| ${label} |`));
  assert.ok(line, label);
  return line.split('|')[2].trim();
}

test('一覧: 1 人 1 行(利用者の ID・状態・呼び方か -・距離感か -)。--json の鍵は people の配列', async () => {
  const { env, people } = await newHome();
  await people.set(U1, { fields: { addressAs: 'みどりさん', relationToOwner: '家族', distance: 'close' }, basis: { source: 'provider', conversationId: G1 } }, { rev: 1 });
  const human = await run(env, ['people', 'list']);
  assert.equal(human.code, 0);
  assert.deepEqual(human.out.trimEnd().split('\n'), [`${U1} profiled みどりさん close`, `${U2} seen - -`]);
  assert.equal(human.err, '');
  const json = await run(env, ['people', 'list', '--json']);
  assert.deepEqual(json.json.people[0], { userId: U1, status: 'profiled', addressAs: 'みどりさん', relationToOwner: '家族', distance: 'close', displayName: null, updatedAt: T0, rev: 2 });
  assert.deepEqual(json.json.people[1], { userId: U2, status: 'seen', addressAs: null, relationToOwner: null, distance: null, displayName: null, updatedAt: T0, rev: 1 });
  assert.equal(json.json.ok, true);
  assert.equal(json.json.command, 'people');
});

test('一覧: 状態と会話で絞る。知らない会話は conversation_unknown。人が居なければ何も出ない', async () => {
  const { env } = await newHome();
  assert.deepEqual((await run(env, ['people', 'list', '--status', 'seen', '--json'])).json.people.map((p) => p.userId), [U1, U2]);
  assert.deepEqual((await run(env, ['people', 'list', '--status', 'profiled', '--json'])).json.people, []);
  assert.deepEqual((await run(env, ['people', 'list', '--conversation', G2, '--json'])).json.people.map((p) => p.userId), [U1]);
  assert.deepEqual((await run(env, ['people', 'list', `--conversation=${G1}`, '--json'])).json.people.map((p) => p.userId), [U1, U2]);
  const empty = await run(env, ['people', 'list', '--status', 'profiled']);
  assert.equal(empty.code, 0);
  assert.equal(empty.out, '');
  const unknown = await run(env, ['people', 'list', '--conversation', `C${'9'.repeat(32)}`]);
  assert.equal(unknown.code, 4);
  assert.deepEqual(unknown.err.split('\n').slice(0, 3), ['断りました: conversation_unknown', `意味: ${reasons.describe('conversation_unknown').meaning}`, `次: ${ENTRY} allow list`]);
});

test('見る: 記録の JSON と、名簿に居る会話の数。--json の鍵は person と conversations', async () => {
  const { env } = await newHome();
  const human = await run(env, ['people', 'show', U1]);
  assert.equal(human.code, 0);
  const lines = human.out.trimEnd().split('\n');
  assert.equal(lines.at(-1), '名簿に居る会話: 2');
  assert.deepEqual(JSON.parse(lines.slice(0, -1).join('\n')), { schema: 'aafc-person/1', userId: U1, status: 'seen', updatedAt: T0, rev: 1 });
  const json = await run(env, ['people', 'show', U1, '--json']);
  assert.deepEqual(json.json.person.userId, U1);
  assert.deepEqual(json.json.conversations, [
    { conversationId: G1, present: true },
    { conversationId: G2, present: true },
  ]);
  const unknown = await run(env, ['people', 'show', U3, '--json']);
  assert.equal(unknown.code, 4);
  assert.equal(unknown.json.reason, 'person_unknown');
  assert.equal(unknown.json.next, `${ENTRY} people list`);
  assert.deepEqual(Object.keys(unknown.json), ['ok', 'command', 'reason', 'exit', 'next', 'detail']);
});

test('書く: 根拠つきで書くと profiled・版が進む。--json の鍵は userId・rev・status・fields', async () => {
  const { env } = await newHome();
  const human = await run(env, [...SET_BASE(U1, 1), '--address-as', 'みどりさん', '--distance', 'close']);
  assert.equal(human.code, 0);
  assert.equal(human.out, `書きました: ${U1}(版 2)\n`);
  const json = await run(env, [...SET_BASE(U1, 2), '--relation', '家族', '--role', '幹事', '--note', '一つ目', '--note', '二つ目', '--json']);
  assert.deepEqual(json.json, { ok: true, command: 'people', userId: U1, rev: 3, status: 'profiled', fields: ['relationToOwner', 'role', 'notes'] });
  const shown = (await run(env, ['people', 'show', U1, '--json'])).json.person;
  assert.equal(shown.addressAs, 'みどりさん');
  assert.deepEqual(shown.notes, ['一つ目', '二つ目']);
  assert.deepEqual(
    shown.basis.map((b) => [b.field, b.source, b.conversationId]),
    ['addressAs', 'distance', 'relationToOwner', 'role', 'notes'].map((f) => [f, 'provider', G1]),
  );
});

test('書く: 会話ごとの覚え書きは --conversation と --conversation-note。本人の言葉は会話の ID なしで書ける', async () => {
  const { env } = await newHome();
  const first = await run(env, ['people', 'set', U1, '--rev', '1', '--basis', 'self-said', '--conversation', G1, '--conversation-note', 'この会話の幹事', '--conversation-note', '返事は夜', '--json']);
  assert.equal(first.code, 0);
  assert.deepEqual(first.json.fields, [`perConversation.${G1}`]);
  const person = (await run(env, ['people', 'show', U1, '--json'])).json.person;
  assert.deepEqual(person.perConversation, { [G1]: { notes: ['この会話の幹事', '返事は夜'] } });
  assert.deepEqual(person.basis, [{ field: `perConversation.${G1}`, source: 'self-said', at: T0, conversationId: null }]);
});

test('書く: 記号・改行・波かっこ・長い文・先頭が - の値も 1 つの値として読む。= の形と -- の後も同じ', async () => {
  const { env } = await newHome();
  const tricky = '"引用" \'single\' \\ / { } {{x}} <tag> & % $ ; | `echo no` $(echo no)\n2 行目 🍎';
  const long = 'あ'.repeat(500);
  const ok = await run(env, [...SET_BASE(U1, 1), `--address-as=${tricky.slice(0, 40)}`, '--role', '-先頭がハイフン', '--note', tricky, '--note', long, '--json']);
  assert.equal(ok.code, 0);
  const person = (await run(env, ['people', 'show', U1, '--json'])).json.person;
  assert.equal(person.addressAs, tricky.slice(0, 40));
  assert.equal(person.role, '-先頭がハイフン');
  assert.deepEqual(person.notes, [tricky, long]);
  const afterDashes = await run(env, ['people', 'set', '--rev', '2', '--basis', 'owner-said', '--relation', '友人', '--', U1, '--json']);
  assert.equal(afterDashes.code, 2, '-- の後ろは全部 引数の位置。--json も引数の位置として数えるので、2 つ目の引数で断る');
  const dashesOnly = await run(env, ['people', 'set', '--rev', '2', '--basis', 'owner-said', '--relation', '友人', '--json', '--', U1]);
  assert.equal(dashesOnly.code, 0);
  assert.equal((await run(env, ['people', 'show', U1, '--json'])).json.person.relationToOwner, '友人');
});

test('消す: --clear は根拠が要らず、欄を空にする。消す欄の名前は --json の fields に出る', async () => {
  const { env } = await newHome();
  await run(env, [...SET_BASE(U1, 1), '--address-as', 'みどりさん', '--role', '幹事', '--note', '一つ目']);
  const cleared = await run(env, ['people', 'set', U1, '--rev', '2', '--clear', 'addressAs', '--clear', 'notes', '--json']);
  assert.deepEqual(cleared.json.fields, ['addressAs', 'notes']);
  assert.equal(cleared.json.rev, 3);
  const person = (await run(env, ['people', 'show', U1, '--json'])).json.person;
  assert.equal(person.addressAs, null);
  assert.deepEqual(person.notes, []);
  assert.equal(person.role, '幹事');
});

test('断られる例: 根拠が無い時は basis_missing(終了コード 4)。次の命令は ID と版を入れて返る', async () => {
  const { env } = await newHome();
  const noBasis = await run(env, ['people', 'set', U1, '--rev', '1', '--address-as', 'みどりさん']);
  assert.equal(noBasis.code, 4);
  assert.deepEqual(noBasis.err.split('\n').slice(0, 4), [
    '断りました: basis_missing',
    `意味: ${reasons.describe('basis_missing').meaning}`,
    '詳しく: source',
    `次: ${ENTRY} people set ${U1} --rev 1 --basis <出どころ>`,
  ]);
  const provider = await run(env, ['people', 'set', U1, '--rev', '1', '--basis', 'provider', '--role', '幹事', '--json']);
  assert.equal(provider.json.reason, 'basis_missing');
  assert.equal(provider.json.detail, 'conversationId');
  assert.equal((await run(env, ['people', 'show', U1, '--json'])).json.person.status, 'seen');
});

test('断られる例: 版が違えば rev_mismatch(終了コード 5・「版が違います:」)。次は show', async () => {
  const { env } = await newHome();
  await run(env, [...SET_BASE(U1, 1), '--role', '幹事']);
  const stale = await run(env, [...SET_BASE(U1, 1), '--role', '会計']);
  assert.equal(stale.code, 5);
  assert.equal(stale.err.split('\n')[0], '版が違います: rev_mismatch');
  assert.equal(stale.err.split('\n').at(-2), `次: ${ENTRY} people show ${U1}`);
  const json = await run(env, [...SET_BASE(U1, 7), '--role', '会計', '--json']);
  assert.deepEqual(json.json, { ok: false, command: 'people', reason: 'rev_mismatch', exit: 5, next: `${ENTRY} people show ${U1}`, detail: 'current 2' });
  assert.equal((await run(env, ['people', 'show', U1, '--json'])).json.person.role, '幹事');
});

test('断られる例: 名簿に居ない ID・知らない会話・値の形の違いは、それぞれの語で断る', async () => {
  const { env } = await newHome();
  const unknown = await run(env, [...SET_BASE(U3, 1), '--role', '幹事', '--json']);
  assert.equal(unknown.json.reason, 'person_unknown');
  assert.equal(unknown.json.exit, 4);
  const noConversation = await run(env, ['people', 'set', U1, '--rev', '1', '--basis', 'provider', '--basis-conversation', `C${'9'.repeat(32)}`, '--role', '幹事', '--json']);
  assert.equal(noConversation.json.reason, 'conversation_unknown');
  const noNoteConversation = await run(env, ['people', 'set', U1, '--rev', '1', '--basis', 'self-said', '--conversation', `C${'9'.repeat(32)}`, '--conversation-note', 'x', '--json']);
  assert.equal(noNoteConversation.json.reason, 'conversation_unknown');
  for (const extra of [['--address-as', ''], ['--address-as', '   '], ['--address-as', 'あ'.repeat(101)], ['--note', '']]) {
    const invalid = await run(env, [...SET_BASE(U1, 1), ...extra, '--json']);
    assert.equal(invalid.json.reason, 'person_invalid', extra.join(' '));
    assert.equal(invalid.code, 4);
  }
  const six = await run(env, [...SET_BASE(U1, 1), ...['a', 'b', 'c', 'd', 'e', 'f'].flatMap((n) => ['--note', n]), '--json']);
  assert.equal(six.json.reason, 'person_invalid');
  assert.equal(six.json.detail, 'notes notes_cap');
  const five = await run(env, [...SET_BASE(U1, 1), ...['a', 'b', 'c', 'd', 'e'].flatMap((n) => ['--note', n]), '--json']);
  assert.equal(five.code, 0);
});

test('断られる例: 使い方の誤りは usage_invalid(終了コード 2)で、置き場を書かない', async () => {
  const { env, home } = await newHome();
  const before = await readFile(join(home, 'state', 'people', `${U1}.json`), 'utf8');
  const bad = [
    ['people'],
    ['people', 'rename', U1],
    ['people', 'list', U1],
    ['people', 'show'],
    ['people', 'show', U1, U2],
    ['people', 'show', 'U123'],
    ['people', 'forget', G1],
    ['people', 'set', U1, '--basis', 'provider', '--role', 'x'],
    ['people', 'set', U1, '--rev', '0', '--role', 'x'],
    ['people', 'set', U1, '--rev', 'abc', '--role', 'x'],
    ['people', 'set', U1, '--rev', '-1', '--role', 'x'],
    ['people', 'set', '--rev', '1', '--role', 'x'],
    ['people', 'set', U1, '--rev', '1', '--role', 'x', '--distance', 'near'],
    ['people', 'set', U1, '--rev', '1', '--basis', 'guess', '--role', 'x'],
    ['people', 'set', U1, '--rev', '1', '--basis-conversation', 'x', '--role', 'x'],
    ['people', 'set', U1, '--rev', '1', '--conversation', G1],
    ['people', 'set', U1, '--rev', '1', '--conversation-note', 'x'],
    ['people', 'set', U1, '--rev', '1', '--conversation', 'x', '--conversation-note', 'y'],
    ['people', 'set', U1, '--rev', '1', '--clear', 'status'],
    ['people', 'set', U1, '--rev', '1', '--clear', 'perConversation'],
    ['people', 'set', U1, '--rev', '1', '--rev', '2', '--role', 'x'],
    ['people', 'set', U1, '--rev', '1', '--unknown', 'x'],
    ['people', 'list', '--rev', '1'],
    ['people', 'list', '--status', 'done'],
    ['people', 'list', '--conversation', 'x'],
    ['people', 'show', U1, '--note', 'x'],
    ['people', 'forget', U1, '--role', 'x'],
  ];
  for (const argv of bad) {
    const r = await run(env, [...argv, '--json']);
    assert.equal(r.code, 2, argv.join(' '));
    assert.equal(r.json.reason, 'usage_invalid');
    assert.equal(r.json.exit, 2);
    assert.match(r.json.next, /^node host\/bin\/aafc\.mjs /);
  }
  // 値が要る選択肢が最後に在って、値が無い形(--json を足さずに流す)。
  const dangling = await run(env, ['people', 'set', U1, '--rev', '1', '--json', '--address-as']);
  assert.equal(dangling.code, 2);
  assert.equal(dangling.json.reason, 'usage_invalid');
  const human = await run(env, ['people', 'show', 'U123']);
  assert.equal(human.err.split('\n')[0], '使い方の誤り: usage_invalid');
  assert.equal(await readFile(join(home, 'state', 'people', `${U1}.json`), 'utf8'), before);
});

test('--help: 使い方を出して 0', async () => {
  const { env } = await newHome();
  const help = await run(env, ['people', '--help']);
  assert.equal(help.code, 0);
  assert.match(help.out, /^使い方: node host\/bin\/aafc\.mjs people list/);
  const json = await run(env, ['people', 'set', '--help', '--json']);
  assert.equal(json.json.ok, true);
  assert.equal(COMMAND_NAMES.includes('people'), true);
});

test('忘れる: 消しました。もう一度は変わりません。名簿に居ない人は person_unknown。--json の鍵は userId と changed', async () => {
  const { env, home } = await newHome();
  await run(env, [...SET_BASE(U1, 1), '--note', 'FORGET-ME-NOTE']);
  const first = await run(env, ['people', 'forget', U1]);
  assert.equal(first.out, `消しました: ${U1}\n`);
  const roster = JSON.parse(await readFile(join(home, 'state', 'roster', `${G1}.json`), 'utf8'));
  assert.equal(roster.members[U1].present, true);
  const again = await run(env, ['people', 'forget', U1, '--json']);
  assert.deepEqual(again.json, { ok: true, command: 'people', userId: U1, changed: false });
  const human = await run(env, ['people', 'forget', U1]);
  assert.equal(human.out, `変わりません: ${U1}\n`);
  assert.equal((await run(env, ['people', 'show', U1, '--json'])).json.reason, 'person_unknown');
  assert.equal((await run(env, ['people', 'list', '--json'])).json.people.some((p) => p.userId === U1), false);
  assert.equal((await run(env, ['people', 'forget', U3, '--json'])).json.reason, 'person_unknown');
});

test('置き場と設定: 置き場が無ければ home_missing(3)。config.json が無くても home_missing。形の違う設定は internal_error', async () => {
  const gone = join(tmpdir(), `aafc-people-cli-none-${process.pid}`);
  const missing = await run({ AAFC_HOME: gone, AAFC_TEST_MODE: '1' }, ['people', 'list', '--json']);
  assert.equal(missing.code, 3);
  assert.equal(missing.json.reason, 'home_missing');
  assert.equal(missing.json.next, `${ENTRY} init`);
  const noConfig = await newHome({ config: null });
  const r = await run(noConfig.env, ['people', 'list', '--json']);
  assert.equal(r.code, 3);
  assert.equal(r.json.reason, 'home_missing');
  const broken = await newHome({ config: { schema: 'aafc-config/1', people: { rosterCap: 'many' } } });
  const b = await run(broken.env, ['people', 'list', '--json']);
  assert.equal(b.code, 3);
  assert.equal(b.json.reason, 'internal_error');
  assert.match(b.json.detail, /^config_invalid /);
  const bare = await newHome({ config: { schema: 'aafc-config/1' } });
  assert.equal((await run(bare.env, ['people', 'list', '--json'])).code, 0);
});

test('置き場の読み書きの失敗は store_error(3)。出力に絶対 path・鍵・token を出さない', async () => {
  const { env, home } = await newHome();
  await writeFile(join(home, 'state', 'people', `${U1}.json`), '{"schema":"aafc-person/1","userId":"x"}');
  const outputs = [];
  for (const argv of [['people', 'show', U1], ['people', 'list'], ['people', 'forget', U2], ...[['people', 'set', U1, '--rev', '1', '--role', 'x', '--basis', 'self-said']]]) {
    const r = await run(env, [...argv, '--json']);
    outputs.push(r.out, r.err);
    if (argv[2] === U1 || argv[1] === 'list') {
      assert.equal(r.code, 3, argv.join(' '));
      assert.equal(r.json.reason, 'store_error');
    }
  }
  const all = outputs.join('\n');
  assert.equal(all.includes(home), false);
  assert.equal(all.includes(FAKE_SECRET), false);
  assert.equal(all.includes(FAKE_TOKEN), false);
});

test('値を出さない: 全部の成功・失敗の出力に、鍵・token・置き場の絶対 path が無い', async () => {
  const { env, home } = await newHome();
  const outputs = [];
  for (const argv of [
    ['people', 'list'],
    ['people', 'show', U1],
    [...SET_BASE(U1, 1), '--role', '幹事', '--note', '覚え書き'],
    ['people', 'show', U1],
    [...SET_BASE(U3, 1), '--role', 'x'],
    ['people', 'forget', U1],
    ['people', 'list', '--help'],
  ]) {
    for (const flag of [[], ['--json']]) {
      const r = await run(env, [...argv, ...flag]);
      outputs.push(r.out, r.err);
    }
  }
  const all = outputs.join('\n');
  assert.equal(all.includes(home), false);
  assert.equal(all.includes(FAKE_SECRET), false);
  assert.equal(all.includes(FAKE_TOKEN), false);
});

test('同時の書き込み: 同じ版で 6 つの命令を別の process で同時に流すと、通るのは 1 つで、残りは終了コード 5', async () => {
  const { env, people, home } = await newHome();
  const runs = Array.from({ length: 6 }, (_, i) =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [BIN, ...SET_BASE(U1, 1), '--role', `役目${i}`, '--json'], {
        env: { ...process.env, ...env },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      let err = '';
      child.stdout.on('data', (d) => (out += d));
      child.stderr.on('data', (d) => (err += d));
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, out, err }));
    }),
  );
  // 常駐の観測が同じ置き場に重なって書く。
  const observing = Array.from({ length: 6 }, (_, i) => people.observe({ type: 'group', id: G1 }, `U${(i + 10).toString(16).padStart(32, '0')}`));
  const [done] = await Promise.all([Promise.all(runs), Promise.all(observing)]);
  assert.deepEqual(done.map((d) => d.code).sort(), [0, 5, 5, 5, 5, 5]);
  const winner = done.find((d) => d.code === 0);
  assert.equal(JSON.parse(winner.out).rev, 2);
  for (const loser of done.filter((d) => d.code === 5)) assert.equal(JSON.parse(loser.out).reason, 'rev_mismatch');
  const person = JSON.parse(await readFile(join(home, 'state', 'people', `${U1}.json`), 'utf8'));
  assert.equal(person.rev, 2);
  assert.match(person.role, /^役目[0-5]$/);
  assert.equal(JSON.parse(await readFile(join(home, 'state', 'roster', `${G1}.json`), 'utf8')).members[U2].present, true);
  assert.equal(Object.keys(JSON.parse(await readFile(join(home, 'state', 'roster', `${G1}.json`), 'utf8')).members).length, 8);
});

test('止まった書き手: 古い錠は外して書ける。生きている錠は store_busy(3)で、記録は変わらない', { timeout: 60000 }, async () => {
  const { env, home, ctx } = await newHome();
  const lockDir = join(home, 'state', 'locks', `people-${U1}.lock`);
  await mkdir(lockDir, { recursive: true });
  const ownerFile = join(lockDir, 'owner.json');
  await writeFile(ownerFile, JSON.stringify({ pid: 99999999, token: 'dead', at: '2030-01-01T00:00:00.000Z' }));
  const old = new Date(Date.now() - 120000);
  await utimes(ownerFile, old, old);
  assert.equal((await run(env, [...SET_BASE(U1, 1), '--role', '幹事'])).code, 0);

  const held = await ctx.store.acquireLock(`people-${U1}`);
  const busy = await run(env, ['people', 'forget', U1, '--json']);
  await held.release();
  assert.equal(busy.code, 3);
  assert.equal(busy.json.reason, 'store_busy');
  assert.equal((await run(env, ['people', 'show', U1, '--json'])).json.person.role, '幹事');
});

test('実際の入口(host/bin/aafc.mjs)から流せる', async () => {
  const { env } = await newHome();
  const result = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, 'people', 'list', '--json'], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, out }));
  });
  assert.equal(result.code, 0);
  assert.deepEqual(JSON.parse(result.out).people.map((p) => p.userId), [U1, U2]);
});

test('spec/cli.md の people と同じ: 終了コード・断る理由の語・--json の鍵', () => {
  assert.deepEqual(cell('終了コード').match(/[0-9]+/g).map(Number), [0, 2, 3, 4, 5]);
  const listed = [...cell('断る理由の語').matchAll(/`(\w+)`/g)].map((m) => m[1]);
  for (const word of ['person_unknown', 'basis_missing', 'person_invalid', 'rev_mismatch', 'conversation_unknown']) {
    assert.equal(observed.has(word), true, `${word} をこの試験で断らせた`);
  }
  for (const [word, code] of observed) {
    assert.equal(listed.includes(word), true, `${word} は spec/cli.md の people の断る理由の語に在る`);
    assert.equal(code, reasons.exitFor(word), `${word} の終了コード`);
  }
  assert.equal(observed.get('rev_mismatch'), 5);
  assert.equal(observed.get('usage_invalid'), 2);
  for (const word of listed) assert.equal(reasons.isReason(word), true, word);

  const jsonCell = cell('`--json` の鍵');
  const stripped = jsonCell.replace(/\([^()]*\)/g, '');
  const expected = {};
  for (const part of stripped.split('。')) {
    const m = /^`(\w+)`:\s*(.*)$/.exec(part.trim());
    if (m) expected[m[1]] = [...m[2].matchAll(/`(\w+)`/g)].map((k) => k[1]);
  }
  assert.deepEqual(Object.keys(expected).sort(), ['forget', 'list', 'set', 'show']);
  for (const action of ['list', 'show', 'set', 'forget']) assert.deepEqual(keysSeen.get(action), expected[action], action);
  const itemKeys = [...(/`people`\(各 ([^)]*)\)/.exec(jsonCell)?.[1] ?? '').matchAll(/`(\w+)`/g)].map((k) => k[1]);
  assert.deepEqual(itemKeys, ['userId', 'status', 'addressAs', 'relationToOwner', 'distance', 'displayName', 'updatedAt', 'rev']);
});
