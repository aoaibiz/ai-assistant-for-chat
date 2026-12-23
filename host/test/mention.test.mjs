import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createMention } from '../lib/parts/mention.mjs';

const BOT = 'U' + 'b'.repeat(32);
const OTHER = 'U' + 'c'.repeat(32);
const CLI_MD = readFileSync(new URL('../../spec/cli.md', import.meta.url), 'utf8');

const mention = createMention({});
const ask = (message, botUserId = BOT, callNames = []) => mention.isAddressed(message, botUserId, callNames);

function msg(text, mentionees) {
  return mentionees === undefined ? { type: 'text', text } : { type: 'text', text, mention: { mentionees } };
}
const self = { index: 0, length: 4, type: 'user', userId: BOT, isSelf: true };
const person = { index: 5, length: 4, type: 'user', userId: OTHER, isSelf: false };
const everyone = { index: 0, length: 4, type: 'all' };

test('部品の口: createMention は isAddressed(message, botUserId, callNames) だけを持ち、付録の書き方と同じ', () => {
  assert.deepEqual(Object.keys(mention), ['isAddressed']);
  assert.equal(mention.isAddressed.length, 3);
  assert.ok(CLI_MD.includes('`isAddressed(message, botUserId, callNames)`'));
  assert.ok(Object.isFrozen(mention));
});

test('通る: isSelf が true の相手が居れば呼ばれた(bot の ID を渡さなくても)', () => {
  assert.equal(ask(msg('@アシスタント こんにちは', [self]), null), true);
  assert.equal(ask(msg('@アシスタント @みどり', [self, person]), BOT), true);
  assert.equal(ask(msg('@みどり @アシスタント', [person, self]), BOT), true);
});

test('断られる: 全員あてだけ・人へのメンションだけ・メンション無しでは呼ばれていない', () => {
  assert.equal(ask(msg('@All 今日は集合', [everyone])), false);
  assert.equal(ask(msg('@みどり これ', [person])), false);
  assert.equal(ask(msg('ただの発話')), false);
  assert.equal(ask(msg('ただの発話', [])), false);
});

test('isSelf の欄が無い形: 相手の ID が bot の ID の時だけ呼ばれた', () => {
  const legacyBot = { index: 0, length: 4, type: 'user', userId: BOT };
  const legacyOther = { index: 0, length: 4, type: 'user', userId: OTHER };
  assert.equal(ask(msg('@a', [legacyBot])), true);
  assert.equal(ask(msg('@a', [legacyOther])), false);
  assert.equal(ask(msg('@a', [legacyBot]), null), false);
  assert.equal(ask(msg('@a', [legacyBot]), ''), false);
  assert.equal(ask(msg('@a', [{ index: 0, length: 4, type: 'user' }]), BOT), false);
  assert.equal(ask(msg('@a', [{ index: 0, length: 4, type: 'all', userId: BOT }]), BOT), false);
});

test('isSelf の欄が在る形では、ID の一致を見ない(欄の在る物が false なら呼ばれていない)', () => {
  const selfFalseWithBotId = { index: 0, length: 4, type: 'user', userId: BOT, isSelf: false };
  assert.equal(ask(msg('@a', [selfFalseWithBotId])), false);
  assert.equal(ask(msg('@a', [{ index: 0, length: 4, type: 'user', userId: BOT, isSelf: 'true' }])), false);
  assert.equal(ask(msg('@a', [{ index: 0, length: 4, type: 'user', userId: BOT, isSelf: 1 }])), false);
});

test('呼び名: 本文に在れば呼ばれた(NFKC で直し、英字の大小を区別しない)', () => {
  assert.equal(ask(msg('アシスタント、予定を教えて'), BOT, ['アシスタント']), true);
  assert.equal(ask(msg('ＡＳＳＩＳＴＡＮＴ 予定は?'), BOT, ['assistant']), true);
  assert.equal(ask(msg('hey Assistant'), BOT, ['ＡＳＳＩＳＴＡＮＴ']), true);
  assert.equal(ask(msg('ｱｼｽﾀﾝﾄ 予定は?'), BOT, ['アシスタント']), true);
  assert.equal(ask(msg('①番の件'), BOT, ['1番']), true);
  assert.equal(ask(msg('予定を教えて'), BOT, ['アシスタント']), false);
  assert.equal(ask(msg('アシ スタント'), BOT, ['アシスタント']), false);
});

test('呼び名: 空の語・空白だけの語・文字列でない語は無視し、呼び名の一覧でない物も断る', () => {
  assert.equal(ask(msg('何か言った'), BOT, ['']), false);
  assert.equal(ask(msg('何か 言った'), BOT, ['   ']), false);
  assert.equal(ask(msg('何か言った'), BOT, [null, 3, {}, undefined]), false);
  assert.equal(ask(msg('アシスタント'), BOT, 'アシスタント'), false);
  assert.equal(ask(msg('アシスタント'), BOT, null), false);
  assert.equal(ask(msg('アシスタント'), BOT, [null, 'アシスタント']), true);
});

test('全員あてがあっても、呼び名が本文に在れば呼ばれた(全員あて「だけ」では呼ばれない)', () => {
  assert.equal(ask(msg('@All アシスタント 集合', [everyone]), BOT, ['アシスタント']), true);
  assert.equal(ask(msg('@All 集合', [everyone]), BOT, ['アシスタント']), false);
});

test('形の崩れた入力でも投げずに false: message が無い・本文が文字列でない・mentionees が配列でない・中身が物でない', () => {
  assert.equal(ask(undefined), false);
  assert.equal(ask(null), false);
  assert.equal(ask({}), false);
  assert.equal(ask({ type: 'text', text: 42 }, BOT, ['4']), false);
  assert.equal(ask({ type: 'text', text: 'x', mention: { mentionees: 'bot' } }), false);
  assert.equal(ask({ type: 'text', text: 'x', mention: { mentionees: [null, 'a', 3, []] } }), false);
  assert.equal(ask({ type: 'text', text: 'x', mention: null }), false);
});

test('記号・改行・中かっこ・長い文が入った本文でも判定できる', () => {
  const tricky = `{{x}} {名前} "引用" \\ / <tag> & % $ 改行\n2 行目\r\n🍎👨‍👩‍👧 `;
  assert.equal(ask(msg(`${tricky} アシスタント ${tricky}`), BOT, ['アシスタント']), true);
  assert.equal(ask(msg(tricky), BOT, ['{名前}']), true);
  assert.equal(ask(msg(tricky), BOT, ['{{y}}']), false);
  const long = 'あ'.repeat(200000);
  assert.equal(ask(msg(`${long}アシスタント`), BOT, ['アシスタント']), true);
  assert.equal(ask(msg(long), BOT, ['アシスタント']), false);
});

test('判定は引数を書き換えない', () => {
  const message = msg('アシスタント', [self, everyone]);
  const names = ['アシスタント'];
  const before = JSON.stringify([message, names]);
  ask(message, BOT, names);
  assert.equal(JSON.stringify([message, names]), before);
});
