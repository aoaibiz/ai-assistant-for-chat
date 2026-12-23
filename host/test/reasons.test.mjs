import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ReasonError, describe, exitFor, fail, fillNext, isReason, isReasonError, nextFor, words } from '../lib/core/reasons.mjs';

const SPEC = new URL('../../spec/', import.meta.url);
const reasonsJson = JSON.parse(readFileSync(new URL('reasons.json', SPEC), 'utf8'));
const cliMd = readFileSync(new URL('cli.md', SPEC), 'utf8');

// 実装の共通仕様 §8 の最初の一覧(50 語)。全部が reasons.json に在る事を照らす。
const FIRST_LIST = `signature_invalid envelope_signature_invalid duplicate_event unsupported_event_type unsupported_message_type
not_allowed not_addressed pairing_ok pairing_wrong_code pairing_expired pairing_locked join_owner_absent join_owner_unconfirmed
registered left merged answer_timeout answer_invalid answer_too_long mention_slot_mismatch mention_target_unknown
mention_target_left mention_limit mention_not_in_direct mention_all_disabled mention_out_of_scope reply_window_passed
reply_rejected push_cap_reached push_quota_unknown push_recipients_unknown push_failed proactive_disabled
proactive_out_of_scope context_unavailable context_timeout context_invalid person_unknown basis_missing rev_mismatch
config_invalid home_missing already_running token_issue_failed line_api_error bridge_auth_failed bridge_unreachable
worker_unreachable webhook_test_failed clock_skew`.split(/\s+/);

function section(md, heading) {
  const start = md.indexOf(`\n## ${heading}\n`);
  assert.notEqual(start, -1, `節が無い: ${heading}`);
  const end = md.indexOf('\n## ', start + 1);
  return md.slice(start, end === -1 ? md.length : end);
}

function reasonTable() {
  const rows = new Map();
  for (const line of section(cliMd, '理由の語の一覧').split('\n')) {
    const m = /^\| `([a-z_]+)` \| ([^|]+) \| ([^|]+) \|$/.exec(line);
    if (m) rows.set(m[1], { where: m[2].trim(), meaning: m[3].trim() });
  }
  return rows;
}

test('reasons.json の形: 語は重ならず、終了コードと次の命令の形が決まりどおり', () => {
  assert.equal(reasonsJson.schema, 'aafc-reasons/1');
  const seen = new Set();
  for (const r of reasonsJson.reasons) {
    assert.match(r.word, /^[a-z][a-z_]{1,40}$/);
    assert.ok(!seen.has(r.word), r.word);
    seen.add(r.word);
    assert.ok(Array.isArray(r.where) && r.where.length > 0, r.word);
    assert.ok(typeof r.meaning === 'string' && r.meaning.length > 0, r.word);
    assert.ok(r.exit === null || [2, 3, 4, 5, 6].includes(r.exit), r.word);
    assert.ok(r.next === null || r.next.startsWith('node host/bin/aafc.mjs'), r.word);
  }
  assert.deepEqual(words(), reasonsJson.reasons.map((r) => r.word));
});

test('reasons.json と cli.md の理由の語の一覧が 1 対 1(語と意味)', () => {
  const table = reasonTable();
  const fromJson = new Map(reasonsJson.reasons.map((r) => [r.word, r.meaning]));
  assert.deepEqual([...table.keys()].sort(), [...fromJson.keys()].sort());
  for (const [word, row] of table) assert.equal(row.meaning, fromJson.get(word), word);
});

test('cli.md の命令の節に出る理由の語は、全部 reasons.json に在る', () => {
  const body = section(cliMd, '2. 命令') + section(cliMd, '1. 共通の決まり') + section(cliMd, '付録 A: 部品の口');
  const found = new Set();
  for (const m of body.matchAll(/`([a-z]+(?:_[a-z]+)+)`/g)) found.add(m[1]);
  const known = new Set(words());
  const ignore = new Set(['text_file']);
  const missing = [...found].filter((w) => !known.has(w) && !ignore.has(w));
  assert.deepEqual(missing, []);
  // 命令が終わりに使う語(exit が null でない語)は、全部 命令の節か共通の節に書いてある。
  const unlisted = reasonsJson.reasons.filter((r) => r.exit !== null && !found.has(r.word)).map((r) => r.word);
  assert.deepEqual(unlisted, []);
});

test('実装の共通仕様 §8 の最初の一覧は全部 在る', () => {
  for (const w of FIRST_LIST) assert.ok(isReason(w), w);
  assert.equal(FIRST_LIST.length, 50);
});

test('ReasonError: 知らない語は作れない・終了コードと次の命令が付く', () => {
  assert.throws(() => new ReasonError('no_such_word'), TypeError);
  assert.throws(() => fail('rev_mismatch', 'state/people/x.json'), (e) => e instanceof ReasonError && e.reason === 'rev_mismatch' && e.exitCode === 5);
  const e = new ReasonError('usage_invalid', `改行\nと ${'長'.repeat(500)}`);
  assert.equal(e.exitCode, 2);
  assert.ok(!e.detail.includes('\n') && e.detail.length <= 200);
  assert.equal(new ReasonError('wait_timeout').exitCode, 6);
  assert.equal(new ReasonError('home_missing').next, 'node host/bin/aafc.mjs init');
  assert.equal(new ReasonError('proactive_disabled').next, null);
  assert.equal(new ReasonError('not_running').exitCode, 4);
  assert.equal(new ReasonError('push_cap_reached', null, { exit: 3, next: null }).exitCode, 3);
  assert.ok(isReasonError(e));
  assert.ok(!isReasonError(new Error('x')));
  assert.ok(!isReasonError(Object.assign(new Error('x'), { reason: 'no_such_word' })));
  assert.ok(isReasonError(Object.assign(new Error('rev_mismatch'), { reason: 'rev_mismatch' })));
  assert.equal(exitFor('store_busy'), 3);
  assert.equal(describe('merged').meaning, '開いている質問の追い打ちに束ねた');
});

test('次の命令の印を値で置き換える・分からない印は残す', () => {
  assert.equal(nextFor('rev_mismatch', { '利用者の ID': `U${'a'.repeat(32)}` }), `node host/bin/aafc.mjs people show U${'a'.repeat(32)}`);
  assert.equal(nextFor('answer_invalid', { 番号: 'q-20300112-031500-1a2b3c' }), 'node host/bin/aafc.mjs answer q-20300112-031500-1a2b3c --text-file <ファイル>');
  assert.equal(fillNext(null), null);
});
