// 命令 init の試験。置き場は試験用の一時 dir。鍵は試験の中で作った物だけを見る。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { createHash, createPrivateKey, createPublicKey } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../lib/cli.mjs';
import { createSchema } from '../lib/core/schema.mjs';


// その OS で権限の形を作れるかを、試験の中で実際に確かめる。作れない時は理由の文を返す(作れる時は null)。
async function cannotSetModes(dir) {
  const probe = join(dir, '.mode-probe');
  await writeFile(probe, '');
  try {
    await chmod(probe, 0o640);
    const got = (await stat(probe)).mode & 0o777;
    return got === 0o640 ? null : `この OS では file の権限を 640 にできない(chmod の後の mode は ${got.toString(8)})`;
  } finally {
    await rm(probe, { force: true });
  }
}

// 権限 500 の dir に書けないかを確かめる(Windows と管理者は書ける)。書ける時は理由の文を返す。
async function cannotMakeUnwritableDir(dir) {
  const probe = join(dir, '.unwritable-probe');
  await mkdir(probe);
  try {
    await chmod(probe, 0o500);
    try {
      await writeFile(join(probe, 'x'), '');
      return 'この OS と利用者では、権限 500 の dir にも書ける(読み取り専用の置き場を作れない)';
    } catch {
      return null;
    }
  } finally {
    await chmod(probe, 0o700).catch(() => {});
    await rm(probe, { recursive: true, force: true });
  }
}
const PEM_HEAD = ['-----BEGIN', 'PRIVATE', 'KEY-----'].join(' ');

function sink() {
  const chunks = [];
  return { write: (s) => chunks.push(String(s)), text: () => chunks.join('') };
}

async function cli(argv, env) {
  const stdout = sink();
  const stderr = sink();
  const code = await main(argv, { env, stdout, stderr });
  const out = stdout.text();
  const err = stderr.text();
  let json = null;
  if (argv.includes('--json')) json = JSON.parse(out.trim().split('\n').at(-1));
  return { code, out, err, json };
}

