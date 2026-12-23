// 命令 init: 置き場・設定の見本・2 つの鍵を作り、公開鍵の JWK を出す(spec/cli.md の init)。
// 在る物は作り直さない。何度流しても、在る鍵と設定は変わらない。
// --bridge-url を付けた時だけ、置いた受け取り役の URL から橋の宛先を作り、設定の bridge.url だけを書く。
import { chmod } from 'node:fs/promises';
import { createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes } from 'node:crypto';

const SECRETS_DIR = 'secrets';
const BRIDGE_SECRET = 'secrets/bridge-shared-secret';
const PRIVATE_KEY = 'secrets/assertion-private-key.pem';
const TOKEN_CACHE = 'secrets/channel-access-token.json';
const CONFIG = 'config.json';
const TEST_MARK = '.test-home';
const LOCK = 'init';
const LOCK_WAIT_MS = 30000;

const SAMPLE_CONFIG = Object.freeze({
  schema: 'aafc-config/1',
  bridge: Object.freeze({ url: null }),
  line: Object.freeze({ channelId: null, assertionKid: null }),
});

// 置き場の作れない失敗は home_unwritable に言い換える(権限・読み取り専用・同名のファイル)。
async function guardHome(fn, core) {
  try {
    return await fn();
  } catch (err) {
    if (core.reasons.isReasonError(err) && err.reason === 'store_error') {
      throw new core.reasons.ReasonError('home_unwritable', err.detail ?? null);
    }
    throw err;
  }
}

// 置く道具が出した URL(https か http。wss・ws も可)から橋の宛先を作る(wss・ws の頭・path は /bridge)。
// 作れない時は理由の短い語を返す。認証の情報を含む URL は書かない。
export function bridgeUrlFrom(text) {
  if (typeof text !== 'string' || text.trim().length === 0) return { url: null, problem: '--bridge-url form' };
  let u;
  try {
    u = new URL(text.trim());
  } catch {
    return { url: null, problem: '--bridge-url form' };
  }
  if (u.protocol === 'https:' || u.protocol === 'wss:') u.protocol = 'wss:';
  else if (u.protocol === 'http:' || u.protocol === 'ws:') u.protocol = 'ws:';
  else return { url: null, problem: '--bridge-url scheme' };
  if (u.username !== '' || u.password !== '') return { url: null, problem: '--bridge-url credentials' };
  if (u.host === '') return { url: null, problem: '--bridge-url form' };
  u.pathname = '/bridge';
  u.search = '';
  u.hash = '';
  return { url: u.toString(), problem: null };
}

