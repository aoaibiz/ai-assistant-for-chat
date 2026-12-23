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
import { CANDIDATE_LIMIT, CODE_ALPHABET, codeFromText, createAccess } from '../lib/parts/access.mjs';
import { createMention } from '../lib/parts/mention.mjs';

const START = '2030-01-12T03:15:00Z';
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
const TRICKY = '{名前} "引用" \\ / <tag> & % $ {{y}}\n2 行目\r\n🍎👨‍👩‍👧';
const cleanup = [];

after(async () => {
  await Promise.all(cleanup.map((dir) => rm(dir, { recursive: true, force: true })));
});

function sink() {
  const chunks = [];
  return { write: (s) => chunks.push(String(s)), text: () => chunks.join('') };
}

async function makeEnv(patch = {}, extra = {}) {
  const home = await mkdtemp(join(tmpdir(), 'aafc-la3-access-'));
  cleanup.push(home);
  await writeFile(join(home, '.test-home'), '');
  const env = { AAFC_TEST_MODE: '1', AAFC_NOW: START };
  const clock = createClock({ home, env });
  const store = createStore(home, extra.storeOptions);
  const schema = createSchema();
  const stderr = sink();
  const log = createLog({ store, clock, schema, stderr, home });
  const config = mergeConfig(patch);
  const calls = { profile: [], groupSummary: [], botInfo: 0, reply: [], fetchFor: [], observe: [] };
  const beh = {
    profile: () => ({ displayName: '持ち主' }),
    groupName: () => ({ groupName: 'グループ名' }),
    bot: () => ({ userId: BOT, displayName: 'アシスタント' }),
    reply: () => ({ delivered: true, reason: null }),
    fetchFor: () => ({ status: 'ok', outcome: null, savedAt: START }),
  };
  const parts = {
    lineClient: {
      memberProfile: async (type, id, userId) => {
        calls.profile.push({ type, id, userId });
        return beh.profile();
      },
      groupSummary: async (id) => {
        calls.groupSummary.push(id);
        return beh.groupName();
      },
      botInfo: async () => {
        calls.botInfo += 1;
        return beh.bot();
      },
    },
    delivery: {
      replyOnce: async (arg) => {
        calls.reply.push(arg);
        return beh.reply();
      },
    },
    context: {
      fetchFor: async (conversation, reason) => {
        calls.fetchFor.push({ conversation, reason });
        return beh.fetchFor();
      },
    },
    people: {
      observe: async (conversation, userId) => {
        calls.observe.push({ conversation, userId });
        return { added: true };
      },
    },
  };
  const ctx = { home, config, store, clock, log, reasons, schema, hmac: extra.hmac ?? hmac, ports: {}, parts, secrets: {} };
  const access = createAccess(ctx);
  parts.mention = createMention(ctx);
  return {
    home,
    env,
    store,
    config,
    ctx,
    access,
    parts,
    calls,
    beh,
    stderr,
    json: async (rel) => JSON.parse(await readFile(join(home, rel), 'utf8')),
    exists: async (rel) => readFile(join(home, rel)).then(() => true, () => false),
  };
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

const direct = (userId, text, extra = {}) => ({
  type: 'message',
  mode: 'active',
  source: { type: 'user', userId },
  replyToken: 'r'.repeat(32),
  message: { type: 'text', id: '100', text },
  ...extra,
});

function inGroup(groupId, userId, text, mentionees, type = 'group') {
  const source = type === 'group' ? { type, groupId } : { type, roomId: groupId };
  if (userId !== null) source.userId = userId;
  const message = { type: 'text', id: '101', text };
  if (mentionees !== undefined) message.mention = { mentionees };
  return { type: 'message', mode: 'active', source, replyToken: 'r'.repeat(32), message };
}

const callBot = { index: 0, length: 4, type: 'user', userId: BOT, isSelf: true };
const toOwner = { index: 0, length: 4, type: 'user', userId: OWNER, isSelf: false };

async function makeOwner(env, userId = OWNER) {
  const issued = await env.access.startPairing('owner');
  const result = await env.access.tryPair(userId, issued.display);
  assert.equal(result.outcome, 'pairing_ok');
  return issued;
}

const sourceOf = (type, id) => ({ type, ...(type === 'group' ? { groupId: id } : { roomId: id }) });
const joinEvent = (type, id) => ({ type: 'join', mode: 'active', source: sourceOf(type, id), replyToken: 'j'.repeat(32) });
const leaveEvent = (type, id) => ({ type: 'leave', mode: 'active', source: sourceOf(type, id) });
const followEvent = (userId) => ({ type: 'follow', mode: 'active', source: { type: 'user', userId }, replyToken: 'f'.repeat(32) });

// ---- 部品の口 ----

test('部品の口: createAccess の返りは付録の 10 の口だけで、引数の数が付録と同じ', async () => {
  const env = await makeEnv();
  const expected = {
    decide: 1,
    onFollow: 1,
    onJoin: 1,
    onLeave: 1,
    startPairing: 1,
    tryPair: 2,
    isOwner: 1,
    list: 0,
    add: 2,
    remove: 2,
  };
  assert.deepEqual(Object.keys(env.access).sort(), Object.keys(expected).sort());
  for (const [name, count] of Object.entries(expected)) assert.equal(env.access[name].length, count, name);
  for (const sig of ['decide(event)', 'onFollow(event)', 'onJoin(event)', 'onLeave(event)', 'startPairing(role)', 'tryPair(userId, text)', 'isOwner(userId)', 'list()', 'add(kind, id)', 'remove(kind, id)']) {
    assert.ok(CLI_MD.includes(`\`${sig}\``), sig);
  }
  assert.ok(Object.isFrozen(env.access));
});

// ---- ペアリング ----

test('startPairing: 8 字のコード・4 字ずつの表示・15 分・5 回。置き場には塩と sha256 だけで、コードはどこにも無い', async () => {
  const env = await makeEnv();
  const issued = await env.access.startPairing(null);
  assert.match(issued.code, new RegExp(`^[${CODE_ALPHABET}]{8}$`));
  assert.equal(issued.display, `${issued.code.slice(0, 4)}-${issued.code.slice(4)}`);
  assert.equal(issued.role, 'owner');
  assert.equal(issued.attemptsLeft, 5);
  assert.equal(issued.expiresAt, '2030-01-12T03:30:00.000Z');
  const file = await env.json('state/pairing.json');
  assert.deepEqual(Object.keys(file).sort(), ['attemptsLeft', 'codeHash', 'createdAt', 'expiresAt', 'role', 'salt', 'schema']);
  assert.equal(file.schema, 'aafc-pairing/1');
  assert.equal(file.salt.length, 32);
  assert.equal(file.codeHash, hmac.sha256Hex(file.salt + issued.code));
  assert.notEqual(file.codeHash, hmac.sha256Hex(issued.code));
  assert.deepEqual(await filesContaining(env.home, issued.code), []);
  assert.deepEqual(await filesContaining(env.home, issued.display), []);
  assert.doesNotMatch(env.stderr.text(), new RegExp(issued.code));
});

test('startPairing: コードの字は紛らわしい字を含まない(統計: 200 個を作って I・L・O・0・1 が出ない)', async () => {
  const env = await makeEnv();
  const seen = new Set();
  for (let i = 0; i < 200; i += 1) {
    const { code } = await env.access.startPairing('user');
    for (const ch of code) seen.add(ch);
  }
  for (const bad of ['I', 'L', 'O', '0', '1']) assert.ok(!seen.has(bad), bad);
  assert.ok(seen.size > 20);
  assert.equal(CODE_ALPHABET.length, 31);
});

test('startPairing: 役の既定は、持ち主が未登録なら owner・登録済みなら user。新しいコードで前のコードは無効', async () => {
  const env = await makeEnv();
  const first = await env.access.startPairing(null);
  assert.equal(first.role, 'owner');
  const second = await env.access.startPairing(null);
  assert.deepEqual(await env.access.tryPair(OWNER, first.display), { outcome: 'pairing_wrong_code', role: 'owner' });
  assert.deepEqual(await env.access.tryPair(OWNER, second.display), { outcome: 'pairing_ok', role: 'owner' });
  assert.equal((await env.access.startPairing(null)).role, 'user');
});

test('断られる: 持ち主が決まった後は owner のコードを出せない(pairing_owner_exists・終了コード 4・次の命令つき)・役の語が違えば usage_invalid', async () => {
  const env = await makeEnv();
  await makeOwner(env);
  await assert.rejects(env.access.startPairing('owner'), (e) => {
    assert.equal(e.reason, 'pairing_owner_exists');
    assert.equal(e.exitCode, 4);
    assert.equal(e.next, 'node host/bin/aafc.mjs pair --role user');
    return true;
  });
  assert.equal((await env.access.startPairing('user')).role, 'user');
  await assert.rejects(env.access.startPairing('admin'), (e) => e.reason === 'usage_invalid');
});

test('通る: 合ったコードで登録し、pairing.json を消す。持ち主と users が書かれ、会話の記録が出来る。コードは 1 回きり', async () => {
  const env = await makeEnv();
  const issued = await makeOwner(env);
  const acc = await env.json('state/access.json');
  assert.equal(acc.schema, 'aafc-access/1');
  assert.equal(acc.owner, OWNER);
  assert.deepEqual(acc.users, [OWNER]);
  assert.equal(acc.rev, 1);
  assert.equal(await env.exists('state/pairing.json'), false);
  const conv = await env.json(`state/conversations/${OWNER}.json`);
  assert.equal(conv.schema, 'aafc-conversation/1');
  assert.equal(conv.status, 'active');
  assert.equal(conv.registeredBy, 'pairing');
  assert.equal(conv.type, 'user');
  assert.equal(conv.speechStyle, 'casual');
  assert.equal(await env.access.isOwner(OWNER), true);
  assert.equal(await env.access.isOwner(FRIEND), false);
  assert.deepEqual(await env.access.tryPair(FRIEND, issued.display), { outcome: null, role: null });
});

test('通る: 小文字・空白・ハイフンの入った形でも合う。役 user のコードは users に足すだけで持ち主にしない', async () => {
  const env = await makeEnv();
  await makeOwner(env);
  const issued = await env.access.startPairing('user');
  const sloppy = ` ${issued.code.slice(0, 4).toLowerCase()} - ${issued.code.slice(4).toLowerCase()}　`;
  assert.deepEqual(await env.access.tryPair(FRIEND, sloppy), { outcome: 'pairing_ok', role: 'user' });
  const acc = await env.json('state/access.json');
  assert.equal(acc.owner, OWNER);
  assert.deepEqual(acc.users, [OWNER, FRIEND]);
});

test('2 人目の持ち主: owner のコードが先に出ていても、持ち主が決まった後に合えば users に足すだけ', async () => {
  const env = await makeEnv();
  const issued = await env.access.startPairing('owner');
  const acc = await env.json('state/access.json').catch(() => null);
  assert.equal(acc, null);
  await mkdir(join(env.home, 'state'), { recursive: true });
  await writeFile(
    join(env.home, 'state/access.json'),
    JSON.stringify({ schema: 'aafc-access/1', rev: 1, owner: OWNER, users: [OWNER], groups: [], rooms: [], candidates: [] }),
  );
  assert.deepEqual(await env.access.tryPair(FRIEND, issued.display), { outcome: 'pairing_ok', role: 'user' });
  const after_ = await env.json('state/access.json');
  assert.equal(after_.owner, OWNER);
  assert.deepEqual(after_.users, [OWNER, FRIEND]);
});

test('コードの形でない発話は試行に数えない(残りの回数が減らない)・コードが無い時も数えない', async () => {
  const env = await makeEnv();
  assert.deepEqual(await env.access.tryPair(FRIEND, 'ABCDEFGH'), { outcome: null, role: null });
  const issued = await env.access.startPairing('owner');
  for (const text of ['こんにちは', 'ABCD-EFG', 'ABCD-EFGHJ', '', '    ', 'ABCD-EFG1', 'ABCDEFGO', 'ＡＢＣＤ－ＥＦＧＨ', 'A'.repeat(200), undefined, null, 42]) {
    assert.deepEqual(await env.access.tryPair(FRIEND, text), { outcome: null, role: null }, String(text));
  }
  assert.equal((await env.json('state/pairing.json')).attemptsLeft, 5);
  assert.deepEqual(await env.access.tryPair('Uzz', issued.display), { outcome: null, role: null });
  assert.equal((await env.json('state/pairing.json')).attemptsLeft, 5);
});

test('違ったコードは残りを 1 減らす。5 回 違えば無効で、その後は合うコードでも pairing_locked', async () => {
  const env = await makeEnv();
  const issued = await env.access.startPairing('owner');
  const wrong = issued.code[0] === 'A' ? 'BBBBBBBB' : 'AAAAAAAA';
  for (let left = 4; left >= 0; left -= 1) {
    assert.deepEqual(await env.access.tryPair(FRIEND, wrong), { outcome: 'pairing_wrong_code', role: 'owner' });
    assert.equal((await env.json('state/pairing.json')).attemptsLeft, left);
  }
  assert.deepEqual(await env.access.tryPair(FRIEND, wrong), { outcome: 'pairing_locked', role: 'owner' });
  assert.deepEqual(await env.access.tryPair(FRIEND, issued.display), { outcome: 'pairing_locked', role: 'owner' });
  assert.equal(await env.exists('state/access.json'), false);
  assert.equal((await env.json('state/pairing.json')).attemptsLeft, 0);
  const fresh = await env.access.startPairing('owner');
  assert.deepEqual(await env.access.tryPair(FRIEND, fresh.display), { outcome: 'pairing_ok', role: 'owner' });
});

test('同時に 8 回 違えても、数えるのはちょうど 5 回(残りは pairing_locked)', async () => {
  const env = await makeEnv();
  await env.access.startPairing('owner');
  const results = await Promise.all(Array.from({ length: 8 }, () => env.access.tryPair(FRIEND, 'ZZZZ-ZZZZ')));
  const count = (word) => results.filter((r) => r.outcome === word).length;
  assert.equal(count('pairing_wrong_code') + count('pairing_locked'), 8);
  assert.ok(count('pairing_wrong_code') <= 5, '違いは 5 回までしか数えない');
  assert.equal(count('pairing_wrong_code'), 5);
  assert.equal((await env.json('state/pairing.json')).attemptsLeft, 0);
});

test('期限: 15 分ちょうどまでは有効・1 ms 過ぎたら pairing_expired(回数は減らない)', async () => {
  const env = await makeEnv();
  const issued = await env.access.startPairing('owner');
  env.env.AAFC_NOW = '2030-01-12T03:30:00.001Z';
  assert.deepEqual(await env.access.tryPair(FRIEND, issued.display), { outcome: 'pairing_expired', role: 'owner' });
  assert.deepEqual(await env.access.tryPair(FRIEND, 'ZZZZ-ZZZZ'), { outcome: 'pairing_expired', role: 'owner' });
  assert.equal((await env.json('state/pairing.json')).attemptsLeft, 5);
  assert.equal(await env.exists('state/access.json'), false);
  env.env.AAFC_NOW = START;
  const again = await env.access.startPairing('owner');
  env.env.AAFC_NOW = '2030-01-12T03:30:00.000Z';
  assert.deepEqual(await env.access.tryPair(FRIEND, again.display), { outcome: 'pairing_ok', role: 'owner' });
});

test('同時に 2 人が合うコードを送っても、登録されるのは 1 人だけ(1 回きり)', async () => {
  const env = await makeEnv();
  const issued = await env.access.startPairing('owner');
  const [a, b] = await Promise.all([env.access.tryPair(OWNER, issued.display), env.access.tryPair(FRIEND, issued.display)]);
  assert.deepEqual([a.outcome, b.outcome].sort(), [null, 'pairing_ok']);
  const acc = await env.json('state/access.json');
  assert.equal(acc.users.length, 1);
  assert.equal(acc.owner, acc.users[0]);
});

test('コードの比べ方は時間差の出ない形(sha256 の値どうしを safeEqual で比べる)', async () => {
  const seen = [];
  const spy = { ...hmac, safeEqual: (a, b) => (seen.push([a, b]), hmac.safeEqual(a, b)) };
  const env = await makeEnv({}, { hmac: spy });
  const issued = await env.access.startPairing('owner');
  await env.access.tryPair(FRIEND, 'ZZZZ-ZZZZ');
  await env.access.tryPair(FRIEND, issued.display);
  assert.equal(seen.length, 2);
  for (const [a, b] of seen) {
    assert.match(a, /^[0-9a-f]{64}$/);
    assert.match(b, /^[0-9a-f]{64}$/);
  }
});

test('codeFromText: 空白と - を除いて大文字にし、8 字が全部 コードの字の時だけ返す', () => {
  assert.equal(codeFromText('abcd-efgh'), 'ABCDEFGH');
  assert.equal(codeFromText('  AB CD\tEF\nGH '), 'ABCDEFGH');
  assert.equal(codeFromText('ABCD-EFG0'), null);
  assert.equal(codeFromText('ABCDEFGHJ'), null);
  assert.equal(codeFromText('ßABCDEF'), null);
  assert.equal(codeFromText(7), null);
});

// ---- decide(1 対 1) ----

test('decide(1 対 1): 許可した人は質問へ・許可が無くコードの形でなければ not_allowed(試行に数えない)', async () => {
  const env = await makeEnv();
  await makeOwner(env);
  const issued = await env.access.startPairing('user');
  assert.deepEqual(await env.access.decide(direct(OWNER, '予定は?')), {
    verdict: 'question',
    outcome: null,
    conversation: { type: 'user', id: OWNER },
    registeredNow: false,
  });
  assert.deepEqual(await env.access.decide(direct(STRANGER, '予定は?')), {
    verdict: 'drop',
    outcome: 'not_allowed',
    conversation: { type: 'user', id: STRANGER },
    registeredNow: false,
  });
  assert.equal((await env.json('state/pairing.json')).attemptsLeft, 5);
  assert.ok(issued.code);
});

test('decide(1 対 1): 許可した人が送ったコードの形の本文は、ペアリングでなく質問', async () => {
  const env = await makeEnv();
  await makeOwner(env);
  const issued = await env.access.startPairing('user');
  const verdict = await env.access.decide(direct(OWNER, issued.display));
  assert.equal(verdict.verdict, 'question');
  assert.equal((await env.json('state/pairing.json')).attemptsLeft, 5);
});

test('decide(1 対 1): コードの形ならペアリング。合えば登録して messages.paired を Reply で頼み、違えば回数が減る', async () => {
  const env = await makeEnv({ messages: { paired: '登録しました。{x}' } });
  const issued = await env.access.startPairing('owner');
  const wrong = await env.access.decide(direct(FRIEND, 'ZZZZ-ZZZZ'));
  assert.deepEqual(wrong, { verdict: 'pairing', outcome: 'pairing_wrong_code', conversation: { type: 'user', id: FRIEND }, registeredNow: false });
  assert.equal(env.calls.reply.length, 0);
  const event = direct(OWNER, issued.display);
  const ok = await env.access.decide(event);
  assert.deepEqual(ok, { verdict: 'pairing', outcome: 'pairing_ok', conversation: { type: 'user', id: OWNER }, registeredNow: true });
  assert.equal(env.calls.reply.length, 1);
  assert.equal(env.calls.reply[0].event, event);
  assert.equal(env.calls.reply[0].text, '登録しました。{x}');
  assert.equal(await env.access.isOwner(OWNER), true);
  assert.equal((await env.access.decide(direct(OWNER, '次の質問'))).verdict, 'question');
});

test('decide(1 対 1): 期限切れ・5 回 違い・コード無しの結果が、そのまま記録の語になる', async () => {
  const env = await makeEnv();
  assert.equal((await env.access.decide(direct(FRIEND, 'ABCD-EFGH'))).outcome, 'not_allowed');
  const issued = await env.access.startPairing('owner');
  for (let i = 0; i < 5; i += 1) await env.access.decide(direct(FRIEND, 'ZZZZ-ZZZZ'));
  const locked = await env.access.decide(direct(FRIEND, issued.display));
  assert.deepEqual([locked.verdict, locked.outcome], ['pairing', 'pairing_locked']);
  const second = await env.access.startPairing('owner');
  env.env.AAFC_NOW = '2030-01-12T04:00:00Z';
  const expired = await env.access.decide(direct(FRIEND, second.display));
  assert.deepEqual([expired.verdict, expired.outcome], ['pairing', 'pairing_expired']);
});

test('decide(1 対 1): messages.paired が空なら Reply を頼まない・Reply が失敗しても登録は残り、記録に値を出さない', async () => {
  const quiet = await makeEnv({ messages: { paired: '' } });
  const a = await quiet.access.startPairing('owner');
  assert.equal((await quiet.access.decide(direct(OWNER, a.display))).outcome, 'pairing_ok');
  assert.equal(quiet.calls.reply.length, 0);

  const broken = await makeEnv();
  broken.parts.delivery.replyOnce = async () => {
    throw Object.assign(new Error('boom'), { reason: 'line_api_error' });
  };
  const b = await broken.access.startPairing('owner');
  assert.equal((await broken.access.decide(direct(OWNER, b.display))).outcome, 'pairing_ok');
  assert.equal(await broken.access.isOwner(OWNER), true);
  assert.match(broken.stderr.text(), /paired_reply_failed reason=line_api_error/);
});

test('decide: 話した人の ID が無い・形が違う 1 対 1 は not_allowed', async () => {
  const env = await makeEnv();
  await makeOwner(env);
  for (const userId of [undefined, null, '', 'Uzz', OWNER.toUpperCase(), 5]) {
    const verdict = await env.access.decide(direct(userId, '予定は?'));
    assert.equal(verdict.verdict, 'drop');
    assert.equal(verdict.outcome, 'not_allowed');
  }
  assert.equal((await env.access.decide({ type: 'message', source: { type: 'bot' }, message: { type: 'text', text: 'x' } })).outcome, 'not_allowed');
  assert.equal((await env.access.decide({ type: 'message', message: { type: 'text', text: 'x' } })).outcome, 'not_allowed');
});

// ---- decide(グループ) ----

async function envWithGroup(patch = {}, id = GROUP, type = 'group') {
  const env = await makeEnv(patch);
  await makeOwner(env);
  await env.access.add(type, id);
  return env;
}

test('decide(グループ・mention-only): 許可した会話は、名簿を更新してから、呼ばれていれば質問・呼ばれていなければ not_addressed', async () => {
  const env = await envWithGroup();
  const asked = await env.access.decide(inGroup(GROUP, FRIEND, '@アシスタント 予定は?', [callBot]));
  assert.deepEqual(asked, { verdict: 'question', outcome: null, conversation: { type: 'group', id: GROUP }, registeredNow: false });
  const silent = await env.access.decide(inGroup(GROUP, FRIEND, 'ほかの人への発話', [toOwner]));
  assert.deepEqual(silent, { verdict: 'drop', outcome: 'not_addressed', conversation: { type: 'group', id: GROUP }, registeredNow: false });
  assert.deepEqual(env.calls.observe.map((c) => c.userId), [FRIEND, FRIEND]);
  assert.deepEqual(env.calls.observe[0].conversation, { type: 'group', id: GROUP });
  assert.ok(!JSON.stringify(env.calls.observe).includes('予定は'));
  assert.ok(!JSON.stringify(env.calls.observe).includes('ほかの人'));
});

test('decide(グループ): 全員あてだけでは呼ばれていない・呼び名が本文に在れば呼ばれた', async () => {
  const env = await envWithGroup({ access: { callNames: ['アシスタント'] } });
  const all = [{ index: 0, length: 4, type: 'all' }];
  assert.equal((await env.access.decide(inGroup(GROUP, FRIEND, '@All 集合', all))).outcome, 'not_addressed');
  assert.equal((await env.access.decide(inGroup(GROUP, FRIEND, 'アシスタント、集合の時間は?', undefined))).verdict, 'question');
  assert.equal((await env.access.decide(inGroup(GROUP, FRIEND, '集合の時間は?', undefined))).outcome, 'not_addressed');
});

test('decide(グループ): 話した人の ID が付かない発話は、名簿を更新せず、呼ばれていれば質問へ', async () => {
  const env = await envWithGroup();
  const asked = await env.access.decide(inGroup(GROUP, null, '@アシスタント 予定は?', [callBot]));
  assert.equal(asked.verdict, 'question');
  assert.equal(env.calls.observe.length, 0);
  assert.equal((await env.access.decide(inGroup(GROUP, null, '雑談', undefined))).outcome, 'not_addressed');
});

test('decide(複数人トーク): 許可した room でもグループと同じに動く', async () => {
  const env = await envWithGroup({}, ROOM, 'room');
  const asked = await env.access.decide(inGroup(ROOM, FRIEND, '@アシスタント', [callBot], 'room'));
  assert.deepEqual(asked.conversation, { type: 'room', id: ROOM });
  assert.equal(asked.verdict, 'question');
  assert.equal((await env.access.decide(inGroup(GROUP, FRIEND, '@アシスタント', [callBot]))).outcome, 'not_allowed');
});

test('decide(グループ・allowed-users): 話した人が users か持ち主の時だけ質問へ。呼ばれたかは見ず、ID が無い発話は反応しない', async () => {
  const env = await envWithGroup({ access: { groupReplyMode: 'allowed-users' } });
  await env.access.add('user', FRIEND);
  assert.equal((await env.access.decide(inGroup(GROUP, FRIEND, '雑談', undefined))).verdict, 'question');
  assert.equal((await env.access.decide(inGroup(GROUP, OWNER, '雑談', undefined))).verdict, 'question');
  const stranger = await env.access.decide(inGroup(GROUP, STRANGER, '@アシスタント', [callBot]));
  assert.deepEqual([stranger.verdict, stranger.outcome], ['drop', 'not_allowed']);
  const nobody = await env.access.decide(inGroup(GROUP, null, '@アシスタント', [callBot]));
  assert.deepEqual([nobody.verdict, nobody.outcome], ['drop', 'not_allowed']);
  assert.deepEqual(env.calls.observe.map((c) => c.userId), [FRIEND, OWNER, STRANGER]);
});

test('decide(グループ): 許可の無い会話・候補でない会話は not_allowed(名簿に触れない・LINE を呼ばない)', async () => {
  const env = await makeEnv();
  await makeOwner(env);
  const verdict = await env.access.decide(inGroup(GROUP, OWNER, '@アシスタント', [callBot]));
  assert.deepEqual([verdict.verdict, verdict.outcome, verdict.registeredNow], ['drop', 'not_allowed', false]);
  assert.equal(env.calls.observe.length, 0);
  assert.equal(env.calls.botInfo, 0);
  assert.equal(env.calls.groupSummary.length, 0);
  const bad = await env.access.decide(inGroup('Cnot-an-id', OWNER, '@アシスタント', [callBot]));
  assert.equal(bad.outcome, 'not_allowed');
});

test('isSelf の欄が無い形では、bot の ID を LINE から 1 回だけ取って判定する(取れなければ呼ばれていない)', async () => {
  const env = await envWithGroup();
  const legacy = [{ index: 0, length: 4, type: 'user', userId: BOT }];
  assert.equal((await env.access.decide(inGroup(GROUP, FRIEND, '@a', legacy))).verdict, 'question');
  assert.equal((await env.access.decide(inGroup(GROUP, FRIEND, '@a', legacy))).verdict, 'question');
  assert.equal(env.calls.botInfo, 1);
  const unknown = await envWithGroup();
  unknown.beh.bot = () => {
    throw Object.assign(new Error('x'), { reason: 'line_api_error' });
  };
  assert.equal((await unknown.access.decide(inGroup(GROUP, FRIEND, '@a', legacy))).outcome, 'not_addressed');
  assert.equal(unknown.calls.botInfo, 1);
  const other = [{ index: 0, length: 4, type: 'user', userId: OWNER }];
  const none = await envWithGroup();
  assert.equal((await none.access.decide(inGroup(GROUP, FRIEND, '@a', other))).outcome, 'not_addressed');
});

test('候補の会話で持ち主が呼んだ時は、その場で登録(owner-mention)して質問へ。持ち主でない人・呼ばれていない発話・候補でない会話は登録しない', async () => {
  const env = await makeEnv({ access: { autoRegisterOnJoin: 'off' } });
  await makeOwner(env);
  await env.access.onJoin(joinEvent('group', GROUP));
  assert.equal((await env.access.list()).candidates.length, 1);

  const byFriend = await env.access.decide(inGroup(GROUP, FRIEND, '@アシスタント', [callBot]));
  assert.equal(byFriend.outcome, 'not_allowed');
  const notCalled = await env.access.decide(inGroup(GROUP, OWNER, '雑談', undefined));
  assert.equal(notCalled.outcome, 'not_allowed');
  const noSpeaker = await env.access.decide(inGroup(GROUP, null, '@アシスタント', [callBot]));
  assert.equal(noSpeaker.outcome, 'not_allowed');
  const stranger = await env.access.decide(inGroup(G('7'), OWNER, '@アシスタント', [callBot]));
  assert.equal(stranger.outcome, 'not_allowed');
  assert.deepEqual((await env.access.list()).groups, []);

  const verdict = await env.access.decide(inGroup(GROUP, OWNER, '@アシスタント 予定は?', [callBot]));
  assert.deepEqual(verdict, { verdict: 'question', outcome: null, conversation: { type: 'group', id: GROUP }, registeredNow: true });
  const acc = await env.access.list();
  assert.deepEqual(acc.groups, [GROUP]);
  assert.deepEqual(acc.candidates, []);
  const conv = await env.json(`state/conversations/${GROUP}.json`);
  assert.equal(conv.status, 'active');
  assert.equal(conv.registeredBy, 'owner-mention');
  assert.equal(conv.name.value, 'グループ名');
  assert.deepEqual(env.calls.observe.map((c) => c.userId), [OWNER]);
  assert.equal((await env.access.decide(inGroup(GROUP, OWNER, '雑談', undefined))).outcome, 'not_addressed');
});

// ---- follow・join・leave ----

test('onFollow: 候補に記録するだけで許可しない。同じ人の 2 回目は変えない・許可済みの人は候補にしない', async () => {
  const env = await makeEnv();
  assert.deepEqual(await env.access.onFollow(followEvent(FRIEND)), { outcome: 'candidate_recorded' });
  const first = await env.json('state/access.json');
  assert.deepEqual(first.users, []);
  assert.deepEqual(first.candidates, [{ kind: 'user', id: FRIEND, at: '2030-01-12T03:15:00.000Z', reason: 'candidate_recorded' }]);
  env.env.AAFC_NOW = '2030-01-13T00:00:00Z';
  await env.access.onFollow(followEvent(FRIEND));
  assert.deepEqual(await env.json('state/access.json'), first);
  await makeOwner(env);
  const rev = (await env.json('state/access.json')).rev;
  await env.access.onFollow(followEvent(OWNER));
  assert.equal((await env.json('state/access.json')).rev, rev);
  assert.equal((await env.access.decide(direct(FRIEND, '予定は?'))).outcome, 'not_allowed');
  await assert.rejects(env.access.onFollow({ type: 'follow', source: { type: 'group', groupId: GROUP } }), TypeError);
});

test('候補は上限を越えたら古い物から落とす', async () => {
  const env = await makeEnv();
  const idOf = (i) => `U${i.toString(16).padStart(32, '0')}`;
  for (let i = 0; i < CANDIDATE_LIMIT + 3; i += 1) await env.access.onFollow(followEvent(idOf(i)));
  const acc = await env.access.list();
  assert.equal(acc.candidates.length, CANDIDATE_LIMIT);
  assert.equal(acc.candidates[0].id, idOf(3));
  assert.equal(acc.candidates.at(-1).id, idOf(CANDIDATE_LIMIT + 2));
});

test('onJoin(owner-present): 持ち主の ID で 1 人のプロフィールを呼び、居れば登録・名前を取り・文脈を join で呼び・onJoin の 1 文を Reply で頼む', async () => {
  const env = await makeEnv({ messages: { onJoin: 'こんにちは。{x} と呼んでください。' } });
  await makeOwner(env);
  const event = joinEvent('group', GROUP);
  assert.deepEqual(await env.access.onJoin(event), { outcome: 'registered', conversation: { type: 'group', id: GROUP } });
  assert.deepEqual(env.calls.profile, [{ type: 'group', id: GROUP, userId: OWNER }]);
  assert.deepEqual(env.calls.groupSummary, [GROUP]);
  assert.deepEqual(env.calls.fetchFor, [{ conversation: { type: 'group', id: GROUP, name: 'グループ名' }, reason: 'join' }]);
  assert.equal(env.calls.reply.length, 1);
  assert.equal(env.calls.reply[0].event, event);
  assert.equal(env.calls.reply[0].text, 'こんにちは。{x} と呼んでください。');
  const acc = await env.access.list();
  assert.deepEqual(acc.groups, [GROUP]);
  const conv = await env.json(`state/conversations/${GROUP}.json`);
  assert.deepEqual(
    { status: conv.status, registeredBy: conv.registeredBy, joinedAt: conv.joinedAt, speechStyle: conv.speechStyle, name: conv.name?.value },
    { status: 'active', registeredBy: 'join-owner-present', joinedAt: '2030-01-12T03:15:00.000Z', speechStyle: 'formal', name: 'グループ名' },
  );
});

test('onJoin(owner-present): 持ち主が居なければ join_owner_absent・確かめられなければ join_owner_unconfirmed(候補にして登録しない)', async () => {
  const absent = await makeEnv();
  await makeOwner(absent);
  absent.beh.profile = () => null;
  assert.deepEqual(await absent.access.onJoin(joinEvent('group', GROUP)), { outcome: 'join_owner_absent', conversation: { type: 'group', id: GROUP } });
  assert.deepEqual((await absent.access.list()).groups, []);
  assert.deepEqual((await absent.access.list()).candidates.map((c) => [c.kind, c.id, c.reason]), [['group', GROUP, 'join_owner_absent']]);
  assert.equal(absent.calls.fetchFor.length, 0);
  assert.equal(absent.calls.reply.length, 0);
  assert.equal((await absent.json(`state/conversations/${GROUP}.json`)).status, 'candidate');

  const failing = await makeEnv();
  await makeOwner(failing);
  failing.beh.profile = () => {
    throw Object.assign(new Error('x'), { reason: 'line_api_error', status: 403 });
  };
  assert.equal((await failing.access.onJoin(joinEvent('room', ROOM))).outcome, 'join_owner_unconfirmed');
  assert.deepEqual((await failing.access.list()).rooms, []);
  failing.beh.profile = () => ({ displayName: 'x' });
  assert.equal((await failing.access.onJoin(joinEvent('room', ROOM))).outcome, 'registered');
  const acc = await failing.access.list();
  assert.deepEqual(acc.rooms, [ROOM]);
  assert.deepEqual(acc.candidates, []);
});

test('onJoin(owner-present): 持ち主が未登録なら、どの会話も自動では登録しない(プロフィールも呼ばない)', async () => {
  const env = await makeEnv();
  assert.equal((await env.access.onJoin(joinEvent('group', GROUP))).outcome, 'join_owner_unconfirmed');
  assert.equal(env.calls.profile.length, 0);
  assert.deepEqual((await env.access.list()).groups, []);
});

test('onJoin(always): 持ち主が未登録でも登録(join-always)・off は候補に記録', async () => {
  const always = await makeEnv({ access: { autoRegisterOnJoin: 'always' } });
  assert.equal((await always.access.onJoin(joinEvent('group', GROUP))).outcome, 'registered');
  assert.equal(always.calls.profile.length, 0);
  assert.equal((await always.json(`state/conversations/${GROUP}.json`)).registeredBy, 'join-always');

  const off = await makeEnv({ access: { autoRegisterOnJoin: 'off' }, messages: { onJoin: '入りました' } });
  await makeOwner(off);
  assert.equal((await off.access.onJoin(joinEvent('group', GROUP))).outcome, 'candidate_recorded');
  assert.deepEqual((await off.access.list()).groups, []);
  assert.equal(off.calls.profile.length, 0);
  assert.equal(off.calls.reply.length, 0);
});

test('onJoin: messages.onJoin が空なら Reply を頼まない・複数人トークは名前の API を呼ばない・名前が取れなくても登録する・Reply の失敗でも登録は残る', async () => {
  const env = await makeEnv();
  await makeOwner(env);
  assert.equal((await env.access.onJoin(joinEvent('room', ROOM))).outcome, 'registered');
  assert.equal(env.calls.reply.length, 0);
  assert.equal(env.calls.groupSummary.length, 0);
  assert.equal((await env.json(`state/conversations/${ROOM}.json`)).name, null);
  assert.deepEqual(env.calls.fetchFor, [{ conversation: { type: 'room', id: ROOM, name: null }, reason: 'join' }]);

  const noName = await makeEnv({ messages: { onJoin: '入りました' } });
  await makeOwner(noName);
  noName.beh.groupName = () => {
    throw Object.assign(new Error('x'), { reason: 'line_api_error' });
  };
  noName.parts.delivery.replyOnce = async () => {
    throw Object.assign(new Error('x'), { reason: 'line_api_error' });
  };
  noName.parts.context.fetchFor = async () => {
    throw Object.assign(new Error('x'), { reason: 'context_timeout' });
  };
  assert.equal((await noName.access.onJoin(joinEvent('group', GROUP))).outcome, 'registered');
  assert.deepEqual((await noName.access.list()).groups, [GROUP]);
  assert.equal((await noName.json(`state/conversations/${GROUP}.json`)).name, null);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.match(noName.stderr.text(), /join_reply_failed reason=line_api_error/);
  assert.match(noName.stderr.text(), /context_fetch_failed reason=context_timeout/);
});

test('onJoin: 名前に記号・改行・波かっこが入っても、そのまま会話の記録に残る', async () => {
  const env = await makeEnv();
  await makeOwner(env);
  env.beh.groupName = () => ({ groupName: TRICKY });
  await env.access.onJoin(joinEvent('group', GROUP));
  assert.equal((await env.json(`state/conversations/${GROUP}.json`)).name.value, TRICKY);
  assert.equal(env.calls.fetchFor[0].conversation.name, TRICKY);
});

test('onJoin: すでに許可した会話への招待は、持ち主の確かめをせずに登録のまま(許可を外さない)', async () => {
  const env = await envWithGroup();
  env.beh.profile = () => null;
  assert.equal((await env.access.onJoin(joinEvent('group', GROUP))).outcome, 'registered');
  assert.equal(env.calls.profile.length, 0);
  assert.deepEqual((await env.access.list()).groups, [GROUP]);
});

test('onLeave: 許可リストと候補から外し、会話の記録を left にする(知らない会話でも left)', async () => {
  const env = await envWithGroup();
  assert.deepEqual(await env.access.onLeave(leaveEvent('group', GROUP)), { outcome: 'left', conversation: { type: 'group', id: GROUP } });
  assert.deepEqual((await env.access.list()).groups, []);
  assert.equal((await env.json(`state/conversations/${GROUP}.json`)).status, 'left');
  assert.equal((await env.access.decide(inGroup(GROUP, OWNER, '@アシスタント', [callBot]))).outcome, 'not_allowed');
  assert.equal((await env.access.onLeave(leaveEvent('room', ROOM))).outcome, 'left');
  assert.equal((await env.json(`state/conversations/${ROOM}.json`)).status, 'left');
  const candidate = await makeEnv({ access: { autoRegisterOnJoin: 'off' } });
  await candidate.access.onJoin(joinEvent('group', GROUP));
  await candidate.access.onLeave(leaveEvent('group', GROUP));
  assert.deepEqual((await candidate.access.list()).candidates, []);
  await assert.rejects(env.access.onLeave({ type: 'leave', source: { type: 'user', userId: OWNER } }), TypeError);
});

// ---- 許可リスト(list・add・remove) ----

test('add・remove: 足す・外すは版を 1 足す。在る物を足す・無い物を外すのは変えない(changed が false で版も同じ)', async () => {
  const env = await makeEnv();
  assert.deepEqual(await env.access.add('group', GROUP), { changed: true, rev: 1 });
  assert.deepEqual(await env.access.add('group', GROUP), { changed: false, rev: 1 });
  assert.deepEqual(await env.access.add('user', FRIEND), { changed: true, rev: 2 });
  assert.deepEqual(await env.access.add('room', ROOM), { changed: true, rev: 3 });
  assert.deepEqual(await env.access.remove('user', STRANGER), { changed: false, rev: 3 });
  assert.deepEqual(await env.access.remove('group', GROUP), { changed: true, rev: 4 });
  assert.deepEqual(await env.access.remove('group', GROUP), { changed: false, rev: 4 });
  const acc = await env.access.list();
  assert.deepEqual([acc.users, acc.groups, acc.rooms], [[FRIEND], [], [ROOM]]);
  const groupConv = await env.json(`state/conversations/${GROUP}.json`);
  assert.equal(groupConv.status, 'left');
  const friendConv = await env.json(`state/conversations/${FRIEND}.json`);
  assert.deepEqual([friendConv.status, friendConv.registeredBy, friendConv.type], ['active', 'allow-command', 'user']);
  await env.access.add('group', GROUP);
  assert.equal((await env.json(`state/conversations/${GROUP}.json`)).status, 'active');
});

test('add: 候補の物を足すと候補から外れる(すでに許可していても候補だけ外れて changed)', async () => {
  const env = await makeEnv();
  await env.access.onFollow(followEvent(FRIEND));
  assert.equal((await env.access.list()).candidates.length, 1);
  assert.equal((await env.access.add('user', FRIEND)).changed, true);
  const acc = await env.access.list();
  assert.deepEqual([acc.users, acc.candidates], [[FRIEND], []]);
  assert.equal((await env.access.decide(direct(FRIEND, '予定は?'))).verdict, 'question');
});

test('remove: 持ち主の利用者を外すと持ち主の欄も空になり、外した人は反応の対象でなくなる', async () => {
  const env = await makeEnv();
  await makeOwner(env);
  await env.access.add('user', FRIEND);
  assert.equal((await env.access.remove('user', FRIEND)).changed, true);
  assert.equal((await env.access.decide(direct(FRIEND, '予定は?'))).outcome, 'not_allowed');
  assert.equal((await env.access.list()).owner, OWNER);
  await env.access.remove('user', OWNER);
  const acc = await env.access.list();
  assert.deepEqual([acc.owner, acc.users], [null, []]);
  assert.equal((await env.access.startPairing(null)).role, 'owner');
});

test('add・remove: 種類と ID の形が違えば usage_invalid(置き場は変わらない)', async () => {
  const env = await makeEnv();
  const bad = [
    ['player', OWNER],
    ['user', GROUP],
    ['group', OWNER],
    ['room', GROUP],
    ['user', 'U123'],
    ['user', `${OWNER}0`],
    ['user', OWNER.toUpperCase()],
    ['user', ''],
    ['user', undefined],
    [undefined, undefined],
  ];
  for (const [kind, id] of bad) {
    await assert.rejects(env.access.add(kind, id), (e) => e.reason === 'usage_invalid', `add ${kind} ${id}`);
    await assert.rejects(env.access.remove(kind, id), (e) => e.reason === 'usage_invalid', `remove ${kind} ${id}`);
  }
  assert.equal(await env.exists('state/access.json'), false);
});

test('list: 置き場の写しを返す(返りを書き換えても置き場は変わらない)', async () => {
  const env = await makeEnv();
  assert.deepEqual(await env.access.list(), { schema: 'aafc-access/1', rev: 0, owner: null, users: [], groups: [], rooms: [], candidates: [] });
  await env.access.add('user', FRIEND);
  const copy = await env.access.list();
  copy.users.push(STRANGER);
  copy.rev = 99;
  assert.deepEqual((await env.access.list()).users, [FRIEND]);
  assert.equal((await env.json('state/access.json')).rev, 1);
});

test('access.json の知らない欄は読み飛ばし、書き直しても残す', async () => {
  const env = await makeEnv();
  await mkdir(join(env.home, 'state'), { recursive: true });
  await writeFile(
    join(env.home, 'state/access.json'),
    JSON.stringify({ schema: 'aafc-access/1', rev: 5, owner: null, users: [], groups: [], rooms: [], candidates: [], memo: '持ち主の覚え書き' }),
  );
  await env.access.add('user', FRIEND);
  const acc = await env.json('state/access.json');
  assert.equal(acc.memo, '持ち主の覚え書き');
  assert.equal(acc.rev, 6);
});

test('access.json の形が違う時は store_error で断り、置き場を上書きしない', async () => {
  const env = await makeEnv();
  await mkdir(join(env.home, 'state'), { recursive: true });
  const broken = [
    '{"schema":"aafc-access/1","rev":"x","owner":null,"users":[],"groups":[],"rooms":[],"candidates":[]}',
    '{"schema":"aafc-access/2","rev":1,"owner":null,"users":[],"groups":[],"rooms":[],"candidates":[]}',
    '{"schema":"aafc-access/1","rev":1,"owner":null,"users":[1],"groups":[],"rooms":[],"candidates":[]}',
    '{"schema":"aafc-access/1","rev":1,"owner":null,"users":[],"groups":[],"rooms":[],"candidates":[{"kind":"x"}]}',
    '[]',
  ];
  for (const text of broken) {
    await writeFile(join(env.home, 'state/access.json'), text);
    await assert.rejects(env.access.list(), (e) => e.reason === 'store_error');
    await assert.rejects(env.access.add('user', FRIEND), (e) => e.reason === 'store_error');
    await assert.rejects(env.access.decide(direct(FRIEND, 'x')), (e) => e.reason === 'store_error');
    assert.equal(await readFile(join(env.home, 'state/access.json'), 'utf8'), text);
  }
});

// ---- 錠 ----

test('同時の書き込み: 2 つの access が同じ置き場に 24 人を同時に足しても、1 人も落ちない(版は 24)', async () => {
  const env = await makeEnv();
  const other = createAccess({ ...env.ctx, store: createStore(env.home) });
  const ids = Array.from({ length: 24 }, (_, i) => `U${i.toString(16).padStart(32, '0')}`);
  await Promise.all(ids.map((id, i) => (i % 2 === 0 ? env.access : other).add('user', id)));
  const acc = await env.access.list();
  assert.equal(acc.rev, 24);
  assert.deepEqual([...acc.users].sort(), [...ids].sort());
  assert.deepEqual(await readdir(join(env.home, 'state/locks')), []);
});

test('止まった書き手の錠は古さで外れ、その後の書き込みが通る', async () => {
  const env = await makeEnv();
  const dir = join(env.home, 'state/locks/access.lock');
  await mkdir(dir, { recursive: true });
  const file = join(dir, 'owner.json');
  await writeFile(file, `${JSON.stringify({ pid: 2147483646, token: 'gone', at: '2030-01-01T00:00:00.000Z' })}\n`);
  const old = new Date(Date.now() - 120000);
  await utimes(file, old, old);
  assert.deepEqual(await env.access.add('user', FRIEND), { changed: true, rev: 1 });
  assert.deepEqual((await env.access.list()).users, [FRIEND]);
});

test('生きた書き手が錠を持っている間は、時間内に取れず store_busy(置き場は変わらない)', async () => {
  const env = await makeEnv({}, { storeOptions: { limits: { lockTimeoutMs: 120, lockPollMs: 10 } } });
  const held = await env.store.acquireLock('access');
  await assert.rejects(env.access.add('user', FRIEND), (e) => e.reason === 'store_busy');
  await assert.rejects(env.access.startPairing('owner'), (e) => e.reason === 'store_busy');
  await assert.rejects(env.access.tryPair(FRIEND, 'ABCD-EFGH'), (e) => e.reason === 'store_busy');
  await held.release();
  assert.equal(await env.exists('state/access.json'), false);
  assert.equal((await env.access.add('user', FRIEND)).changed, true);
});

// ---- 本文を持たない・値を出さない ----

test('呼ばれていない発話・許可の無い発話・違うコードの本文は、置き場のどのファイルにも無い', async () => {
  const env = await makeEnv();
  await makeOwner(env);
  await env.access.add('group', GROUP);
  await env.access.startPairing('user');
  const markers = ['発話の印-未呼び出し-7f3a', '発話の印-許可なし-91bc', '発話の印-別の会話-c0de', 'ZZZZ-ZZZZ-違い'];
  await env.access.decide(inGroup(GROUP, FRIEND, markers[0], [toOwner]));
  await env.access.decide(inGroup(GROUP, null, markers[0], undefined));
  await env.access.decide(direct(STRANGER, markers[1]));
  await env.access.decide(inGroup(G('9'), STRANGER, markers[2], [callBot]));
  await env.access.decide(direct(STRANGER, 'ZZZZ-ZZZZ'));
  await env.access.decide(direct(STRANGER, 'ZZZZ-ZZZZ-違い'));
  for (const marker of markers) assert.deepEqual(await filesContaining(env.home, marker), [], marker);
  assert.deepEqual(await filesContaining(env.home, 'ZZZZ'), []);
  assert.ok((await allFiles(env.home)).length > 3);
  assert.doesNotMatch(env.stderr.text(), /発話の印/);
});

test('メンションの宛先を含む発話も、名簿の口には会話と話した人の ID だけを渡す(本文は渡さない)', async () => {
  const env = await envWithGroup();
  await env.access.decide(inGroup(GROUP, FRIEND, '秘密の本文 @アシスタント', [callBot]));
  for (const call of env.calls.observe) assert.deepEqual(Object.keys(call).sort(), ['conversation', 'userId']);
  assert.ok(!JSON.stringify(env.calls.observe).includes('秘密の本文'));
});

test('書かれた置き場の形が付録・state-files.md と同じ(access・conversation・pairing の欄)', async () => {
  const env = await makeEnv();
  await makeOwner(env);
  await env.access.onFollow(followEvent(FRIEND));
  await env.access.add('group', GROUP);
  const acc = await env.json('state/access.json');
  assert.deepEqual(Object.keys(acc), ['schema', 'rev', 'owner', 'users', 'groups', 'rooms', 'candidates']);
  assert.deepEqual(Object.keys(acc.candidates[0]), ['kind', 'id', 'at', 'reason']);
  const conv = await env.json(`state/conversations/${GROUP}.json`);
  for (const key of ['id', 'type', 'status', 'joinedAt', 'registeredAt', 'registeredBy', 'speechStyle', 'name', 'context']) assert.ok(Object.hasOwn(conv, key), key);
  assert.deepEqual(conv.context, { status: 'none', at: null });
  const stateFiles = readFileSync(new URL('../../spec/state-files.md', import.meta.url), 'utf8');
  for (const word of ['aafc-access/1', 'aafc-pairing/1', 'aafc-conversation/1', 'allow-command', 'owner-mention', 'join-owner-present', 'join-always', 'pairing']) {
    assert.ok(stateFiles.includes(word), word);
  }
});

test('コードの照合は固定時間の比べ(safeEqual)で行い、=== や !== では比べない', () => {
  const source = readFileSync(new URL('../lib/parts/access.mjs', import.meta.url), 'utf8');
  assert.match(source, /hmac\.safeEqual\(given, pairing\.codeHash\)/);
  assert.doesNotMatch(source, /(?:given|code|display)\s*[!=]==?\s*pairing\.codeHash/);
  assert.doesNotMatch(source, /pairing\.codeHash\s*[!=]==?/);
});

test('出来事の順: 退出の後に届いた古い招待とその再送・同じ時刻・番号だけ違う招待・時刻の無い招待は、許可を戻さない。起こし直しの後も同じ。新しい招待は今までどおり', async () => {
  const env = await makeEnv({ access: { autoRegisterOnJoin: 'always' } });
  await makeOwner(env);
  const T = Date.parse('2030-01-12T03:00:00.000Z');
  const at = (base, ms, id, extra = {}) => ({ ...base, timestamp: ms, webhookEventId: id, ...extra });
  const JOIN_A = `01J${'A'.repeat(23)}`;
  assert.equal((await env.access.onJoin(at(joinEvent('group', GROUP), T, JOIN_A))).outcome, 'registered');
  assert.equal((await env.access.decide(inGroup(GROUP, OWNER, 'アシ 予定は?', [callBot]))).verdict, 'question');
  assert.equal((await env.access.onLeave(at(leaveEvent('group', GROUP), T + 1000, `01L${'B'.repeat(23)}`))).outcome, 'left');
  assert.deepEqual((await env.access.list()).groups, []);

  const stale = [
    ['古い招待の再送(同じ番号)', at(joinEvent('group', GROUP), T, JOIN_A, { deliveryContext: { isRedelivery: true } })],
    ['退出より古い別の招待', at(joinEvent('group', GROUP), T + 500, `01J${'C'.repeat(23)}`)],
    ['同じ時刻・番号だけ違う', at(joinEvent('group', GROUP), T + 1000, `01J${'D'.repeat(23)}`)],
    ['時刻の無い招待', joinEvent('group', GROUP)],
  ];
  for (const [name, ev] of stale) {
    assert.equal((await env.access.onJoin(ev)).outcome, 'stale_event', name);
    assert.deepEqual((await env.access.list()).groups, [], `${name}: 許可へ戻さない`);
    assert.equal((await env.access.decide(inGroup(GROUP, OWNER, 'アシ 予定は?', [callBot]))).verdict, 'drop', `${name}: 次のメンションは質問にならない`);
  }
  assert.equal((await env.json(`state/conversations/${GROUP}.json`)).status, 'left');
  assert.equal(env.calls.reply.length, 0, '古い招待で入りの 1 文を送らない');

  const again = createAccess(env.ctx);
  assert.equal((await again.onJoin(at(joinEvent('group', GROUP), T + 900, `01J${'E'.repeat(23)}`))).outcome, 'stale_event', '起こし直しの後も同じ');
  assert.deepEqual((await again.list()).groups, []);

  assert.equal((await again.onJoin(at(joinEvent('group', GROUP), T + 2000, `01J${'F'.repeat(23)}`))).outcome, 'registered', '退出より新しい招待は登録');
  assert.deepEqual((await again.list()).groups, [GROUP]);
  const m = (await env.json(`state/conversations/${GROUP}.json`)).membership;
  assert.deepEqual(m, { joinAt: T + 2000, joinEventId: `01J${'F'.repeat(23)}`, leaveAt: T + 1000, leaveEventId: `01L${'B'.repeat(23)}` });

  // 退出は順によらず使う(厳しい方が残る)。古い退出は残す時刻を戻さない
  assert.equal((await again.onLeave(at(leaveEvent('group', GROUP), T + 100, `01L${'G'.repeat(23)}`))).outcome, 'left');
  assert.deepEqual((await again.list()).groups, []);
  assert.equal((await env.json(`state/conversations/${GROUP}.json`)).membership.leaveAt, T + 1000);
});

test('出来事の順: 自動の登録を切った後の招待(新しい招待・古い招待の再送のどちらも)は、持ち主の承認なしに許可へ戻さない', async () => {
  const env = await makeEnv({ access: { autoRegisterOnJoin: 'off' } });
  await makeOwner(env);
  await env.access.add('group', GROUP);
  const T = Date.parse('2030-01-12T03:00:00.000Z');
  const at = (base, ms, id) => ({ ...base, timestamp: ms, webhookEventId: id });
  assert.equal((await env.access.onLeave(at(leaveEvent('group', GROUP), T + 1000, `01L${'B'.repeat(23)}`))).outcome, 'left');
  assert.equal((await env.access.onJoin(at(joinEvent('group', GROUP), T, `01J${'A'.repeat(23)}`))).outcome, 'stale_event');
  assert.deepEqual((await env.access.list()).groups, []);
  assert.equal((await env.access.onJoin(at(joinEvent('group', GROUP), T + 2000, `01J${'C'.repeat(23)}`))).outcome, 'candidate_recorded');
  assert.deepEqual((await env.access.list()).groups, [], '新しい招待も候補に記録するだけ');
  assert.equal((await env.access.decide(inGroup(GROUP, FRIEND, 'アシ 予定は?', [callBot]))).verdict, 'drop', '持ち主でない人のメンションは質問にならない');
  assert.deepEqual((await env.access.list()).groups, []);
  // 持ち主のメンション(承認)だけが戻す
  assert.equal((await env.access.decide(inGroup(GROUP, OWNER, 'アシ 予定は?', [callBot]))).verdict, 'question');
  assert.deepEqual((await env.access.list()).groups, [GROUP]);
});
