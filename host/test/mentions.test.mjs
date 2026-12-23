import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as reasons from '../lib/core/reasons.mjs';
import { createStore } from '../lib/core/store.mjs';
import { createClock } from '../lib/core/clock.mjs';
import { createSchema } from '../lib/core/schema.mjs';
import { mergeConfig } from '../lib/core/config.mjs';
import { createPeople, parseSlots } from '../lib/parts/people.mjs';

const T0 = '2030-01-12T03:15:00.000Z';
const uid = (n) => `U${n.toString(16).padStart(32, '0')}`;
const user = (c) => `U${c.repeat(32)}`;
const OWNER = user('a');
const MIDORI = user('b');
const SATO = user('c');
const GONE = user('d');
const STRANGER = user('f');
const G1 = `C${'1'.repeat(32)}`;
const G2 = `C${'2'.repeat(32)}`;
const R1 = `R${'3'.repeat(32)}`;
const group = (id = G1) => ({ type: 'group', id });

const temps = [];
after(async () => {
  for (const dir of temps) await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
});

// G1 に 持ち主・みどり・佐藤(居る)と、出た人 1 人。G2 には佐藤だけ。
async function make(config = {}) {
  const home = await mkdtemp(join(tmpdir(), 'aafc-mentions-'));
  temps.push(home);
  await writeFile(join(home, '.test-home'), '');
  const env = { AAFC_TEST_MODE: '1', AAFC_NOW: T0 };
  const ctx = {
    home,
    config: mergeConfig(config),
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
  for (const id of [OWNER, MIDORI, SATO, GONE]) await people.observe(group(G1), id);
  await people.memberLeft(group(G1), [GONE]);
  await people.observe(group(G2), STRANGER);
  return { people, home, ctx };
}

const at = (userId) => ({ userId });
const everyone = { all: true };

function check(people, overrides = {}) {
  return people.validateMentions({
    conversation: group(),
    text: '{midori}さん、確認をお願いします',
    mentions: { midori: at(MIDORI) },
    scope: 'reply',
    requesterUserId: OWNER,
    ...overrides,
  });
}

async function refuses(promise, word, detailCheck) {
  await assert.rejects(promise, (err) => {
    assert.equal(err.reason, word);
    assert.equal(err.exitCode, 4);
    if (detailCheck) detailCheck(err.detail);
    return true;
  });
}

test('通る例: 置き場と組が 1 対 1 で、宛先が名簿に居る。返りは数', async () => {
  const { people } = await make();
  assert.deepEqual(await check(people), { count: 1 });
  assert.deepEqual(
    await check(people, { text: '{a}さんと{b}さんへ', mentions: { a: at(MIDORI), b: at(SATO) } }),
    { count: 2 },
  );
  // 同じ人に 2 か所 話しかける時は、置き場を 2 つ。
  assert.deepEqual(await check(people, { text: '{x}さん、{y}さん', mentions: { x: at(MIDORI), y: at(MIDORI) } }), { count: 2 });
  assert.deepEqual(await check(people, { conversation: { type: 'room', id: R1 }, mentions: undefined }), { count: 0 });
});

test('メンションが無い時は、本文も会話の種類も見ない(波かっこはそのまま文字)', async () => {
  const { people } = await make();
  for (const mentions of [undefined, null, {}]) {
    assert.deepEqual(await check(people, { text: '{a} と {{b}} と { だけ', mentions }), { count: 0 });
    assert.deepEqual(await check(people, { conversation: { type: 'user', id: OWNER }, mentions }), { count: 0 });
    assert.deepEqual(await check(people, { conversation: null, mentions }), { count: 0 });
  }
});

test('波かっこ: 2 つ重ねた所は文字で、置き場に数えない。重ねた波かっこの隣の置き場も読める', async () => {
  const { people } = await make();
  assert.deepEqual(await check(people, { text: '{{メモ}} {midori}さん {{x}}' }), { count: 1 });
  assert.deepEqual(await check(people, { text: '{{{midori}}}' }), { count: 1 });
  assert.deepEqual(await check(people, { text: '{midori}{{}}{{' }), { count: 1 });
  await refuses(check(people, { text: '{{midori}}' }), 'mention_slot_mismatch');
  await refuses(check(people, { text: '{{{{midori}}}}' }), 'mention_slot_mismatch');
});

test('取り出し: 置き場の並びと、形の違う波かっこ(null)', () => {
  const ok = [
    ['', []],
    ['{a}', ['a']],
    ['{a}{b}{a}', ['a', 'b', 'a']],
    ['{{a}}', []],
    ['{{{a}}}', ['a']],
    ['a{{b}}c{d_1}e', ['d_1']],
    ['{A1_z9}', ['A1_z9']],
    [`{${'a'.repeat(20)}}`, ['a'.repeat(20)]],
    ['改行\n{a}\n{{', ['a']],
  ];
  for (const [text, slots] of ok) assert.deepEqual(parseSlots(text), slots, text);
  for (const text of ['{', '}', '{a', 'a}', '{}', '{ a}', '{a b}', '{あ}', '{a-b}', `{${'a'.repeat(21)}}`, '{a}}', '{{a}', '}{', '{a{b}}']) {
    assert.equal(parseSlots(text), null, text);
  }
});

test('断られる例 mention_slot_mismatch: 本文だけに在る置き場・mentions だけに在る鍵・同じ置き場の 2 回・大小文字', async () => {
  const { people } = await make();
  await refuses(check(people, { text: '{midori}さんと{sato}さん' }), 'mention_slot_mismatch', (d) => assert.equal(d, 'slot sato'));
  await refuses(check(people, { text: 'こんにちは' }), 'mention_slot_mismatch', (d) => assert.equal(d, 'slot midori'));
  await refuses(check(people, { text: '{Midori}さん' }), 'mention_slot_mismatch');
  await refuses(check(people, { text: '{midori}さん、{midori}さん' }), 'mention_slot_mismatch', (d) => assert.equal(d, 'slot_twice'));
  await refuses(check(people, { text: '{midori}さん', mentions: { midori: at(MIDORI), sato: at(SATO) } }), 'mention_slot_mismatch');
});

test('断られる例 answer_invalid: 形の違う波かっこ・本文・mentions・置き場の名前・宛先の書き方・範囲の指定', async () => {
  const { people } = await make();
  for (const text of ['{midori', 'midori}', '{}', '{mi dori}', '{みどり}', `{${'a'.repeat(21)}}`, '{midori}}', '{{midori}']) {
    await refuses(check(people, { text, mentions: { midori: at(MIDORI) } }), 'answer_invalid', (d) => assert.equal(d, 'braces'));
  }
  await refuses(check(people, { text: 5 }), 'answer_invalid');
  await refuses(check(people, { text: undefined }), 'answer_invalid');
  await refuses(check(people, { mentions: [at(MIDORI)] }), 'answer_invalid');
  await refuses(check(people, { mentions: 'midori' }), 'answer_invalid');
  await refuses(check(people, { mentions: { midori: MIDORI } }), 'answer_invalid');
  await refuses(check(people, { mentions: { midori: null } }), 'answer_invalid');
  await refuses(check(people, { mentions: { midori: {} } }), 'answer_invalid');
  await refuses(check(people, { mentions: { midori: { userId: MIDORI, all: true } } }), 'answer_invalid');
  await refuses(check(people, { mentions: { midori: { userId: 5 } } }), 'answer_invalid');
  await refuses(check(people, { mentions: { midori: { all: false } } }), 'answer_invalid');
  await refuses(check(people, { text: '{a b}', mentions: { 'a b': at(MIDORI) } }), 'answer_invalid');
  await refuses(check(people, { text: `{${'a'.repeat(21)}}`, mentions: { ['a'.repeat(21)]: at(MIDORI) } }), 'answer_invalid');
  await refuses(check(people, { scope: 'both' }), 'answer_invalid');
  await refuses(check(people, { scope: undefined }), 'answer_invalid');
  await refuses(check(people, { conversation: null }), 'answer_invalid');
  await refuses(check(people, { conversation: { type: 'channel', id: G1 } }), 'answer_invalid');
  await refuses(people.validateMentions(undefined), 'answer_invalid');
  await refuses(people.validateMentions({}), 'answer_invalid');
});

test('メンションの数: 20 人までは通り、21 人は mention_limit。置き場の数が合わない時は、数より先に slot_mismatch', async () => {
  const { people } = await make();
  const ids = Array.from({ length: 21 }, (_, i) => uid(i + 1000));
  await people.memberJoined(group(G1), ids);
  const build = (n) => ({
    text: ids.slice(0, n).map((_, i) => `{s${i}}`).join(' '),
    mentions: Object.fromEntries(ids.slice(0, n).map((id, i) => [`s${i}`, at(id)])),
  });
  assert.deepEqual(await check(people, build(20)), { count: 20 });
  await refuses(check(people, build(21)), 'mention_limit', (d) => assert.equal(d, 'count 21'));
  const mismatched = build(21);
  mismatched.text = '{s0}';
  await refuses(check(people, mismatched), 'mention_slot_mismatch');
  // 数の検査は、宛先が名簿に居るかより先。
  const strangers = { text: Array.from({ length: 21 }, (_, i) => `{t${i}}`).join(''), mentions: Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`t${i}`, at(uid(i + 5000))])) };
  await refuses(check(people, strangers), 'mention_limit');
});

