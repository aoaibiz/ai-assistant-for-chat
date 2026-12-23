import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStore } from '../lib/core/store.mjs';
import {
  OFFICIAL_API_BASE,
  defaultConfig,
  getPath,
  isOfficialApiBase,
  loadConfig,
  mergeConfig,
  requireConfig,
  resolveHome,
} from '../lib/core/config.mjs';
import { createClock, monthWithOffset, parseNow } from '../lib/core/clock.mjs';

const made = [];
after(async () => {
  for (const dir of made) await rm(dir, { recursive: true, force: true });
});

async function makeHome({ mark = true } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'aafc-config-'));
  made.push(home);
  if (mark) await writeFile(join(home, '.test-home'), '');
  return home;
}

async function writeConfig(home, value) {
  await writeFile(join(home, 'config.json'), JSON.stringify(value));
}

test('既定の値: schema だけの設定は既定の値で埋まる', async () => {
  const home = await makeHome();
  await writeConfig(home, { schema: 'aafc-config/1' });
  const config = await loadConfig(home, { store: createStore(home) });
  assert.equal(config.handoff.waitLimitMs, 1800000);
  assert.equal(config.delivery.replyWindowMs, 55000);
  assert.equal(config.push.capRatio, 0.9);
  assert.equal(config.access.autoRegisterOnJoin, 'owner-present');
  assert.equal(config.proactive.scope, 'none');
  assert.equal(config.retention.lineProfileHours, 24);
  assert.equal(config.line.apiBase, OFFICIAL_API_BASE);
  assert.ok(isOfficialApiBase(config));
  assert.ok(Object.isFrozen(config) && Object.isFrozen(config.access.callNames));
  assert.deepEqual(defaultConfig().messages.onJoin, '');
});

test('重ね方: 物は鍵ごと・配列は置き換え・知らない鍵は残る', () => {
  const merged = mergeConfig({ schema: 'aafc-config/1', access: { callNames: ['アシスタント'] }, extra: { a: 1 } });
  assert.deepEqual(merged.access.callNames, ['アシスタント']);
  assert.equal(merged.access.groupReplyMode, 'mention-only');
  assert.deepEqual(merged.extra, { a: 1 });
  assert.equal(getPath(merged, 'access.groupReplyMode'), 'mention-only');
  assert.equal(getPath(merged, 'no.such'), undefined);
});

test('形の違う設定は config_invalid(detail は場所と規則だけで値を出さない)', async () => {
  const home = await makeHome();
  const cases = [
    [{ schema: 'aafc-config/1', access: { groupReplyMode: 'everyone-secret-mode' } }, 'access.groupReplyMode enum'],
    [{ schema: 'aafc-config/1', handoff: { waitLimitMs: 10 } }, 'handoff.waitLimitMs minimum'],
    [{ schema: 'aafc-config/1', push: { capRatio: 1.5 } }, 'push.capRatio maximum'],
    [{ schema: 'aafc-config/1', retention: { lineProfileHours: 48 } }, 'retention.lineProfileHours maximum'],
    [{ schema: 'aafc-config/9' }, 'schema const'],
    [{ schema: 'aafc-config/1', bridge: { url: 'http://example.com/bridge' } }, 'bridge.url pattern'],
    [{ schema: 'aafc-config/1', messages: { paired: 'x'.repeat(5001) } }, 'messages.paired maxLength'],
  ];
  for (const [value, detail] of cases) {
    await writeConfig(home, value);
    await assert.rejects(loadConfig(home), (e) => e.reason === 'config_invalid' && e.detail === detail && !e.detail.includes('secret-mode'));
  }
});

test('値に記号・改行・長い文が在っても読める', async () => {
  const home = await makeHome();
  const paired = `登録しました。\n記号 "{}" \\ <> & 🍎 ${'あ'.repeat(4900)}`;
  await writeConfig(home, { schema: 'aafc-config/1', messages: { paired }, access: { callNames: ['アシスタント', 'assistant{1}'] } });
  const config = await loadConfig(home);
  assert.equal(config.messages.paired, paired);
});

test('要る鍵と置き場: config_invalid と home_missing', async () => {
  const home = await makeHome();
  await writeConfig(home, { schema: 'aafc-config/1', bridge: { url: 'wss://example.com/bridge' } });
  await assert.rejects(loadConfig(home, { require: ['bridge.url', 'line.channelId'] }), (e) => e.reason === 'config_invalid' && e.detail === 'line.channelId required');
  assert.throws(() => requireConfig(mergeConfig({}), ['bridge.url']), (e) => e.reason === 'config_invalid');
  const empty = await makeHome();
  await assert.rejects(loadConfig(empty), (e) => e.reason === 'config_invalid' && e.detail === 'config.json missing');
  await assert.rejects(loadConfig(join(empty, 'nope')), (e) => e.reason === 'home_missing');
  await writeFile(join(empty, 'config.json'), '{"schema":');
  await assert.rejects(loadConfig(empty), (e) => e.reason === 'config_invalid');
});

test('置き場の決め方: AAFC_HOME が先・無ければ home の下の .ai-assistant-for-chat', () => {
  assert.equal(resolveHome({ AAFC_HOME: join(tmpdir(), 'x') }), join(tmpdir(), 'x'));
  assert.equal(resolveHome({}, () => join(tmpdir(), 'user')), join(tmpdir(), 'user', '.ai-assistant-for-chat'));
});

test('時刻: AAFC_NOW は .test-home の印と AAFC_TEST_MODE=1 が揃った時だけ効く', async () => {
  const marked = await makeHome();
  const unmarked = await makeHome({ mark: false });
  const fixed = '2030-01-12T03:15:00.000Z';
  const on = createClock({ home: marked, env: { AAFC_TEST_MODE: '1', AAFC_NOW: fixed } });
  assert.equal(on.testMode, true);
  assert.equal(on.iso(), fixed);
  assert.equal(on.day(), '2030-01-12');
  assert.equal(on.month(540), '2030-01');
  assert.match(on.newId('q'), /^q-20300112-031500-[0-9a-f]{6}$/);
  for (const [home, env] of [
    [unmarked, { AAFC_TEST_MODE: '1', AAFC_NOW: fixed }],
    [marked, { AAFC_TEST_MODE: '0', AAFC_NOW: fixed }],
    [marked, { AAFC_NOW: fixed }],
  ]) {
    const clock = createClock({ home, env });
    assert.equal(clock.testMode, false);
    assert.notEqual(clock.iso(), fixed);
    assert.ok(Math.abs(clock.nowMs() - Date.now()) < 5000);
  }
  const env = { AAFC_TEST_MODE: '1', AAFC_NOW: String(Date.parse(fixed) + 60000) };
  const moving = createClock({ home: marked, env });
  assert.equal(moving.iso(), '2030-01-12T03:16:00.000Z');
  env.AAFC_NOW = '2030-02-28T23:30:00.000Z';
  assert.equal(moving.month(0), '2030-02');
  assert.equal(moving.month(540), '2030-03');
  env.AAFC_NOW = 'not-a-time';
  assert.throws(() => moving.now(), (e) => e.reason === 'usage_invalid');
  assert.ok(Number.isNaN(parseNow('2030/01/12')));
  assert.equal(monthWithOffset(new Date('2030-12-31T15:00:00.000Z'), 540), '2031-01');
  assert.throws(() => on.newId('x'), TypeError);
});
