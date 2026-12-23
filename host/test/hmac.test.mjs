import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BRIDGE_AUTH_PREFIX,
  bridgeAuthMessage,
  hmacSha256Base64,
  newRetryKey,
  randomBase64,
  safeEqual,
  sha256Hex,
  verifyBridgeAuth,
  verifySignature,
} from '../lib/core/hmac.mjs';
import { createStore } from '../lib/core/store.mjs';
import { createClock } from '../lib/core/clock.mjs';
import { createLog, redactText, MASK } from '../lib/core/log.mjs';
import { createSchema } from '../lib/core/schema.mjs';

// 作り物の鍵は文字を分けて組み立てる。
const FAKE_SECRET = ['fake', 'bridge', 'secret', 'A'.repeat(12)].join('-');
const FAKE_JWT = ['ey', 'J', 'hbGciOiJSUzI1NiJ9', '.', 'ey', 'JzdWIiOiIxIn0', '.', 'c2lnbmF0dXJlLXBhcnQ'].join('');
const FAKE_PEM = ['-----BEGIN ', 'PRIVATE KEY', '-----\nMIIfake\n-----END ', 'PRIVATE KEY', '-----'].join('');

function sink() {
  const chunks = [];
  return { write: (s) => chunks.push(String(s)), text: () => chunks.join('') };
}

test('HMAC-SHA256 の Base64: RFC 4231 の例と同じ', () => {
  // RFC 4231 の試験の例 2 の値(16 字ずつに分けて書く)。
  const vector = ['5bdcc146bf60754e', '6a042426089575c7', '5a003f089d273983', '9dec58b964ec3843'].join('');
  const expected = Buffer.from(vector, 'hex').toString('base64');
  assert.equal(hmacSha256Base64('Jefe', 'what do ya want for nothing?'), expected);
  assert.throws(() => hmacSha256Base64('', 'x'), TypeError);
  assert.throws(() => hmacSha256Base64(FAKE_SECRET, null), TypeError);
});

test('Webhook と封筒の署名: 生の body のまま比べ、1 字でも違えば通らない', () => {
  const body = JSON.stringify({ destination: 'U' + 'b'.repeat(32), events: [{ type: 'message', message: { type: 'text', text: 'こんにちは\n"記号" {x} 🍎' } }] });
  const sig = hmacSha256Base64(FAKE_SECRET, body);
  assert.ok(verifySignature(FAKE_SECRET, body, sig));
  assert.ok(!verifySignature(FAKE_SECRET, body.replace('こんにちは', 'こんばんは'), sig));
  assert.ok(!verifySignature(FAKE_SECRET, JSON.stringify(JSON.parse(body), null, 1), sig));
  assert.ok(!verifySignature(`${FAKE_SECRET}x`, body, sig));
  assert.ok(!verifySignature(FAKE_SECRET, body, sig.slice(0, -2)));
  assert.ok(!verifySignature(FAKE_SECRET, body, ''));
  assert.ok(!verifySignature(FAKE_SECRET, body, undefined));
  assert.ok(!verifySignature(FAKE_SECRET, undefined, sig));
});

test('時間差の出ない比べ方: 長さの違い・型の違いは false', () => {
  assert.ok(safeEqual('abc', 'abc'));
  assert.ok(!safeEqual('abc', 'abd'));
  assert.ok(!safeEqual('abc', 'abcd'));
  assert.ok(!safeEqual('abc', null));
  assert.ok(!safeEqual(1, 1));
});

test('橋の認証: 時刻のずれは 120 秒まで・鍵が違えば bridge_auth_failed', () => {
  const now = Date.parse('2030-01-12T03:15:00.000Z');
  const msg = bridgeAuthMessage(FAKE_SECRET, now);
  assert.equal(msg.type, 'auth');
  assert.equal(msg.v, 1);
  assert.equal(msg.sig, hmacSha256Base64(FAKE_SECRET, `${BRIDGE_AUTH_PREFIX}${now}`));
  assert.deepEqual(verifyBridgeAuth(FAKE_SECRET, msg, now + 120000), { ok: true });
  assert.deepEqual(verifyBridgeAuth(FAKE_SECRET, msg, now - 120000), { ok: true });
  assert.deepEqual(verifyBridgeAuth(FAKE_SECRET, msg, now + 120001), { ok: false, reason: 'clock_skew' });
  assert.deepEqual(verifyBridgeAuth(`${FAKE_SECRET}-other`, msg, now), { ok: false, reason: 'bridge_auth_failed' });
  assert.deepEqual(verifyBridgeAuth(FAKE_SECRET, { ...msg, v: 2 }, now), { ok: false, reason: 'bridge_auth_failed' });
  assert.deepEqual(verifyBridgeAuth(FAKE_SECRET, { ...msg, ts: String(now) }, now), { ok: false, reason: 'bridge_auth_failed' });
  assert.deepEqual(verifyBridgeAuth(FAKE_SECRET, { ...msg, ts: now + 1 }, now), { ok: false, reason: 'bridge_auth_failed' });
  assert.deepEqual(verifyBridgeAuth(FAKE_SECRET, null, now), { ok: false, reason: 'bridge_auth_failed' });
  assert.throws(() => bridgeAuthMessage(FAKE_SECRET, -1), TypeError);
});

