import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../lib/cli.mjs';
import { createStore } from '../lib/core/store.mjs';
import { createClock } from '../lib/core/clock.mjs';
import { createLog } from '../lib/core/log.mjs';
import { createSchema } from '../lib/core/schema.mjs';
import { mergeConfig } from '../lib/core/config.mjs';
import * as reasons from '../lib/core/reasons.mjs';
import * as hmac from '../lib/core/hmac.mjs';
import { createAccess } from '../lib/parts/access.mjs';

const START = '2030-01-12T03:15:00Z';
const CLI_MD = readFileSync(new URL('../../spec/cli.md', import.meta.url), 'utf8');
const REASONS = JSON.parse(readFileSync(new URL('../../spec/reasons.json', import.meta.url), 'utf8')).reasons;
const meaningOf = (word) => REASONS.find((r) => r.word === word).meaning;
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const U = (c) => `U${c.repeat(32)}`;
const G = (c) => `C${c.repeat(32)}`;
const R = (c) => `R${c.repeat(32)}`;
const OWNER = U('a');
const FRIEND = U('d');
const GROUP = G('1');
const ROOM = R('2');
const NEXT_ALLOW = 'node host/bin/aafc.mjs allow --help';
const cleanup = [];

after(async () => {
  await Promise.all(cleanup.map((dir) => rm(dir, { recursive: true, force: true })));
});

function sink() {
  const chunks = [];
  return { write: (s) => chunks.push(String(s)), text: () => chunks.join('') };
}

async function makeHome() {
  const home = await mkdtemp(join(tmpdir(), 'aafc-la3-cmd-'));
  cleanup.push(home);
  await writeFile(join(home, '.test-home'), '');
  return home;
}

async function aafc(home, argv, env = {}) {
  const stdout = sink();
  const stderr = sink();
  const code = await main(argv, { stdout, stderr, env: { AAFC_HOME: home, AAFC_TEST_MODE: '1', AAFC_NOW: START, ...env } });
  return { code, out: stdout.text(), err: stderr.text() };
}