// 設定の bridge.url だけを置き換えた全体を、形を確かめてから 1 回で書く(錠の中で呼ぶ)。
async function writeBridgeUrl(cmd, store, url) {
  let raw;
  try {
    raw = await store.readJson(CONFIG);
  } catch {
    return cmd.fail('config_invalid', `${CONFIG} unreadable`);
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return cmd.fail('config_invalid', `${CONFIG} form`);
  const bridge = raw.bridge !== null && typeof raw.bridge === 'object' && !Array.isArray(raw.bridge) ? raw.bridge : {};
  if (bridge.url === url) return false;
  const updated = { ...raw, bridge: { ...bridge, url } };
  const checked = cmd.core.createSchema().validate('config', updated);
  if (!checked.ok) {
    const first = checked.errors[0];
    return cmd.fail('config_invalid', `${first.path === '' ? '(root)' : first.path} ${first.rule}`);
  }
  await store.writeJson(CONFIG, updated, { keepMode: true });
  return true;
}

function publicJwkOf(pem) {
  const jwk = createPublicKey(createPrivateKey(pem)).export({ format: 'jwk' });
  return { kty: jwk.kty, alg: 'RS256', use: 'sig', e: jwk.e, n: jwk.n };
}

async function narrow(store, rel, mode, fixed) {
  const state = await store.checkSecretMode(rel);
  if (state.osDefault || state.missing || state.ok) return;
  await chmod(store.resolve(rel), mode);
  fixed.push(rel);
}

export function register(program) {
  program.command({
    name: 'init',
    summary: '置き場・設定の見本・2 つの鍵を作り、公開鍵の JWK を出す',
    usage: 'init [--test] [--bridge-url <URL>] [--json]',
    options: { test: { type: 'boolean' }, 'bridge-url': { type: 'string' } },
    positionals: { min: 0, max: 0 },
    async run(cmd) {
      const { core } = cmd;
      const test = cmd.options.test === true;
      if (test && !(typeof cmd.env.AAFC_HOME === 'string' && cmd.env.AAFC_HOME.length > 0)) {
        cmd.fail('usage_invalid', '--test は AAFC_HOME を指定した時だけ');
      }
      let bridgeUrl = null;
      if (cmd.options['bridge-url'] !== undefined) {
        const made = bridgeUrlFrom(cmd.options['bridge-url']);
        if (made.problem !== null) cmd.fail('usage_invalid', made.problem);
        bridgeUrl = made.url;
      }
      const store = core.createStore(cmd.home, { allowCreateHome: true });
      await guardHome(() => store.ensureDir(''), core);
      if (test && !store.exists(TEST_MARK) && (await store.list('')).length > 0) {
        cmd.fail('usage_invalid', `--test は空の置き場か ${TEST_MARK} の在る置き場だけ`);
      }

      const created = [];
      const kept = [];
      const fixedPermissions = [];
      let publicJwk = null;
      let bridgeUrlChanged = false;

      // 錠を取る所まで(置き場に書けるか)を home_unwritable に言い換える。中の失敗は store_error のまま。
      const lock = await guardHome(() => store.acquireLock(LOCK, { timeoutMs: LOCK_WAIT_MS }), core);
      try {
        // 設定の見本
        if (store.exists(CONFIG)) kept.push(CONFIG);
        else {
          await store.writeJson(CONFIG, SAMPLE_CONFIG);
          created.push(CONFIG);
        }

        // 秘密の置き場。在る時は、広い権限を先に読んでから狭める(書く側が黙って直さないため)。
        if (store.exists(SECRETS_DIR)) {
          await narrow(store, SECRETS_DIR, 0o700, fixedPermissions);
          kept.push(SECRETS_DIR);
        } else {
          await store.ensureDir(SECRETS_DIR, { secret: true });
          created.push(SECRETS_DIR);
        }

        // 橋の共有の秘密(32 バイトの乱数の Base64・1 行)
        if (store.exists(BRIDGE_SECRET)) {
          await narrow(store, BRIDGE_SECRET, 0o600, fixedPermissions);
          kept.push(BRIDGE_SECRET);
        } else {
          await store.writeText(BRIDGE_SECRET, `${randomBytes(32).toString('base64')}\n`, { secret: true });
          created.push(BRIDGE_SECRET);
        }

        // 署名の秘密鍵(RSA 2048・PKCS #8 の PEM)。在る物は読めるかだけ確かめ、作り直さない。
        let pem;
        if (store.exists(PRIVATE_KEY)) {
          await narrow(store, PRIVATE_KEY, 0o600, fixedPermissions);
          pem = await store.readText(PRIVATE_KEY);
          try {
            publicJwk = publicJwkOf(pem);
          } catch {
            cmd.fail('store_error', `${PRIVATE_KEY} が鍵として読めません`);
          }
          kept.push(PRIVATE_KEY);
        } else {
          const pair = generateKeyPairSync('rsa', {
            modulusLength: 2048,
            privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
            publicKeyEncoding: { type: 'spki', format: 'pem' },
          });
          pem = pair.privateKey;
          await store.writeText(PRIVATE_KEY, pem, { secret: true });
          publicJwk = publicJwkOf(pem);
          created.push(PRIVATE_KEY);
        }

        // token の控えが在って広い時も直す(見張りの診断と同じ見方)
        if (store.exists(TOKEN_CACHE)) await narrow(store, TOKEN_CACHE, 0o600, fixedPermissions);

        // 橋の宛先(--bridge-url の時だけ)。ほかの値は変えない。
        if (bridgeUrl !== null) bridgeUrlChanged = await writeBridgeUrl(cmd, store, bridgeUrl);

        if (test) {
          if (store.exists(TEST_MARK)) kept.push(TEST_MARK);
          else {
            await store.writeText(TEST_MARK, '');
            created.push(TEST_MARK);
          }
        }
      } finally {
        await lock.release();
      }

      const lines = [
        ...created.map((rel) => `作った: ${rel}`),
        ...kept.map((rel) => `在った: ${rel}`),
        ...fixedPermissions.map((rel) => `権限を直した: ${rel}`),
        ...(bridgeUrl === null ? [] : [`橋の宛先: ${bridgeUrl}(${bridgeUrlChanged ? '書いた' : '同じ値が在った'})`]),
        '',
        'LINE Developers のコンソールに登録する公開鍵:',
        JSON.stringify(publicJwk),
      ];
      const data = { created, kept, fixedPermissions, publicJwk, testHome: test };
      if (bridgeUrl !== null) Object.assign(data, { bridgeUrl, bridgeUrlChanged });
      return { data, lines };
    },
  });
}