test('1 対 1 では不可: mention_not_in_direct(置き場が合っていなくても、これが先)。メンションが無ければ通る', async () => {
  const { people } = await make();
  const direct = { type: 'user', id: OWNER };
  await refuses(check(people, { conversation: direct }), 'mention_not_in_direct');
  await refuses(check(people, { conversation: direct, text: '本文に置き場が無い' }), 'mention_not_in_direct');
  await refuses(check(people, { conversation: direct, text: '{{', mentions: { x: everyone } }), 'mention_not_in_direct');
  await refuses(check(people, { conversation: direct, scope: 'proactive' }), 'mention_not_in_direct');
  assert.deepEqual(await check(people, { conversation: direct, mentions: {} }), { count: 0 });
});

test('全員あて: mentions.allowAll が true の時だけ通り、既定では mention_all_disabled', async () => {
  const off = await make();
  const text = '{all}、お知らせです';
  await refuses(check(off.people, { text, mentions: { all: everyone } }), 'mention_all_disabled');
  await refuses(check(off.people, { text: '{all}{midori}', mentions: { all: everyone, midori: at(MIDORI) } }), 'mention_all_disabled');
  const on = await make({ mentions: { allowAll: true } });
  assert.deepEqual(await check(on.people, { text, mentions: { all: everyone } }), { count: 1 });
  assert.deepEqual(await check(on.people, { text: '{all}{midori}', mentions: { all: everyone, midori: at(MIDORI) } }), { count: 2 });
  // 全員あては名簿を見ない(名簿が無い会話でも、範囲が合えば通る)。
  assert.deepEqual(await check(on.people, { conversation: group(G2), text, mentions: { all: everyone } }), { count: 1 });
  assert.deepEqual(await check(on.people, { conversation: group(`C${'9'.repeat(32)}`), text, mentions: { all: everyone } }), { count: 1 });
});