function accessOn(home) {
  const clock = createClock({ home, env: { AAFC_TEST_MODE: '1', AAFC_NOW: START } });
  const store = createStore(home);
  const schema = createSchema();
  const log = createLog({ store, clock, schema, stderr: sink(), home });
  const ctx = { home, config: mergeConfig({}), store, clock, log, reasons, schema, hmac, ports: {}, parts: {}, secrets: {} };
  return createAccess(ctx);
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

const json = (run) => JSON.parse(run.out.trim());

// ---- pair ----

test('pair: 人向けの出力は 4 行(コード・役・期限・案内)で、標準エラーは空・終了 0', async () => {
  const home = await makeHome();
  const run = await aafc(home, ['pair']);
  assert.equal(run.code, 0);
  assert.equal(run.err, '');
  const lines = run.out.split('\n');
  assert.equal(lines.pop(), '');
  assert.equal(lines.length, 4);
  assert.match(lines[0], new RegExp(`^コード: [${ALPHABET}]{4}-[${ALPHABET}]{4}$`));
  assert.equal(lines[1], '役: owner');
  assert.equal(lines[2], '期限: 2030-01-12T03:30:00.000Z');
  assert.equal(lines[3], 'LINE で公式アカウントとの 1 対 1 のトークに、このコードを送ってください');
  assert.ok(CLI_MD.includes('`コード: ABCD-EFGH`(4 字ずつ)・`役: owner|user`・`期限: <ISO 8601>`'));
});

test('pair --json: 鍵は ok・command・code・display・role・expiresAt・attemptsLeft だけ', async () => {
  const home = await makeHome();
  const run = await aafc(home, ['pair', '--json']);
  assert.equal(run.code, 0);
  assert.equal(run.err, '');
  const data = json(run);
  assert.deepEqual(Object.keys(data), ['ok', 'command', 'code', 'display', 'role', 'expiresAt', 'attemptsLeft']);
  assert.equal(data.ok, true);
  assert.equal(data.command, 'pair');
  assert.match(data.code, new RegExp(`^[${ALPHABET}]{8}$`));
  assert.equal(data.display, `${data.code.slice(0, 4)}-${data.code.slice(4)}`);
  assert.equal(data.role, 'owner');
  assert.equal(data.expiresAt, '2030-01-12T03:30:00.000Z');
  assert.equal(data.attemptsLeft, 5);
  for (const key of ['code', 'display', 'role', 'expiresAt', 'attemptsLeft']) assert.ok(CLI_MD.includes(`\`${key}\``), key);
});

test('pair: 置き場に書くのは塩と sha256 だけ(コードも表示形も、どのファイルにも無い)。前のコードは無効になる', async () => {
  const home = await makeHome();
  const first = json(await aafc(home, ['pair', '--json']));
  const saved = JSON.parse(await readFile(join(home, 'state/pairing.json'), 'utf8'));
  assert.deepEqual(Object.keys(saved).sort(), ['attemptsLeft', 'codeHash', 'createdAt', 'expiresAt', 'role', 'salt', 'schema']);
  assert.equal(saved.codeHash, hmac.sha256Hex(saved.salt + first.code));
  assert.deepEqual(await filesContaining(home, first.code), []);
  assert.deepEqual(await filesContaining(home, first.display), []);
  const second = json(await aafc(home, ['pair', '--json']));
  assert.notEqual(first.code, second.code);
  const access = accessOn(home);
  assert.equal((await access.tryPair(FRIEND, first.display)).outcome, 'pairing_wrong_code');
  assert.equal((await access.tryPair(FRIEND, second.display)).outcome, 'pairing_ok');
});

test('pair: 役の既定は、持ち主が未登録なら owner・登録済みなら user。--role で選べる', async () => {
  const home = await makeHome();
  const access = accessOn(home);
  const owner = json(await aafc(home, ['pair', '--json']));
  assert.equal(owner.role, 'owner');
  assert.equal((await access.tryPair(OWNER, owner.display)).outcome, 'pairing_ok');
  assert.equal(json(await aafc(home, ['pair', '--json'])).role, 'user');
  assert.equal(json(await aafc(home, ['pair', '--role', 'user', '--json'])).role, 'user');
  assert.match((await aafc(home, ['pair', '--role', 'user'])).out, /^コード: [A-Z0-9]{4}-[A-Z0-9]{4}\n役: user\n/);
  const fresh = await makeHome();
  assert.equal(json(await aafc(fresh, ['pair', '--role', 'user', '--json'])).role, 'user');
  assert.equal(json(await aafc(fresh, ['pair', '--role', 'owner', '--json'])).role, 'owner');
});

test('断られる: 持ち主が登録済みで --role owner なら pairing_owner_exists(終了 4・次は --role user)。人向けと --json の両方', async () => {
  const home = await makeHome();
  const access = accessOn(home);
  const owner = json(await aafc(home, ['pair', '--json']));
  await access.tryPair(OWNER, owner.display);
  const before = await readFile(join(home, 'state/pairing.json'), 'utf8').catch(() => null);
  const human = await aafc(home, ['pair', '--role', 'owner']);
  assert.equal(human.code, 4);
  assert.equal(human.out, '');
  const lines = human.err.trimEnd().split('\n');
  assert.equal(lines[0], '断りました: pairing_owner_exists');
  assert.equal(lines[1], `意味: ${meaningOf('pairing_owner_exists')}`);
  assert.ok(lines.includes('次: node host/bin/aafc.mjs pair --role user'));
  const machine = await aafc(home, ['pair', '--role', 'owner', '--json']);
  assert.equal(machine.code, 4);
  assert.deepEqual(json(machine), { ok: false, command: 'pair', reason: 'pairing_owner_exists', exit: 4, next: 'node host/bin/aafc.mjs pair --role user', detail: 'owner set' });
  assert.equal(await readFile(join(home, 'state/pairing.json'), 'utf8').catch(() => null), before);
  assert.ok(CLI_MD.includes('`pairing_owner_exists`: `node host/bin/aafc.mjs pair --role user`'));
});

test('断られる: 役の値が違う・余分な引数・知らない欄は usage_invalid(終了 2)で、何も書かない', async () => {
  const home = await makeHome();
  for (const argv of [['pair', '--role', 'admin'], ['pair', '--role'], ['pair', 'extra'], ['pair', '--nope'], ['pair', '--role', 'owner', '--role', 'user']]) {
    const run = await aafc(home, argv);
    assert.equal(run.code, 2, argv.join(' '));
    assert.match(run.err, /^使い方の誤り: usage_invalid\n/);
  }
  const machine = await aafc(home, ['pair', '--role', 'admin', '--json']);
  assert.equal(json(machine).reason, 'usage_invalid');
  assert.equal(json(machine).exit, 2);
  assert.equal(await readFile(join(home, 'state/pairing.json'), 'utf8').catch(() => null), null);
});

test('断られる: 置き場が無ければ home_missing(終了 3)・置き場の読み書きが失敗すれば store_error(終了 3)', async () => {
  const home = await makeHome();
  const missing = join(home, 'no-such-dir');
  const gone = await aafc(missing, ['pair']);
  assert.equal(gone.code, 3);
  assert.match(gone.err, /^届きません: home_missing\n/);
  assert.deepEqual(json(await aafc(missing, ['pair', '--json'])).reason, 'home_missing');
  assert.equal(json(await aafc(missing, ['allow', 'list', '--json'])).reason, 'home_missing');
  await writeFile(join(home, 'state'), 'ファイルが置き場の道をふさぐ');
  const blocked = await aafc(home, ['pair', '--json']);
  assert.equal(blocked.code, 3);
  assert.equal(json(blocked).reason, 'store_error');
  assert.equal(blocked.err, '');
});

test('断られる: access.json の形が壊れていれば store_error(上書きしない)で、コードも出さない', async () => {
  const home = await makeHome();
  await mkdir(join(home, 'state'), { recursive: true });
  const broken = JSON.stringify({ schema: 'aafc.access.v1', rev: 'x', owner: 5, users: 'no' });
  await writeFile(join(home, 'state/access.json'), broken);
  const run = await aafc(home, ['pair', '--json']);
  assert.equal(run.code, 3);
  assert.equal(json(run).reason, 'store_error');
  assert.equal(await readFile(join(home, 'state/access.json'), 'utf8'), broken);
  assert.equal(await readFile(join(home, 'state/pairing.json'), 'utf8').catch(() => null), null);
});

test('pair: 同時に何度 流しても、置き場には最後の 1 つぶんだけが残り、読める形のまま', async () => {
  const home = await makeHome();
  const runs = await Promise.all(Array.from({ length: 8 }, () => aafc(home, ['pair', '--json'])));
  assert.ok(runs.every((r) => r.code === 0));
  const codes = runs.map((r) => json(r).code);
  assert.equal(new Set(codes).size, 8);
  const saved = JSON.parse(await readFile(join(home, 'state/pairing.json'), 'utf8'));
  const matching = codes.filter((code) => saved.codeHash === hmac.sha256Hex(saved.salt + code));
  assert.equal(matching.length, 1);
});

test('pair・allow: config.json が壊れていても動く(設定を読まない)', async () => {
  const home = await makeHome();
  await writeFile(join(home, 'config.json'), '{ 壊れた');
  const run = await aafc(home, ['pair', '--json']);
  assert.equal(run.code, 0);
  assert.equal(json(run).role, 'owner');
  const listed = await aafc(home, ['allow', 'list', '--json']);
  assert.equal(listed.code, 0);
  assert.equal(json(listed).rev, 0);
});

// ---- allow ----

test('allow list: 何も無い時は「持ち主: 未登録」の 1 行・--json は rev 0 と空の配列', async () => {
  const home = await makeHome();
  const human = await aafc(home, ['allow', 'list']);
  assert.equal(human.code, 0);
  assert.equal(human.out, '持ち主: 未登録\n');
  assert.equal(human.err, '');
  const machine = json(await aafc(home, ['allow', 'list', '--json']));
  assert.deepEqual(Object.keys(machine), ['ok', 'command', 'rev', 'owner', 'users', 'groups', 'rooms', 'candidates']);
  assert.deepEqual(machine, { ok: true, command: 'allow', rev: 0, owner: null, users: [], groups: [], rooms: [], candidates: [] });
  assert.equal((await aafc(home, ['allow'])).code, 2);
});

test('allow add・list・remove の通し(人向け): 足しました → 変わりません → 外しました → 変わりません', async () => {
  const home = await makeHome();
  for (const [kind, id] of [['user', FRIEND], ['group', GROUP], ['room', ROOM]]) {
    const added = await aafc(home, ['allow', 'add', kind, id]);
    assert.deepEqual([added.code, added.out, added.err], [0, `足しました: ${kind} ${id}\n`, '']);
    const again = await aafc(home, ['allow', 'add', kind, id]);
    assert.deepEqual([again.code, again.out], [0, `変わりません: ${kind} ${id}\n`]);
  }
  const listed = await aafc(home, ['allow', 'list']);
  assert.equal(listed.out, `持ち主: 未登録\nuser ${FRIEND}\ngroup ${GROUP}\nroom ${ROOM}\n`);
  for (const [kind, id] of [['user', FRIEND], ['group', GROUP], ['room', ROOM]]) {
    const removed = await aafc(home, ['allow', 'remove', kind, id]);
    assert.deepEqual([removed.code, removed.out], [0, `外しました: ${kind} ${id}\n`]);
    assert.equal((await aafc(home, ['allow', 'remove', kind, id])).out, `変わりません: ${kind} ${id}\n`);
  }
  assert.equal((await aafc(home, ['allow', 'list'])).out, '持ち主: 未登録\n');
});

test('allow --json: add・remove の鍵は ok・command・changed・rev・kind・id。rev は書いた時だけ進む', async () => {
  const home = await makeHome();
  const added = json(await aafc(home, ['allow', 'add', 'group', GROUP, '--json']));
  assert.deepEqual(Object.keys(added), ['ok', 'command', 'changed', 'rev', 'kind', 'id']);
  assert.deepEqual(added, { ok: true, command: 'allow', changed: true, rev: 1, kind: 'group', id: GROUP });
  const same = json(await aafc(home, ['allow', 'add', 'group', GROUP, '--json']));
  assert.deepEqual(same, { ok: true, command: 'allow', changed: false, rev: 1, kind: 'group', id: GROUP });
  const removed = json(await aafc(home, ['allow', 'remove', 'group', GROUP, '--json']));
  assert.deepEqual(removed, { ok: true, command: 'allow', changed: true, rev: 2, kind: 'group', id: GROUP });
  const none = json(await aafc(home, ['allow', 'remove', 'group', GROUP, '--json']));
  assert.deepEqual(none, { ok: true, command: 'allow', changed: false, rev: 2, kind: 'group', id: GROUP });
  for (const key of ['changed', 'rev', 'kind', 'id', 'candidates', 'owner', 'users', 'groups', 'rooms']) assert.ok(CLI_MD.includes(`\`${key}\``), key);
});

test('allow list: 持ち主・候補を含む(人向けは「候補 <種類> <ID> <時刻> <理由>」・--json は kind・id・at・reason)', async () => {
  const home = await makeHome();
  const access = accessOn(home);
  const issued = json(await aafc(home, ['pair', '--json']));
  await access.tryPair(OWNER, issued.display);
  await access.onFollow({ type: 'follow', source: { type: 'user', userId: FRIEND }, timestamp: 1893553200000 });
  await access.add('group', GROUP);
  const human = await aafc(home, ['allow', 'list']);
  assert.equal(human.out, `持ち主: 登録済み\nuser ${OWNER}\ngroup ${GROUP}\n候補 user ${FRIEND} 2030-01-12T03:15:00.000Z candidate_recorded\n`);
  const machine = json(await aafc(home, ['allow', 'list', '--json']));
  assert.equal(machine.owner, OWNER);
  assert.deepEqual(machine.users, [OWNER]);
  assert.deepEqual(machine.groups, [GROUP]);
  assert.deepEqual(machine.candidates, [{ kind: 'user', id: FRIEND, at: '2030-01-12T03:15:00.000Z', reason: 'candidate_recorded' }]);
  assert.ok(machine.rev >= 2);
});

test('allow add: 候補の物を足すと候補から外れる。allow remove は登録と会話の記録(status left)に反映する', async () => {
  const home = await makeHome();
  const access = accessOn(home);
  await access.onJoin({ type: 'join', source: { type: 'group', groupId: GROUP }, timestamp: 1893553200000 }).catch(() => null);
  const asOwner = await access.list();
  assert.equal(asOwner.candidates.length, 1);
  assert.equal(asOwner.candidates[0].id, GROUP);
  const added = json(await aafc(home, ['allow', 'add', 'group', GROUP, '--json']));
  assert.equal(added.changed, true);
  assert.deepEqual((await access.list()).candidates, []);
  const active = JSON.parse(await readFile(join(home, `state/conversations/${GROUP}.json`), 'utf8'));
  assert.equal(active.status, 'active');
  assert.equal(json(await aafc(home, ['allow', 'remove', 'group', GROUP, '--json'])).changed, true);
  const left = JSON.parse(await readFile(join(home, `state/conversations/${GROUP}.json`), 'utf8'));
  assert.equal(left.status, 'left');
  assert.deepEqual((await access.list()).groups, []);
});

test('allow remove: 持ち主の利用者を外すと、持ち主の欄も空になる', async () => {
  const home = await makeHome();
  const issued = json(await aafc(home, ['pair', '--json']));
  await accessOn(home).tryPair(OWNER, issued.display);
  assert.equal(json(await aafc(home, ['allow', 'list', '--json'])).owner, OWNER);
  assert.equal(json(await aafc(home, ['allow', 'remove', 'user', OWNER, '--json'])).changed, true);
  const after = json(await aafc(home, ['allow', 'list', '--json']));
  assert.deepEqual([after.owner, after.users], [null, []]);
  assert.equal(json(await aafc(home, ['pair', '--json'])).role, 'owner');
});

test('断られる: 種類が違う・ID の形が違う・引数の数が違うは usage_invalid(終了 2・次は allow --help)。何も書かない', async () => {
  const home = await makeHome();
  const bad = [
    ['allow', 'add', 'team', GROUP],
    ['allow', 'add', 'group', U('a')],
    ['allow', 'add', 'user', G('1')],
    ['allow', 'add', 'room', GROUP],
    ['allow', 'add', 'user', 'U123'],
    ['allow', 'add', 'user', `U${'A'.repeat(32)}`],
    ['allow', 'add', 'user', `${U('a')}0`],
    ['allow', 'add', 'user', `U${'a'.repeat(31)}g`],
    ['allow', 'add', 'user', ' '],
    ['allow', 'add', 'user', `${U('a')}\n`],
    ['allow', 'add', 'user', '{{id}}'],
    ['allow', 'add', 'user', 'U'.repeat(500)],
    ['allow', 'add', 'user'],
    ['allow', 'add'],
    ['allow', 'remove', 'user'],
    ['allow', 'remove', 'bot', U('a')],
    ['allow', 'list', 'extra'],
    ['allow', 'add', 'user', U('a'), 'extra'],
    ['allow', 'change', 'user', U('a')],
  ];
  for (const argv of bad) {
    const run = await aafc(home, argv);
    assert.equal(run.code, 2, argv.join(' '));
    assert.equal(run.out, '');
    assert.match(run.err, /^使い方の誤り: usage_invalid\n/);
    const machine = await aafc(home, [...argv, '--json']);
    const body = json(machine);
    assert.equal(body.reason, 'usage_invalid');
    assert.equal(body.exit, 2);
    assert.equal(body.ok, false);
    assert.equal(body.command, 'allow');
  }
  const kind = json(await aafc(home, ['allow', 'add', 'team', GROUP, '--json']));
  assert.deepEqual([kind.next, kind.detail], [NEXT_ALLOW, 'kind']);
  const shape = json(await aafc(home, ['allow', 'add', 'user', 'U123', '--json']));
  assert.deepEqual([shape.next, shape.detail], [NEXT_ALLOW, 'id_shape']);
  const human = await aafc(home, ['allow', 'add', 'user', 'U123']);
  assert.ok(human.err.split('\n').includes(`次: ${NEXT_ALLOW}`));
  assert.equal(await readFile(join(home, 'state/access.json'), 'utf8').catch(() => null), null);
  assert.ok(CLI_MD.includes('`usage_invalid`: `node host/bin/aafc.mjs allow --help`'));
});

test('断られる: 何も指定しない時の使い方の誤りに、ID の値(長い文字列・記号)は出ない', async () => {
  const home = await makeHome();
  const weird = `U${'<{x}>'.repeat(60)}\u0000改行\nあ`;
  const run = await aafc(home, ['allow', 'add', 'user', weird, '--json']);
  assert.equal(run.code, 2);
  assert.doesNotMatch(run.out, /x\}>/);
  assert.equal(json(run).detail, 'id_shape');
  const human = await aafc(home, ['allow', 'add', 'user', weird]);
  assert.doesNotMatch(human.err, /x\}>/);
});