async function tmpRoot(t) {
  const root = await mkdtemp(join(tmpdir(), 'aafc-init-'));
  t.after(async () => {
    await chmod(root, 0o700).catch(() => {});
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  return root;
}

async function fingerprint(dir) {
  const out = [];
  async function walk(d, rel) {
    for (const name of (await readdir(d)).sort()) {
      const abs = join(d, name);
      const st = await stat(abs);
      const r = rel ? `${rel}/${name}` : name;
      if (st.isDirectory()) {
        out.push(`d ${r} ${(st.mode & 0o777).toString(8)}`);
        await walk(abs, r);
      } else {
        out.push(`f ${r} ${(st.mode & 0o777).toString(8)} ${st.mtimeMs} ${createHash('sha256').update(await readFile(abs)).digest('hex')}`);
      }
    }
  }
  await walk(dir, '');
  return out.join('\n');
}

const mode = async (p) => (await stat(p)).mode & 0o777;

test('はじめての init: 置き場・見本の設定・2 つの鍵・公開鍵の JWK(kid なし)', async (t) => {
  const root = await tmpRoot(t);
  const home = join(root, 'home');
  const r = await cli(['init', '--json'], { AAFC_HOME: home });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(Object.keys(r.json), ['ok', 'command', 'created', 'kept', 'fixedPermissions', 'publicJwk', 'testHome']);
  assert.deepEqual(r.json.created, ['config.json', 'secrets', 'secrets/bridge-shared-secret', 'secrets/assertion-private-key.pem']);
  assert.deepEqual(r.json.kept, []);
  assert.deepEqual(r.json.fixedPermissions, []);
  assert.equal(r.json.testHome, false);
  assert.deepEqual(Object.keys(r.json.publicJwk), ['kty', 'alg', 'use', 'e', 'n']);
  assert.equal(r.json.publicJwk.kty, 'RSA');
  assert.equal(r.json.publicJwk.alg, 'RS256');
  assert.equal(r.json.publicJwk.use, 'sig');
  assert.equal('kid' in r.json.publicJwk, false);
  assert.deepEqual((await readdir(home)).sort(), ['config.json', 'secrets', 'state']);

  const pem = await readFile(join(home, 'secrets', 'assertion-private-key.pem'), 'utf8');
  assert.ok(pem.startsWith(`${PEM_HEAD}\n`), 'PKCS #8 の PEM');
  const key = createPrivateKey(pem);
  assert.equal(key.asymmetricKeyType, 'rsa');
  assert.equal(key.asymmetricKeyDetails.modulusLength, 2048);
  const jwk = createPublicKey(key).export({ format: 'jwk' });
  assert.equal(r.json.publicJwk.n, jwk.n);
  assert.equal(r.json.publicJwk.e, jwk.e);

  const secret = await readFile(join(home, 'secrets', 'bridge-shared-secret'), 'utf8');
  assert.match(secret, /^[A-Za-z0-9+/]{43}=\n$/, '32 バイトの Base64 が 1 行');
  assert.equal(Buffer.from(secret.trim(), 'base64').length, 32);

  const config = JSON.parse(await readFile(join(home, 'config.json'), 'utf8'));
  assert.equal(config.schema, 'aafc-config/1');
  assert.equal(config.bridge.url, null);
  assert.equal(config.line.channelId, null);
  assert.equal(config.line.assertionKid, null);
  assert.ok(createSchema().validate('config', config).ok, '見本は config の形に合う');
});

test('init を 2 回流すと鍵は別の物になる(置き場が違えば)。乱数は毎回 新しい', async (t) => {
  const root = await tmpRoot(t);
  const a = await cli(['init', '--json'], { AAFC_HOME: join(root, 'a') });
  const b = await cli(['init', '--json'], { AAFC_HOME: join(root, 'b') });
  assert.notEqual(a.json.publicJwk.n, b.json.publicJwk.n);
  const sa = await readFile(join(root, 'a', 'secrets', 'bridge-shared-secret'), 'utf8');
  const sb = await readFile(join(root, 'b', 'secrets', 'bridge-shared-secret'), 'utf8');
  assert.notEqual(sa, sb);
});

test('鍵の権限は持ち主だけ(POSIX は dir 0700・file 0600)', async (t) => {
  const root = await tmpRoot(t);
  const why = await cannotSetModes(root);
  if (why) return t.skip(why);
  const home = join(root, 'home');
  await cli(['init'], { AAFC_HOME: home });
  assert.equal(await mode(join(home, 'secrets')), 0o700);
  assert.equal(await mode(join(home, 'secrets', 'bridge-shared-secret')), 0o600);
  assert.equal(await mode(join(home, 'secrets', 'assertion-private-key.pem')), 0o600);
});

test('人向けの出力: 作った・空行・見出し・JWK の JSON が 1 行。絶対 path と秘密を出さない', async (t) => {
  const root = await tmpRoot(t);
  const home = join(root, 'home');
  const r = await cli(['init'], { AAFC_HOME: home });
  const lines = r.out.split('\n');
  assert.deepEqual(lines.slice(0, 4), ['作った: config.json', '作った: secrets', '作った: secrets/bridge-shared-secret', '作った: secrets/assertion-private-key.pem']);
  assert.equal(lines[4], '');
  assert.equal(lines[5], 'LINE Developers のコンソールに登録する公開鍵:');
  const jwk = JSON.parse(lines[6]);
  assert.deepEqual(Object.keys(jwk), ['kty', 'alg', 'use', 'e', 'n']);
  assert.equal(lines[7], '');
  assert.equal(lines.length, 8);
  const pem = await readFile(join(home, 'secrets', 'assertion-private-key.pem'), 'utf8');
  const secret = (await readFile(join(home, 'secrets', 'bridge-shared-secret'), 'utf8')).trim();
  const body = pem.split('\n').filter((l) => l && !l.startsWith('-----'));
  for (const text of [r.out, r.err]) {
    assert.equal(text.includes(home), false);
    assert.equal(text.includes(secret), false);
    for (const piece of body) assert.equal(text.includes(piece), false);
    assert.equal(text.includes('PRIVATE'), false);
  }
});

test('2 回目の init は何も作り直さない: 在った・同じ JWK・置き場の中身が 1 byte も変わらない', async (t) => {
  const root = await tmpRoot(t);
  const home = join(root, 'home');
  const first = await cli(['init', '--json'], { AAFC_HOME: home });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const before = await fingerprint(join(home, 'secrets'));
  const beforeConfig = await readFile(join(home, 'config.json'), 'utf8');
  const second = await cli(['init', '--json'], { AAFC_HOME: home });
  assert.equal(second.code, 0);
  assert.deepEqual(second.json.created, []);
  assert.deepEqual(second.json.kept, ['config.json', 'secrets', 'secrets/bridge-shared-secret', 'secrets/assertion-private-key.pem']);
  assert.deepEqual(second.json.publicJwk, first.json.publicJwk);
  assert.equal(await fingerprint(join(home, 'secrets')), before, '鍵の file の中身・権限・更新時刻が同じ');
  assert.equal(await readFile(join(home, 'config.json'), 'utf8'), beforeConfig);
  const human = await cli(['init'], { AAFC_HOME: home });
  assert.match(human.out, /^在った: config\.json\n在った: secrets\n/);
  assert.equal(human.out.includes('作った'), false);
});

test('持ち主が書いた設定と、在る橋の鍵は上書きしない。足りない秘密鍵だけ作る', async (t) => {
  const root = await tmpRoot(t);
  const home = join(root, 'home');
  await mkdir(join(home, 'secrets'), { recursive: true, mode: 0o700 });
  const mine = `${JSON.stringify({ schema: 'aafc-config/1', bridge: { url: 'wss://bridge.example.com/bridge' }, line: { channelId: '1', assertionKid: 'kid-2030' } }, null, 1)}\n`;
  await writeFile(join(home, 'config.json'), mine);
  await writeFile(join(home, 'secrets', 'bridge-shared-secret'), 'my-own-shared-value\n', { mode: 0o600 });
  const r = await cli(['init', '--json'], { AAFC_HOME: home });
  assert.equal(r.code, 0);
  assert.deepEqual(r.json.created, ['secrets/assertion-private-key.pem']);
  assert.deepEqual(r.json.kept, ['config.json', 'secrets', 'secrets/bridge-shared-secret']);
  assert.equal(await readFile(join(home, 'config.json'), 'utf8'), mine);
  assert.equal(await readFile(join(home, 'secrets', 'bridge-shared-secret'), 'utf8'), 'my-own-shared-value\n');
});

test('広い権限の鍵は持ち主だけに直し、直した物を報告する(POSIX)', async (t) => {
  const root = await tmpRoot(t);
  const why = await cannotSetModes(root);
  if (why) return t.skip(why);
  const home = join(root, 'home');
  await cli(['init'], { AAFC_HOME: home });
  const priv = join(home, 'secrets', 'assertion-private-key.pem');
  const before = await readFile(priv, 'utf8');
  await chmod(priv, 0o644);
  await chmod(join(home, 'secrets'), 0o755);
  await writeFile(join(home, 'secrets', 'channel-access-token.json'), '{}', { mode: 0o664 });
  await chmod(join(home, 'secrets', 'channel-access-token.json'), 0o664);
  const r = await cli(['init', '--json'], { AAFC_HOME: home });
  assert.equal(r.code, 0);
  assert.deepEqual(r.json.fixedPermissions, ['secrets', 'secrets/assertion-private-key.pem', 'secrets/channel-access-token.json']);
  assert.equal(await mode(priv), 0o600);
  assert.equal(await mode(join(home, 'secrets')), 0o700);
  assert.equal(await mode(join(home, 'secrets', 'channel-access-token.json')), 0o600);
  assert.equal(await readFile(priv, 'utf8'), before, '中身は変わらない');
  const human = await cli(['init'], { AAFC_HOME: home });
  assert.equal(human.out.includes('権限を直した'), false, '直した後は報告しない');
  await chmod(priv, 0o666);
  const again = await cli(['init'], { AAFC_HOME: home });
  assert.match(again.out, /権限を直した: secrets\/assertion-private-key\.pem\n/);
});

test('在る鍵が読めない(壊れている)時は作り直さず store_error(3)で断る', async (t) => {
  const root = await tmpRoot(t);
  const home = join(root, 'home');
  await cli(['init'], { AAFC_HOME: home });
  const priv = join(home, 'secrets', 'assertion-private-key.pem');
  await writeFile(priv, 'broken\n', { mode: 0o600 });
  const r = await cli(['init', '--json'], { AAFC_HOME: home });
  assert.equal(r.code, 3);
  assert.equal(r.json.reason, 'store_error');
  assert.equal(r.json.exit, 3);
  assert.equal(await readFile(priv, 'utf8'), 'broken\n');
  assert.equal(r.out.includes(home), false);
  const human = await cli(['init'], { AAFC_HOME: home });
  assert.match(human.err, /^届きません: store_error\n/);
});

test('置き場を作れない時は home_unwritable(3)', async (t) => {
  const root = await tmpRoot(t);
  await writeFile(join(root, 'plain-file'), 'x');
  const r = await cli(['init', '--json'], { AAFC_HOME: join(root, 'plain-file', 'home') });
  assert.equal(r.code, 3);
  assert.equal(r.json.reason, 'home_unwritable');
  assert.equal(r.json.next, null);
  const same = await cli(['init', '--json'], { AAFC_HOME: join(root, 'plain-file') });
  assert.equal(same.json.reason, 'home_unwritable');
});

test('書けない置き場(読み取り専用)は home_unwritable。何も作らない', async (t) => {
  const root = await tmpRoot(t);
  const why = await cannotMakeUnwritableDir(root);
  if (why) return t.skip(why);
  const home = join(root, 'home');
  await mkdir(home);
  await chmod(home, 0o500);
  const r = await cli(['init', '--json'], { AAFC_HOME: home });
  assert.equal(r.code, 3);
  assert.equal(r.json.reason, 'home_unwritable');
  assert.deepEqual(await readdir(home), []);
});

test('--test: .test-home の印を置く。印を置いた置き場は何度でも流せる', async (t) => {
  const root = await tmpRoot(t);
  const home = join(root, 'home');
  const r = await cli(['init', '--test', '--json'], { AAFC_HOME: home });
  assert.equal(r.code, 0);
  assert.equal(r.json.testHome, true);
  assert.deepEqual(r.json.created, ['config.json', 'secrets', 'secrets/bridge-shared-secret', 'secrets/assertion-private-key.pem', '.test-home']);
  assert.equal(await readFile(join(home, '.test-home'), 'utf8'), '');
  const again = await cli(['init', '--test', '--json'], { AAFC_HOME: home });
  assert.equal(again.code, 0);
  assert.deepEqual(again.json.created, []);
  assert.ok(again.json.kept.includes('.test-home'));
  const human = await cli(['init', '--test'], { AAFC_HOME: home });
  assert.match(human.out, /在った: \.test-home\n/);
});

test('--test は AAFC_HOME を決めた時だけ。ふだんの置き場(利用者の home の下)には何も作らない', async (t) => {
  const root = await tmpRoot(t);
  const fakeHome = join(root, 'user-home');
  await mkdir(fakeHome);
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = fakeHome;
  process.env.USERPROFILE = fakeHome;
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  const r = await cli(['init', '--test', '--json'], {});
  assert.equal(r.code, 2);
  assert.equal(r.json.reason, 'usage_invalid');
  assert.deepEqual(await readdir(fakeHome), [], 'ふだんの置き場を作らない');
  const empty = await cli(['init', '--test', '--json'], { AAFC_HOME: '' });
  assert.equal(empty.code, 2);
  assert.deepEqual(await readdir(fakeHome), []);
});

test('--test は 中身の在る置き場(.test-home が無い)を試験の置き場にしない', async (t) => {
  const root = await tmpRoot(t);
  const home = join(root, 'home');
  await cli(['init'], { AAFC_HOME: home });
  const before = await fingerprint(home);
  const r = await cli(['init', '--test', '--json'], { AAFC_HOME: home });
  assert.equal(r.code, 2);
  assert.equal(r.json.reason, 'usage_invalid');
  assert.equal(await fingerprint(home), before);
  assert.equal((await readdir(home)).includes('.test-home'), false);
});

test('同時に 4 つの init を流しても、鍵は 1 組だけ。全員が同じ公開鍵を返す', async (t) => {
  const root = await tmpRoot(t);
  const home = join(root, 'home');
  const results = await Promise.all([1, 2, 3, 4].map(() => cli(['init', '--json'], { AAFC_HOME: home })));
  for (const r of results) assert.equal(r.code, 0, r.err);
  const makers = results.filter((r) => r.json.created.includes('secrets/assertion-private-key.pem'));
  assert.equal(makers.length, 1, '鍵を作ったのは 1 つだけ');
  const jwks = new Set(results.map((r) => r.json.publicJwk.n));
  assert.equal(jwks.size, 1);
  const pem = await readFile(join(home, 'secrets', 'assertion-private-key.pem'), 'utf8');
  assert.equal(createPublicKey(createPrivateKey(pem)).export({ format: 'jwk' }).n, [...jwks][0]);
  const names = (await readdir(join(home, 'secrets'))).sort();
  assert.deepEqual(names, ['assertion-private-key.pem', 'bridge-shared-secret'], '一時 file を残さない');
});

test('止まった書き手の古い錠 init は外して進み、錠は残さない', async (t) => {
  const root = await tmpRoot(t);
  const home = join(root, 'home');
  const lock = join(home, 'state', 'locks', 'init.lock');
  await mkdir(lock, { recursive: true });
  const owner = join(lock, 'owner.json');
  await writeFile(owner, JSON.stringify({ pid: 999999, token: 'x', at: '2030-01-01T00:00:00.000Z' }));
  const old = new Date(Date.now() - 120000);
  await utimes(owner, old, old);
  const r = await cli(['init', '--json'], { AAFC_HOME: home });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(await readdir(join(home, 'state', 'locks')), []);
});

test('引数: 知らない選択肢と位置の引数は usage_invalid(2)。--help は 0。何も作らない', async (t) => {
  const root = await tmpRoot(t);
  const env = { AAFC_HOME: join(root, 'home') };
  assert.equal((await cli(['init', '--force'], env)).code, 2);
  assert.equal((await cli(['init', 'extra'], env)).code, 2);
  assert.equal((await cli(['init', '--test=1'], env)).code, 2);
  const help = await cli(['init', '--help'], env);
  assert.equal(help.code, 0);
  assert.match(help.out, /init \[--test\] \[--bridge-url <URL>\] \[--json\]/);
  assert.deepEqual(await readdir(root), []);
});

test('--bridge-url: 置く道具の URL から wss の頭と /bridge の path を作り、設定の bridge.url だけを書く', async (t) => {
  const root = await tmpRoot(t);
  const home = join(root, 'home');
  const env = { AAFC_HOME: home };
  assert.equal((await cli(['init'], env)).code, 0);
  const before = JSON.parse(await readFile(join(home, 'config.json'), 'utf8'));
  before.line.channelId = '1234567890';
  before.line.assertionKid = 'kid-2030';
  before.style = { direct: 'casual', group: 'formal' };
  await writeFile(join(home, 'config.json'), JSON.stringify(before, null, 2));
  const keyBefore = await readFile(join(home, 'secrets', 'assertion-private-key.pem'), 'utf8');

  const r = await cli(['init', '--bridge-url', 'https://aafc-worker.example.com/', '--json'], env);
  assert.equal(r.code, 0);
  assert.equal(r.json.bridgeUrl, 'wss://aafc-worker.example.com/bridge');
  assert.equal(r.json.bridgeUrlChanged, true);
  const after = JSON.parse(await readFile(join(home, 'config.json'), 'utf8'));
  assert.deepEqual(after, { ...before, bridge: { url: 'wss://aafc-worker.example.com/bridge' } }, 'ほかの値は変えない');
  assert.equal(createSchema().validate('config', after).ok, true);
  assert.equal(await readFile(join(home, 'secrets', 'assertion-private-key.pem'), 'utf8'), keyBefore, '鍵は作り直さない');

  const again = await cli(['init', '--bridge-url', 'https://aafc-worker.example.com'], env);
  assert.equal(again.code, 0);
  assert.match(again.out, /橋の宛先: wss:\/\/aafc-worker\.example\.com\/bridge\(同じ値が在った\)\n/);

  const cases = [
    ['http://192.0.2.10:8787', 'ws://192.0.2.10:8787/bridge'],
    ['wss://w.example.com/other?x=1#y', 'wss://w.example.com/bridge'],
    ['ws://192.0.2.10:8787/bridge', 'ws://192.0.2.10:8787/bridge'],
  ];
  for (const [given, want] of cases) {
    const c = await cli(['init', '--bridge-url', given, '--json'], env);
    assert.equal(c.code, 0, given);
    assert.equal(c.json.bridgeUrl, want, given);
    assert.equal(JSON.parse(await readFile(join(home, 'config.json'), 'utf8')).bridge.url, want, given);
  }

  const plain = await cli(['init', '--json'], env);
  assert.deepEqual(Object.keys(plain.json), ['ok', 'command', 'created', 'kept', 'fixedPermissions', 'publicJwk', 'testHome'], '付けない時の鍵は今までどおり');
});

test('--bridge-url: 形・頭・認証の情報が違えば usage_invalid で何も書かない。設定が壊れていれば config_invalid', async (t) => {
  const root = await tmpRoot(t);
  const home = join(root, 'home');
  const env = { AAFC_HOME: home };
  assert.equal((await cli(['init'], env)).code, 0);
  const cfgBefore = await readFile(join(home, 'config.json'), 'utf8');
  const userInfo = ['https:', '', ['u', 'p'].join(':') + '@w.example.com'].join('/');
  for (const [given, detail] of [['not a url', '--bridge-url form'], ['ftp://w.example.com', '--bridge-url scheme'], [userInfo, '--bridge-url credentials'], ['', '--bridge-url form']]) {
    const r = await cli(['init', '--bridge-url', given, '--json'], env);
    assert.equal(r.code, 2, given);
    assert.equal(r.json.reason, 'usage_invalid', given);
    assert.equal(r.json.detail, detail, given);
    assert.equal(r.out.includes(['u', 'p'].join(':')), false, '認証の情報を出さない');
  }
  assert.equal(await readFile(join(home, 'config.json'), 'utf8'), cfgBefore);

  await writeFile(join(home, 'config.json'), '{ "schema": "aafc-config/1", "handoff": { "waitLimitMs": "x" } }');
  const broken = await cli(['init', '--bridge-url', 'https://w.example.com', '--json'], env);
  assert.equal(broken.code, 4);
  assert.equal(broken.json.reason, 'config_invalid');
  assert.equal(await readFile(join(home, 'config.json'), 'utf8'), '{ "schema": "aafc-config/1", "handoff": { "waitLimitMs": "x" } }');
});

test('--bridge-url: 設定を書き直しても、元の config.json の権限(mode)を引き継ぐ', async (t) => {
  const root = await tmpRoot(t);
  const why = await cannotSetModes(root);
  if (why) return t.skip(why);
  const home = join(root, 'home');
  const env = { AAFC_HOME: home };
  assert.equal((await cli(['init'], env)).code, 0);
  const cases = [
    [0o600, 'https://a.example.com', 'wss://a.example.com/bridge'],
    [0o640, 'https://b.example.com', 'wss://b.example.com/bridge'],
  ];
  for (const [mode, given, written] of cases) {
    await chmod(join(home, 'config.json'), mode);
    const r = await cli(['init', '--bridge-url', given], env);
    assert.equal(r.code, 0);
    assert.equal(JSON.parse(await readFile(join(home, 'config.json'), 'utf8')).bridge.url, written);
    assert.equal((await stat(join(home, 'config.json'))).mode & 0o777, mode, `書き直した後も ${mode.toString(8)}`);
  }
});