test('範囲(返事): roster は名簿の人まで・requester-only は呼んだ人だけ・none は全部 mention_out_of_scope', async () => {
  const roster = await make({ mentions: { inReplies: 'roster' } });
  assert.deepEqual(await check(roster.people, { requesterUserId: null }), { count: 1 });

  const only = await make({ mentions: { inReplies: 'requester-only', allowAll: true } });
  assert.deepEqual(await check(only.people, { text: '{a}さん', mentions: { a: at(OWNER) } }), { count: 1 });
  assert.deepEqual(await check(only.people, { text: '{a}{b}', mentions: { a: at(OWNER), b: at(OWNER) } }), { count: 2 });
  await refuses(check(only.people), 'mention_out_of_scope');
  await refuses(check(only.people, { text: '{a}{b}', mentions: { a: at(OWNER), b: at(SATO) } }), 'mention_out_of_scope');
  await refuses(check(only.people, { text: '{a}さん', mentions: { a: at(OWNER) }, requesterUserId: null }), 'mention_out_of_scope');
  await refuses(check(only.people, { text: '{a}', mentions: { a: everyone } }), 'mention_out_of_scope');

  const none = await make({ mentions: { inReplies: 'none', allowAll: true } });
  await refuses(check(none.people), 'mention_out_of_scope');
  await refuses(check(none.people, { text: '{a}', mentions: { a: everyone } }), 'mention_out_of_scope');
  assert.deepEqual(await check(none.people, { mentions: {} }), { count: 0 });

  const weird = await make({ mentions: { inReplies: 'everyone' } });
  await refuses(check(weird.people), 'mention_out_of_scope', (d) => assert.equal(d, 'inReplies invalid'));
});

