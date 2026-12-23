// 人の役が使う命令口(sim-cli.mjs)。実際に子の process として起こして、出力と終了コードを確かめる。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import net from 'node:net';
import { keyPair, publicJwk, LOCAL } from './support.mjs';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'sim-cli.mjs');

function run(args, { env = {} } = {}) {
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, ...args], { env: { PATH: process.env.PATH, ...env }, timeout: 20000 }, (err, stdout, stderr) => {
      let json = null;
      try {
        json = JSON.parse(stdout.trim().split('\n').pop());
      } catch {
        json = null;
      }
      resolve({ code: err ? err.code : 0, stdout, stderr, json });
    });
  });
}

async function startServer(extra = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'line-sim-cli-'));
  const child = spawn(process.execPath, [CLI, 'serve', '--seed', 'cli-1', '--work-dir', dir, ...extra], { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  const first = await new Promise((resolve, reject) => {
    child.stdout.on('data', (c) => {
      out += c;
      if (out.includes('\n')) resolve(JSON.parse(out.split('\n')[0]));
    });
    child.once('error', reject);
    child.once('exit', () => reject(new Error('the server exited early')));
  });
  const exited = new Promise((resolve) => child.once('exit', (code) => resolve(code)));
  return { dir, child, first, origin: first.origin, exited };
}

async function stopServer(s) {
  if (s.child.exitCode === null) s.child.kill('SIGTERM');
  await s.exited;
  fs.rmSync(s.dir, { recursive: true, force: true });
}

test('serve は 1 行の JSON で宛先を知らせ、sim-info.json を置き場に書く。shutdown で止まり、終了コードは 0', async () => {
  const s = await startServer();
  try {
    assert.equal(s.first.ok, true);
    assert.match(s.origin, new RegExp('^http' + ':' + '//' + LOCAL.replaceAll('.', '\\.') + ':[0-9]+$'));
    assert.equal(s.first.infoFile, 'sim-info.json');
    const info = JSON.parse(fs.readFileSync(path.join(s.dir, 'sim-info.json'), 'utf8'));
    assert.equal(info.origin, s.origin);
    const health = await run(['health', '--sim', s.origin]);
    assert.equal(health.code, 0);
    assert.deepEqual(health.json, { ok: true, alive: true });
    const stop = await run(['shutdown', '--sim', s.origin]);
    assert.equal(stop.code, 0);
    assert.equal(await s.exited, 0);
    const after = await run(['health', '--sim', s.origin]);
    assert.equal(after.code, 3);
    assert.equal(after.json.reason, 'sim_unreachable');
  } finally {
    await stopServer(s);
  }
});

test('人の役の一連の流れ: チャネル・利用者・グループ・招待・発話・時刻・記録の読み出し(全部 JSON・終了コード 0)', async () => {
  const s = await startServer();
  try {
    const sim = ['--sim', s.origin];
    const ch = (await run(['channel', 'create', '--name', '窓口', '--allow-join-groups', ...sim])).json;
    assert.match(ch.channelId, /^[0-9]{10}$/);
    const u1 = (await run(['user', 'create', '--name', '持ち主', ...sim])).json.userId;
    const u2 = (await run(['user', 'create', '--name', 'みどり', ...sim])).json.userId;
    const g = (await run(['group', 'create', '--name', '週末', '--member', u1, '--member', u2, ...sim])).json.chatId;
    assert.equal((await run(['group', 'show', g, ...sim])).json.members.length, 2);
    const invite = await run(['bot', 'invite', ch.channelId, g, ...sim]);
    assert.equal(invite.code, 0);
    assert.deepEqual(invite.json.delivery, { sent: false, reason: 'webhook_disabled' });
    assert.equal((await run(['channel', 'webhook-use', ch.channelId, 'on', ...sim])).json.useWebhook, true);
    assert.equal((await run(['channel', 'webhook-url', ch.channelId, 'https' + '://hooks.example.com/x', ...sim])).code, 0);
    assert.equal((await run(['channel', 'show', ch.channelId, ...sim])).json.webhookEndpoint, 'https' + '://hooks.example.com/x');
    const said = await run(['say', '--chat', g, '--user', u1, '--mention-bot', '--text', '予定は?', ...sim]);
    assert.equal(said.code, 0);
    const events = (await run(['events', ch.channelId, ...sim])).json.events;
    assert.deepEqual(events.map((e) => e.event.type), ['join', 'message']);
    assert.equal(events[1].event.message.text, '@窓口 予定は?');
    assert.equal((await run(['say', '--chat', g, '--user', u2, '--mention', u1, '--text', 'どう?', ...sim])).code, 0);
    assert.equal((await run(['say', '--chat', g, '--user', u1, '--parts', JSON.stringify([{ mention: 'all' }, ' 集合']), ...sim])).code, 0);
    assert.equal((await run(['member', 'leave', g, u2, ...sim])).code, 0);
    assert.equal((await run(['member', 'join', g, u2, ...sim])).code, 0);
    const redo = await run(['redeliver', events[1].event.webhookEventId, ...sim]);
    assert.equal(redo.code, 0);
    assert.equal((await run(['advance', '--minutes', '2', ...sim])).code, 0);
    assert.equal((await run(['friend', 'add', ch.channelId, u1, ...sim])).code, 0);
    assert.equal((await run(['say', '--channel', ch.channelId, '--user', u1, '--text', 'こんにちは', ...sim])).code, 0);
    assert.equal((await run(['friend', 'block', ch.channelId, u1, ...sim])).code, 0);
    assert.equal((await run(['channel', 'quota', ch.channelId, '--type', 'limited', '--value', '9', ...sim])).json.value, 9);
    assert.equal((await run(['channel', 'api', ch.channelId, 'groupSummary', 'off', ...sim])).code, 0);
    assert.equal((await run(['channel', 'allow-join', ch.channelId, 'off', ...sim])).json.allowJoinGroups, false);
    assert.equal((await run(['bot', 'remove', ch.channelId, g, ...sim])).code, 0);
    assert.deepEqual((await run(['sent', ch.channelId, ...sim])).json.sent, []);
    assert.equal((await run(['usage', ch.channelId, ...sim])).json.totalUsage, 0);
    assert.deepEqual((await run(['requests', ch.channelId, ...sim])).json.requests, []);
    assert.equal((await run(['fail-next', '--route', 'push', '--status', '503', '--times', '2', '--after', ...sim])).code, 0);
    assert.equal((await run(['clear-failures', ...sim])).code, 0);
    assert.equal((await run(['info', ...sim])).json.origin, s.origin);
  } finally {
    await run(['shutdown', '--sim', s.origin]);
    await stopServer(s);
  }
});

test('宛先は環境変数 LINE_SIM_ORIGIN でも渡せる。無ければ 2(使い方の誤り)', async () => {
  const s = await startServer();
  try {
    const viaEnv = await run(['health'], { env: { LINE_SIM_ORIGIN: s.origin } });
    assert.equal(viaEnv.code, 0);
    const none = await run(['health']);
    assert.equal(none.code, 2);
    assert.equal(none.json.reason, 'usage');
  } finally {
    await run(['shutdown', '--sim', s.origin]);
    await stopServer(s);
  }
});

test('channel create --secret-file: ファイルの 1 行をチャネルシークレットに使い、画面には出さない', async () => {
  const s = await startServer();
  try {
    const sim = ['--sim', s.origin];
    const given = 'cd'.repeat(16);
    const file = path.join(s.dir, 'given-secret');
    fs.writeFileSync(file, given + '\n', { mode: 0o600 });
    const made = await run(['channel', 'create', '--secret-file', file, ...sim]);
    assert.equal(made.code, 0);
    assert.equal(made.stdout.includes(given) || made.stderr.includes(given), false);
    const wrote = await run(['channel', 'secret-file', made.json.channelId, '--out', 'secrets/check.txt', ...sim]);
    assert.equal(wrote.code, 0);
    assert.equal(fs.readFileSync(path.join(s.dir, 'secrets', 'check.txt'), 'utf8').trim(), given);
  } finally {
    await run(['shutdown', '--sim', s.origin]);
    await stopServer(s);
  }
});

test('チャネルのシークレットは画面に出さず、secret-file で置き場の中のファイルへ書く(0600)。外へ出る指定は終了コード 4', async () => {
  const s = await startServer();
  try {
    const sim = ['--sim', s.origin];
    const ch = (await run(['channel', 'create', ...sim])).json;
    const created = await run(['channel', 'show', ch.channelId, ...sim]);
    assert.equal('secret' in created.json, false);
    const wrote = await run(['channel', 'secret-file', ch.channelId, '--out', 'secrets/channel-secret.txt', ...sim]);
    assert.equal(wrote.code, 0);
    assert.deepEqual(wrote.json, { ok: true, file: 'secrets/channel-secret.txt' });
    const secret = fs.readFileSync(path.join(s.dir, 'secrets', 'channel-secret.txt'), 'utf8');
    assert.match(secret, /^[0-9a-f]{32}$/);
    assert.equal(wrote.stdout.includes(secret) || wrote.stderr.includes(secret), false);
    if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(s.dir, 'secrets', 'channel-secret.txt')).mode & 0o777, 0o600);
    const out = await run(['channel', 'secret-file', ch.channelId, '--out', '../escape.txt', ...sim]);
    assert.equal(out.code, 4);
    assert.equal(out.json.reason, 'path_outside_workdir');
    assert.equal(fs.existsSync(path.join(s.dir, '..', 'escape.txt')), false);
    const noOut = await run(['channel', 'secret-file', ch.channelId, ...sim]);
    assert.equal(noOut.code, 2);
  } finally {
    await run(['shutdown', '--sim', s.origin]);
    await stopServer(s);
  }
});