test('乱数と sha256 の形', () => {
  assert.match(newRetryKey(), /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.equal(Buffer.from(randomBase64(32), 'base64').length, 32);
  const abcDigest = ['ba7816bf8f01cfea', '414140de5dae2223', 'b00361a396177a9c', 'b410ff61f20015ad'].join('');
  assert.equal(sha256Hex('abc'), abcDigest);
});

test('値を出さない: 診断の文と記録から、伏せる値・JWT・秘密鍵・置き場の絶対 path を消す', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'aafc-log-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  await writeFile(join(home, '.test-home'), '');
  const store = createStore(home);
  const clock = createClock({ home, env: { AAFC_TEST_MODE: '1', AAFC_NOW: '2030-01-12T03:15:00.000Z' } });
  const err = sink();
  const log = createLog({ store, clock, schema: createSchema(), stderr: err, home });
  log.addSecret(FAKE_SECRET);
  log.diag('warn', `橋の鍵 ${FAKE_SECRET} と token ${FAKE_JWT} と Bearer ${'t'.repeat(30)}`, {
    file: join(home, 'secrets', 'x'),
    where: { dir: join(home, 'state') },
    pem: FAKE_PEM,
  });
  const text = err.text();
  // 置き場の path は、そのままの形・JSON の中の形(区切りが \\)・/ 区切りの形のどれでも出ない。
  const homeForms = [home, JSON.stringify(home).slice(1, -1), home.split('\\').join('/')];
  for (const leaked of [FAKE_SECRET, FAKE_JWT, 't'.repeat(30), 'MIIfake', ...homeForms]) assert.ok(!text.includes(leaked), leaked.slice(0, 8));
  assert.ok(text.includes(MASK));
  // 伏せた後に残る相対の部分の区切りは OS の区切りのまま(Linux と macOS は /・Windows は \)。
  assert.match(text, /\$AAFC_HOME[\\/]secrets[\\/]x/);
  assert.match(text, /\$AAFC_HOME(\\\\|\/)state/);

  // OS によらず、Windows の形と POSIX の形の置き場を、区切り・JSON の形・大文字小文字の違いまで伏せる。
  const winHome = ['C', ['Users', 'someone', 'AppData', 'aafc-home'].join('\\')].join(':\\');
  const back = '\\';
  for (const sample of [
    [winHome, 'secrets', 'x'].join(back),
    JSON.stringify({ f: [winHome, 'state'].join(back) }),
    [winHome.split(back).join('/'), 'state'].join('/'),
    [winHome.toLowerCase(), 'state'].join(back),
    [winHome.toUpperCase(), 'state'].join(back),
  ]) {
    const masked = redactText(sample, { home: winHome });
    assert.ok(masked.includes('$AAFC_HOME') && !masked.toLowerCase().includes('someone'), masked);
  }
  const posixHome = ['', 'srv', 'aafc-home'].join('/');
  assert.equal(redactText(`a ${posixHome}/state/x.json b`, { home: posixHome }), 'a $AAFC_HOME/state/x.json b');
  assert.equal(redactText(JSON.stringify(`${posixHome}/x`), { home: `${posixHome}/` }), '"$AAFC_HOME/x"');

  const row = await log.event({
    type: 'message',
    sourceType: 'group',
    conversationId: 'C' + 'c'.repeat(32),
    userId: 'U' + 'a'.repeat(32),
    webhookEventId: '01HXXEVENT',
    isRedelivery: false,
    outcome: 'not_addressed',
    text: '本文は記録に入れない',
    message: { text: '本文' },
    detail: `鍵 ${FAKE_SECRET}\n改行`,
  });
  assert.ok(!('text' in row) && !('message' in row));
  const saved = await readFile(join(home, 'state', 'log', 'events-2030-01.jsonl'), 'utf8');
  assert.ok(!saved.includes('本文') && !saved.includes(FAKE_SECRET));
  assert.equal(JSON.parse(saved.trim()).outcome, 'not_addressed');
  assert.equal(JSON.parse(saved.trim()).at, '2030-01-12T03:15:00.000Z');
  await assert.rejects(log.event({ type: 'message', outcome: 'Bad Word!' }), (e) => e.reason === 'internal_error');
  assert.equal(redactText('x', {}), 'x');
});