test('allow --help: 使い方が出て終了 0(置き場が無くても)', async () => {
  const home = await makeHome();
  const help = await aafc(join(home, 'no-such-dir'), ['allow', '--help']);
  assert.equal(help.code, 0);
  assert.match(help.out, /allow list/);
  const pairHelp = await aafc(join(home, 'no-such-dir'), ['pair', '--help']);
  assert.equal(pairHelp.code, 0);
  assert.match(pairHelp.out, /pair \[--role owner\|user\]/);
});

test('断られる: access.json の形が壊れていれば store_error(終了 3)で、上書きしない。list も add も同じ', async () => {
  const home = await makeHome();
  await mkdir(join(home, 'state'), { recursive: true });
  const broken = '{ "schema": "aafc.access.v1", "rev": 1, "users": "x" }';
  await writeFile(join(home, 'state/access.json'), broken);
  for (const argv of [['allow', 'list'], ['allow', 'add', 'user', FRIEND], ['allow', 'remove', 'user', FRIEND]]) {
    const run = await aafc(home, argv);
    assert.equal(run.code, 3, argv.join(' '));
    assert.match(run.err, /^届きません: store_error\n/);
  }
  assert.equal(await readFile(join(home, 'state/access.json'), 'utf8'), broken);
});

test('allow: 同時に 10 本 足しても全部が残り、rev は足した数だけ進む(取りこぼしなし)', async () => {
  const home = await makeHome();
  const ids = Array.from({ length: 10 }, (_, i) => `U${i.toString(16).padStart(32, '0')}`);
  const runs = await Promise.all(ids.map((id) => aafc(home, ['allow', 'add', 'user', id, '--json'])));
  assert.ok(runs.every((r) => r.code === 0), runs.map((r) => r.err).join('|'));
  const listed = json(await aafc(home, ['allow', 'list', '--json']));
  assert.deepEqual([...listed.users].sort(), [...ids].sort());
  assert.equal(listed.rev, 10);
  assert.deepEqual(runs.map((r) => json(r).rev).sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  const removing = await Promise.all(ids.slice(0, 5).map((id) => aafc(home, ['allow', 'remove', 'user', id, '--json'])));
  assert.ok(removing.every((r) => r.code === 0));
  assert.deepEqual([...json(await aafc(home, ['allow', 'list', '--json'])).users].sort(), ids.slice(5).sort());
});

test('allow: 止まった書き手の錠が残っていても(古い錠)、足せる', async () => {
  const home = await makeHome();
  const dir = join(home, 'state/locks/access.lock');
  await mkdir(dir, { recursive: true });
  const file = join(dir, 'owner.json');
  await writeFile(file, `${JSON.stringify({ pid: 2147483646, token: 'gone', at: '2030-01-01T00:00:00.000Z' })}\n`);
  const old = new Date(Date.now() - 120000);
  await utimes(file, old, old);
  const run = await aafc(home, ['allow', 'add', 'user', FRIEND, '--json']);
  assert.equal(run.code, 0, run.err);
  assert.equal(json(run).changed, true);
});

test('出力の形: パスは相対の / 区切り・置き場の絶対 path は出ない(成功と失敗のどちらでも)', async () => {
  const home = await makeHome();
  const outputs = [
    await aafc(home, ['pair']),
    await aafc(home, ['allow', 'add', 'user', FRIEND]),
    await aafc(home, ['allow', 'list', '--json']),
    await aafc(home, ['allow', 'add', 'user', 'bad']),
    await aafc(join(home, 'no-such-dir'), ['pair']),
  ];
  for (const run of outputs) {
    assert.ok(!run.out.includes(home) && !run.err.includes(home));
    assert.ok(!run.out.includes('\\') && !run.err.includes('\\'));
  }
});