test('公開鍵の登録: ファイルから読んで kid を返す。kid 入り・秘密の部分入りは終了コード 4。読めないファイルは 2', async () => {
  const s = await startServer();
  try {
    const sim = ['--sim', s.origin];
    const ch = (await run(['channel', 'create', ...sim])).json;
    const good = path.join(s.dir, 'public.jwk');
    fs.writeFileSync(good, JSON.stringify(publicJwk(keyPair(0))));
    const ok = await run(['channel', 'key', ch.channelId, '--jwk-file', good, ...sim]);
    assert.equal(ok.code, 0);
    assert.match(ok.json.kid, /^[0-9a-f]{32}$/);
    const withKid = path.join(s.dir, 'with-kid.jwk');
    fs.writeFileSync(withKid, JSON.stringify({ ...publicJwk(keyPair(0)), kid: 'x' }));
    const refused = await run(['channel', 'key', ch.channelId, '--jwk-file', withKid, ...sim]);
    assert.equal(refused.code, 4);
    assert.equal(refused.json.reason, 'jwk_has_kid');
    const priv = path.join(s.dir, 'private.jwk');
    fs.writeFileSync(priv, JSON.stringify({ ...publicJwk(keyPair(0)), ...keyPair(0).privateKey.export({ format: 'jwk' }) }), { mode: 0o600 });
    const refusedPrivate = await run(['channel', 'key', ch.channelId, '--jwk-file', priv, ...sim]);
    assert.equal(refusedPrivate.code, 4);
    assert.equal(refusedPrivate.json.reason, 'jwk_has_private_part');
    assert.equal(refusedPrivate.stdout.includes('"d"'), false);
    const missing = await run(['channel', 'key', ch.channelId, '--jwk-file', path.join(s.dir, 'nothing.jwk'), ...sim]);
    assert.equal(missing.code, 2);
    const notJson = path.join(s.dir, 'text.jwk');
    fs.writeFileSync(notJson, 'not json');
    assert.equal((await run(['channel', 'key', ch.channelId, '--jwk-file', notJson, ...sim])).code, 2);
  } finally {
    await run(['shutdown', '--sim', s.origin]);
    await stopServer(s);
  }
});

