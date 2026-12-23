import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { readJsonc, readText, worker, BridgeObject } from './support.mjs';

const config = readJsonc('../wrangler.jsonc');
const pkg = JSON.parse(readText('../package.json'));
const receiverSpec = readText('../../spec/webhook-receiver.md');
const facts = readText('../../spec/platform-facts.md');
const sourceFiles = readdirSync(new URL('../src/', import.meta.url)).filter((n) => n.endsWith('.js')).sort();
const sources = Object.fromEntries(sourceFiles.map((n) => [n, readText(`../src/${n}`)]));

test('wrangler.jsonc: 名前・入口・binding・Queue は spec/webhook-receiver.md と同じ', () => {
  assert.equal(config.name, 'ai-assistant-for-chat');
  assert.equal(config.main, 'src/index.js');
  assert.match(config.compatibility_date, /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/);
  assert.deepEqual(config.durable_objects.bindings, [{ name: 'BRIDGE', class_name: 'BridgeObject' }]);
  assert.deepEqual(config.queues.producers, [{ binding: 'EVENT_QUEUE', queue: 'ai-assistant-for-chat-events' }]);
  assert.equal(config.queues.consumers.length, 1);
  assert.equal(config.queues.consumers[0].queue, 'ai-assistant-for-chat-events');
  for (const name of ['ai-assistant-for-chat', 'ai-assistant-for-chat-events', 'EVENT_QUEUE', 'BridgeObject', 'BRIDGE', 'LINE_CHANNEL_SECRET', 'BRIDGE_SHARED_SECRET']) {
    assert.ok(receiverSpec.includes(`\`${name}\``), name);
  }
});

test('wrangler.jsonc: Durable Object は SQLite の形の宣言', () => {
  assert.deepEqual(config.exports, { BridgeObject: { type: 'durable-object', storage: 'sqlite' } });
  assert.equal(config.migrations, undefined, 'exports と migrations は同時に使えない');
});

test('wrangler.jsonc: 再送の回数は公式の上限の内で、待ちの既定は 30 秒', () => {
  const consumer = config.queues.consumers[0];
  const row = facts.split('\n').find((line) => line.includes('Queues の再送'));
  assert.ok(row, 'platform-facts.md の Queues の再送の行');
  const limit = Number(/再送は ([0-9]+) 回まで/.exec(row)[1]);
  assert.equal(consumer.max_retries, limit);
  assert.equal(consumer.retry_delay, 30);
  assert.equal(consumer.dead_letter_queue, undefined);
});

test('wrangler.jsonc: 記録に query・要求の中身を出さない観測の設定', () => {
  assert.equal(config.observability.enabled, true);
  assert.equal(config.observability.redact_query_string, true);
  assert.equal(config.observability.logs.invocation_logs, false);
});

test('wrangler.jsonc: アカウントの ID・公開の名前・平文の値を書かない', () => {
  for (const key of ['account_id', 'routes', 'route', 'vars', 'zone_id', 'kv_namespaces', 'd1_databases']) {
    assert.equal(Object.hasOwn(config, key), false, key);
  }
  const text = readText('../wrangler.jsonc');
  assert.doesNotMatch(text, /[0-9a-f]{32}/);
});

test('package.json: ESM・依存は置く道具だけ・版は固定', () => {
  assert.equal(pkg.type, 'module');
  assert.equal(pkg.dependencies, undefined);
  assert.deepEqual(Object.keys(pkg.devDependencies), ['wrangler']);
  assert.match(pkg.devDependencies.wrangler, /^[0-9]+\.[0-9]+\.[0-9]+$/);
});

test('受け取り役のコードと設定に、送信の鍵の名前が 1 つも無い', () => {
  const sendKeyNames = [
    'LINE_CHANNEL_ACCESS_TOKEN',
    'CHANNEL_ACCESS_TOKEN',
    'channel-access-token',
    'ACCESS_TOKEN',
    'access_token',
    'accessToken',
    'assertion-private-key',
    'client_assertion',
    'PRIVATE_KEY',
    'privateKey',
    'private-key',
    'Authorization',
    'Bearer',
    'api.line.me',
    'oauth2',
  ];
  const texts = { ...sources, 'wrangler.jsonc': readText('../wrangler.jsonc'), 'package.json': readText('../package.json') };
  let count = 0;
  const found = [];
  for (const [file, text] of Object.entries(texts)) {
    const lower = text.toLowerCase();
    for (const name of sendKeyNames) {
      let at = lower.indexOf(name.toLowerCase());
      while (at >= 0) {
        count += 1;
        found.push(`${file}:${name}`);
        at = lower.indexOf(name.toLowerCase(), at + 1);
      }
    }
  }
  assert.equal(Object.keys(texts).length, 5, '数えた file: src の 3 本・wrangler.jsonc・package.json');
  assert.equal(count, 0, found.join(' '));
});

test('受け取り役が読む env は、秘密 2 つと binding 2 つだけ', () => {
  const used = new Set();
  for (const text of Object.values(sources)) {
    for (const m of text.matchAll(/env\.([A-Za-z_][A-Za-z0-9_]*)/g)) used.add(m[1]);
  }
  assert.deepEqual([...used].sort(), ['BRIDGE', 'BRIDGE_SHARED_SECRET', 'EVENT_QUEUE', 'LINE_CHANNEL_SECRET']);
});

test('入口のモジュールが export するのは、処理の受け手と Durable Object の class だけ', async () => {
  const mod = await import('../src/index.js');
  assert.deepEqual(Object.keys(mod).sort(), ['BridgeObject', 'default']);
  assert.equal(typeof worker.fetch, 'function');
  assert.equal(typeof worker.queue, 'function');
  assert.equal(mod.BridgeObject, BridgeObject);
  for (const method of ['fetch', 'webSocketMessage', 'webSocketClose', 'webSocketError']) {
    assert.equal(typeof BridgeObject.prototype[method], 'function', method);
  }
});

test('受け取り役のコードは body と秘密を記録へ渡さない(console へ渡す値は理由の語の記録だけ)', () => {
  for (const [file, text] of Object.entries(sources)) {
    const calls = [...text.matchAll(/console\.[a-z]+\((.*)\);/g)].map((m) => m[1].trim());
    assert.ok(file !== 'index.js' || calls.length === 1, 'index.js の記録の口は 1 つ');
    for (const args of calls) assert.equal(args, 'JSON.stringify({ outcome, ...fields })', `${file}: ${args}`);
  }
});