test('範囲(先出し): proactive.mentions が roster の時だけ通る。返事の範囲の設定は見ない', async () => {
  const none = await make({ mentions: { inReplies: 'roster' } });
  await refuses(check(none.people, { scope: 'proactive' }), 'mention_out_of_scope', (d) => assert.equal(d, 'proactive.mentions'));
  const roster = await make({ proactive: { mentions: 'roster' }, mentions: { inReplies: 'none' } });
  assert.deepEqual(await check(roster.people, { scope: 'proactive' }), { count: 1 });
  assert.deepEqual(await check(roster.people, { scope: 'proactive', requesterUserId: null }), { count: 1 });
  await refuses(check(roster.people, { scope: 'reply' }), 'mention_out_of_scope');
  const bad = await make({ proactive: { mentions: 'owner' } });
  await refuses(check(bad.people, { scope: 'proactive' }), 'mention_out_of_scope');
});

test('宛先: 名簿に居なければ mention_target_unknown(別の会話にだけ居る人・名簿の無い会話・形の違う ID も)', async () => {
  const { people } = await make();
  await refuses(check(people, { mentions: { midori: at(STRANGER) } }), 'mention_target_unknown', (d) => assert.equal(d, 'slot midori'));
  await refuses(check(people, { mentions: { midori: at(uid(77)) } }), 'mention_target_unknown');
  await refuses(check(people, { mentions: { midori: at('Ubad') } }), 'mention_target_unknown');
  await refuses(check(people, { conversation: group(`C${'9'.repeat(32)}`) }), 'mention_target_unknown');
  await refuses(check(people, { conversation: { type: 'room', id: R1 } }), 'mention_target_unknown');
  await refuses(check(people, { conversation: { type: 'group', id: 'x' } }), 'mention_target_unknown');
  assert.deepEqual(await check(people, { conversation: group(G2), mentions: { midori: at(STRANGER) } }), { count: 1 });
});

test('宛先: 名簿に居ても出た人は mention_target_left。居る人に戻れば通る', async () => {
  const { people } = await make();
  await refuses(check(people, { mentions: { midori: at(GONE) } }), 'mention_target_left', (d) => assert.equal(d, 'slot midori'));
  await refuses(check(people, { text: '{a}{b}', mentions: { a: at(MIDORI), b: at(GONE) } }), 'mention_target_left', (d) => assert.equal(d, 'slot b'));
  await people.memberJoined(group(G1), [GONE]);
  assert.deepEqual(await check(people, { mentions: { midori: at(GONE) } }), { count: 1 });
  await people.memberLeft(group(G1), [MIDORI]);
  await refuses(check(people), 'mention_target_left');
});