test('模擬が断る操作は終了コード 4(reason つき)・使い方の誤りは 2・届かなければ 3', async () => {
  const s = await startServer();
  try {
    const sim = ['--sim', s.origin];
    const ch = (await run(['channel', 'create', ...sim])).json;
    const u = (await run(['user', 'create', ...sim])).json.userId;
    const g = (await run(['group', 'create', '--member', u, ...sim])).json.chatId;
    const join = await run(['bot', 'invite', ch.channelId, g, ...sim]);
    assert.equal(join.code, 4);
    assert.equal(join.json.reason, 'join_not_allowed');
    assert.equal((await run(['say', '--channel', ch.channelId, '--user', u, '--text', 'x', ...sim])).json.reason, 'not_a_friend');
    assert.equal((await run(['channel', 'show', '0000000000', ...sim])).json.reason, 'unknown_channel');
    assert.equal((await run(['redeliver', 'nope', ...sim])).code, 4);
    for (const args of [[], ['nothing'], ['channel'], ['channel', 'create', '--name'], ['say', '--user', u], ['say', '--chat', g, '--user', u], ['channel', 'webhook-use', ch.channelId, 'maybe'], ['advance'], ['channel', 'quota']]) {
      const r = await run([...args, ...sim]);
      assert.equal(r.code, 2, args.join(' '));
      assert.equal(r.json.reason, 'usage');
    }
    const free = await new Promise((resolve) => {
      const srv = net.createServer();
      srv.listen(0, LOCAL, () => {
        const { port } = srv.address();
        srv.close(() => resolve(port));
      });
    });
    const down = await run(['health', '--sim', `${'http'}:${'//'}${LOCAL}:${free}`]);
    assert.equal(down.code, 3);
    assert.equal(down.json.reason, 'sim_unreachable');
  } finally {
    await run(['shutdown', '--sim', s.origin]);
    await stopServer(s);
  }
});

test('出力は 1 行の JSON だけ。どの命令でも標準エラー出力には何も出ない', async () => {
  const s = await startServer();
  try {
    const sim = ['--sim', s.origin];
    for (const args of [['health'], ['info'], ['channel', 'create'], ['say'], ['channel', 'show', '0000000000'], ['nothing']]) {
      const r = await run([...args, ...sim]);
      assert.equal(r.stderr, '', args.join(' '));
      assert.equal(r.stdout.trim().split('\n').length, 1, args.join(' '));
      assert.equal(typeof r.json.ok, 'boolean');
    }
  } finally {
    await run(['shutdown', '--sim', s.origin]);
    await stopServer(s);
  }
});

test('HTTPS だけを許す起動(--require-https)では、HTTP の Webhook 宛先を断る', async () => {
  const s = await startServer(['--require-https']);
  try {
    const sim = ['--sim', s.origin];
    const ch = (await run(['channel', 'create', ...sim])).json;
    const http1 = await run(['channel', 'webhook-url', ch.channelId, `${'http'}:${'//'}${LOCAL}:9/x`, ...sim]);
    assert.equal(http1.code, 4);
    assert.equal(http1.json.reason, 'invalid_endpoint');
    assert.equal((await run(['channel', 'webhook-url', ch.channelId, 'https' + '://hooks.example.com/x', ...sim])).code, 0);
  } finally {
    await run(['shutdown', '--sim', s.origin]);
    await stopServer(s);
  }
});