test('検査の順(spec/people.md §5): 1 対 1 → 置き場 → 数 → 全員あて → 範囲 → 居ない → 出た', async () => {
  const closed = await make({ mentions: { inReplies: 'none' } });
  const direct = { type: 'user', id: OWNER };
  const many = Array.from({ length: 21 }, (_, i) => uid(i + 9000));
  const bigText = many.map((_, i) => `{s${i}}`).join('');
  const bigMentions = Object.fromEntries(many.map((id, i) => [`s${i}`, at(id)]));
  // 1 対 1 と、ほかの全部が重なっても 1 つ目の語。
  await refuses(check(closed.people, { conversation: direct, text: '{x}', mentions: { y: everyone } }), 'mention_not_in_direct');
  // 置き場の違いと、ほかが重なっても 2 つ目の語。
  await refuses(check(closed.people, { text: '{x}', mentions: { y: everyone, ...bigMentions } }), 'mention_slot_mismatch');
  // 数と、全員あて・範囲・居ないが重なっても 3 つ目の語。
  await refuses(check(closed.people, { text: bigText, mentions: bigMentions }), 'mention_limit');
  // 全員あて(切)と範囲と居ないが重なったら、全員あての語。
  await refuses(check(closed.people, { text: '{a}{b}', mentions: { a: everyone, b: at(STRANGER) } }), 'mention_all_disabled');
  // 範囲と居ないが重なったら、範囲の語。
  await refuses(check(closed.people, { text: '{b}', mentions: { b: at(STRANGER) } }), 'mention_out_of_scope');
  const open = await make();
  // 居ない人と出た人が両方 居たら、居ないの語。
  await refuses(check(open.people, { text: '{a}{b}', mentions: { a: at(GONE), b: at(STRANGER) } }), 'mention_target_unknown');
  await refuses(check(open.people, { text: '{a}{b}', mentions: { a: at(STRANGER), b: at(GONE) } }), 'mention_target_unknown');
});

test('断った時の説明に、本文・利用者の ID・置き場の値を入れない', async () => {
  const { people } = await make();
  const secret = 'SECRET-BODY-ZZZ';
  const errors = [];
  for (const input of [
    { text: `${secret} {midori} {sato}` },
    { text: `${secret} {midori`, mentions: { midori: at(MIDORI) } },
    { text: `${secret} {x}`, mentions: { x: at(STRANGER) } },
    { text: `${secret} {x}`, mentions: { x: at(GONE) } },
    { text: `${secret} {x}`, mentions: { x: everyone } },
    { text: `${secret} {x}`, mentions: { x: at(MIDORI) }, conversation: { type: 'user', id: OWNER } },
  ]) {
    await check(people, input).catch((err) => errors.push(err));
  }
  assert.equal(errors.length, 6);
  for (const err of errors) {
    const detail = err.detail ?? '';
    for (const id of [OWNER, MIDORI, SATO, GONE, STRANGER, G1]) assert.equal(detail.includes(id), false);
    assert.equal(detail.includes(secret), false);
  }
});

test('流れ込む本文: 長い文・改行・記号・絵文字の中の置き場も、正しく数える', async () => {
  const { people } = await make();
  const filler = '長い文。"引用" \'single\' \\ / <tag> & % $ 🍎👨‍👩‍👧\n2 行目\t'.repeat(60);
  const text = `${filler}{midori}${filler}{{x}}${filler}{sato}さん`;
  assert.equal(text.length > 3000, true);
  assert.deepEqual(await check(people, { text, mentions: { midori: at(MIDORI), sato: at(SATO) } }), { count: 2 });
  await refuses(check(people, { text: `${filler}{midori}${filler}{`, mentions: { midori: at(MIDORI) } }), 'answer_invalid');
});

test('検査は読むだけ: 名簿と記録を書き換えず、途中で止まった錠にも依らない', async () => {
  const { people, home } = await make({ mentions: { allowAll: true } });
  const rosterFile = join(home, 'state', 'roster', `${G1}.json`);
  const before = await readFile(rosterFile, 'utf8');
  await check(people);
  await check(people, { mentions: { midori: at(GONE) } }).catch(() => {});
  await check(people, { text: '{a}', mentions: { a: everyone } });
  assert.equal(await readFile(rosterFile, 'utf8'), before);
});

test('壊れた名簿では通さない(store_error)', async () => {
  const { people, home } = await make();
  await writeFile(join(home, 'state', 'roster', `${G1}.json`), '{"schema":"aafc-roster/1"}');
  await assert.rejects(check(people), (err) => {
    assert.equal(err.reason, 'store_error');
    return true;
  });
});
