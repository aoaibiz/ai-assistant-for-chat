import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { COMMAND_NAMES, main, parseArgs } from '../lib/cli.mjs';

const BIN = new URL('../bin/aafc.mjs', import.meta.url);
const CLI_MD = readFileSync(new URL('../../spec/cli.md', import.meta.url), 'utf8');
const U1 = 'U' + 'a'.repeat(32);
const FAKE_SECRET = ['fake', 'channel', 'secret', 'Q'.repeat(10)].join('_');

let commandsDir;
let home;

const FIXTURES = {
  'pair.mjs': `export function register(program) {
  program.command({
    name: 'pair', summary: '試験の命令', usage: 'pair [--role owner|user]',
    options: { role: { type: 'string', enum: ['owner', 'user'] }, 'text-file': { type: 'string' }, mention: { type: 'string', repeat: true }, timeout: { type: 'integer' }, 'dry-run': { type: 'boolean' } },
    positionals: { min: 0, max: 2 },
    async run(cmd) {
      const first = cmd.positionals[0];
      if (first === 'refuse') cmd.fail('pairing_owner_exists', 'owner set');
      if (first === 'boom') throw new Error('inner-detail-' + 'must-not-show');
      if (first === 'home') { cmd.requireHome(); return { data: { where: cmd.home }, lines: ['置き場: ' + cmd.home] }; }
      if (first === 'red') return { exitCode: 10, data: { counts: { red: 1 } }, lines: ['[赤] node-version node_too_old'], next: 'node host/bin/aafc.mjs doctor' };
      if (first === 'stream') { cmd.emit({ event: 'started' }, '始めました'); cmd.emit({ event: 'stopped' }, '止めました'); return null; }
      return { data: { options: cmd.options, positionals: cmd.positionals, action: cmd.action, json: cmd.json }, lines: ['ok', 'text-file=' + (cmd.options['text-file'] ?? '')] };
    },
  });
}
`,
  'allow.mjs': `export function register(program) {
  program.command({
    name: 'allow', summary: '許可リスト', usage: 'allow list|add|remove', actions: ['list', 'add', 'remove'],
    options: {}, positionals: { min: 0, max: 2 },
    async run(cmd) { return { data: { action: cmd.action, positionals: cmd.positionals }, lines: [cmd.action] }; },
  });
}
`,
  'show.mjs': 'export function register(program) { program.command({ name: "show", run: async () => ({}) ',
  'task.mjs': 'export function register(program) { program.command({ name: "show", positionals: { min: 0, max: 0 }, run: async () => ({}) }); }\n',
  'wait.mjs': 'export const nothing = 1;\n',
};

function sink() {
  const chunks = [];
  return { write: (s) => chunks.push(String(s)), text: () => chunks.join('') };
}

async function run(argv, extra = {}) {
  const stdout = sink();
  const stderr = sink();
  const code = await main(argv, { stdout, stderr, env: { AAFC_HOME: home, ...(extra.env ?? {}) }, commandsDir: pathToFileURL(`${commandsDir}/`), secrets: extra.secrets });
  return { code, out: stdout.text(), err: stderr.text() };
}

function lastJson(text) {
  return JSON.parse(text.trim().split('\n').at(-1));
}

let root;
after(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});

before(async () => {
  root = await mkdtemp(join(tmpdir(), 'aafc-cli-'));
  commandsDir = join(root, 'commands');
  await mkdir(commandsDir);
  for (const [name, body] of Object.entries(FIXTURES)) await writeFile(join(commandsDir, name), body);
  home = join(root, 'home');
  await mkdir(home);
  await writeFile(join(home, '.test-home'), '');
});

test('命令の一覧: 在るモジュールだけが登録され、--help は 0', async () => {
  const r = await run(['--help']);
  assert.equal(r.code, 0);
  assert.match(r.out, /pair\s+試験の命令/);
  assert.match(r.out, /allow\s+許可リスト/);
  assert.doesNotMatch(r.out, /\bshow\b/);
  const j = await run(['--help', '--json']);
  assert.deepEqual(lastJson(j.out).commands, ['pair', 'allow']);
  const real = await main(['--help'], { stdout: sink(), stderr: sink(), env: { AAFC_HOME: home } });
  assert.equal(real, 0);
});

test('命令が無い・知らない・モジュールが無い・読めない', async () => {
  const none = await run([]);
  assert.equal(none.code, 2);
  assert.match(none.err, /^使い方の誤り: usage_invalid/);
  const unknown = await run(['nope', '--json']);
  assert.equal(unknown.code, 2);
  assert.deepEqual(lastJson(unknown.out), { ok: false, command: null, reason: 'command_unknown', exit: 2, next: 'node host/bin/aafc.mjs --help', detail: 'unknown nope' });
  const missing = await run(['status', '--json']);
  assert.equal(missing.code, 2);
  assert.equal(lastJson(missing.out).detail, 'module_missing');
  for (const name of ['show', 'task', 'wait']) {
    const broken = await run([name, '--json']);
    assert.equal(broken.code, 3, name);
    assert.equal(lastJson(broken.out).reason, 'internal_error');
    assert.equal(lastJson(broken.out).detail, 'module_load_failed');
  }
});

test('引数の読み: = の形・繰り返し・-- の後・記号と改行と長い値をそのまま', async () => {
  const long = `値 に 空白\n改行 "引用" {x} 🍎 ${'あ'.repeat(5000)}`;
  const r = await run(['--json', 'pair', '--role=user', '--mention', `a=${U1}`, '--mention', 'b=all', '--timeout', '30', '--text-file', '-', '--dry-run', '--', '--literal', long]);
  assert.equal(r.code, 0);
  const data = lastJson(r.out);
  assert.equal(data.ok, true);
  assert.equal(data.command, 'pair');
  assert.deepEqual(data.options, { role: 'user', mention: [`a=${U1}`, 'b=all'], timeout: 30, 'text-file': '-', 'dry-run': true });
  assert.deepEqual(data.positionals, ['--literal', long]);
  assert.equal(data.json, true);
  const human = await run(['pair', '--text-file=a=b']);
  assert.equal(human.out, 'ok\ntext-file=a=b\n');
});

test('引数の誤りは全部 usage_invalid(終了コード 2)', async () => {
  const cases = [
    ['pair', '--role', 'admin'],
    ['pair', '--timeout', '3x'],
    ['pair', '--role'],
    ['pair', '--unknown'],
    ['pair', '--dry-run=1'],
    ['pair', '--role', 'user', '--role', 'owner'],
    ['pair', '-x'],
    ['pair', 'a', 'b', 'c'],
    ['--verbose', 'pair'],
    ['pair', '--json=1'],
  ];
  for (const argv of cases) {
    const r = await run([...argv, '--json']);
    assert.equal(r.code, 2, argv.join(' '));
    const j = lastJson(r.out);
    assert.equal(j.reason, 'usage_invalid', argv.join(' '));
    assert.equal(j.exit, 2);
  }
  assert.throws(() => parseArgs(['--x'], { name: 'pair', options: {} }), (e) => e.reason === 'usage_invalid' && e.next === 'node host/bin/aafc.mjs pair --help');
});

test('断った時: 理由の語・終了コード・次に流す命令・detail(JSON と人向け)', async () => {
  const j = await run(['pair', 'refuse', '--json']);
  assert.equal(j.code, 4);
  assert.deepEqual(lastJson(j.out), { ok: false, command: 'pair', reason: 'pairing_owner_exists', exit: 4, next: 'node host/bin/aafc.mjs pair --role user', detail: 'owner set' });
  const h = await run(['pair', 'refuse']);
  assert.equal(h.code, 4);
  assert.equal(h.out, '');
  assert.equal(h.err, '断りました: pairing_owner_exists\n意味: 持ち主は登録済み\n詳しく: owner set\n次: node host/bin/aafc.mjs pair --role user\n');
});

test('思わぬ失敗は internal_error(3)で、中の文を出さない', async () => {
  const r = await run(['pair', 'boom']);
  assert.equal(r.code, 3);
  assert.match(r.err, /^届きません: internal_error/);
  assert.doesNotMatch(r.err + r.out, /must-not-show/);
  assert.equal(lastJson((await run(['pair', 'boom', '--json'])).out).detail, 'Error');
});

test('置き場: 無ければ home_missing(3)・在れば出力に絶対 path を出さない', async () => {
  const missing = await run(['pair', 'home', '--json'], { env: { AAFC_HOME: join(home, 'none') } });
  assert.equal(missing.code, 3);
  assert.equal(lastJson(missing.out).reason, 'home_missing');
  assert.equal(lastJson(missing.out).next, 'node host/bin/aafc.mjs init');
  const ok = await run(['pair', 'home']);
  assert.equal(ok.code, 0);
  assert.equal(ok.out, '置き場: $AAFC_HOME\n');
  assert.ok(!ok.out.includes(home));
  const j = await run(['pair', 'home', '--json']);
  assert.equal(lastJson(j.out).where, '$AAFC_HOME');
  // JSON の中では区切りの `\` が `\\` になる。その形でも出ない事。
  assert.ok(!j.out.includes(JSON.stringify(home).slice(1, -1)));
});

test('伏せる値は出力に出ない', async () => {
  const r = await run(['pair', '--text-file', FAKE_SECRET], { secrets: [FAKE_SECRET] });
  assert.equal(r.code, 0);
  assert.ok(!r.out.includes(FAKE_SECRET));
  assert.match(r.out, /text-file=\[伏せた値\]/);
});

test('診断の赤(10)と、1 行ずつ出す命令', async () => {
  const red = await run(['pair', 'red', '--json']);
  assert.equal(red.code, 10);
  assert.deepEqual(lastJson(red.out), { ok: false, command: 'pair', reason: null, exit: 10, next: 'node host/bin/aafc.mjs doctor', detail: null, counts: { red: 1 } });
  const human = await run(['pair', 'red']);
  assert.equal(human.out, '[赤] node-version node_too_old\n');
  assert.equal(human.err, '診断に赤が在ります:\n');
  const stream = await run(['pair', 'stream', '--json']);
  assert.equal(stream.code, 0);
  assert.deepEqual(stream.out.trim().split('\n').map((l) => JSON.parse(l).event), ['started', 'stopped']);
  assert.equal((await run(['pair', 'stream'])).out, '始めました\n止めました\n');
});

test('下の命令(actions): 最初の位置の引数で選ぶ', async () => {
  const add = await run(['allow', 'add', 'user', U1, '--json']);
  assert.equal(add.code, 0);
  assert.deepEqual(lastJson(add.out), { ok: true, command: 'allow', action: 'add', positionals: ['user', U1] });
  assert.equal((await run(['allow'])).code, 2);
  assert.equal((await run(['allow', 'drop'])).code, 2);
  assert.equal((await run(['allow', 'list', '--help'])).code, 0);
});

test('cli.md: 命令 16 の節と、各節の 6 つの欄・付録の部品の口', () => {
  const headings = [...CLI_MD.matchAll(/^### `([a-z]+)`$/gm)].map((m) => m[1]);
  assert.deepEqual(headings, COMMAND_NAMES);
  assert.equal(headings.length, 16);
  for (const name of COMMAND_NAMES) {
    const start = CLI_MD.indexOf(`### \`${name}\`\n`);
    const end = CLI_MD.indexOf('\n### ', start + 1);
    const body = CLI_MD.slice(start, end);
    for (const row of ['| 引数 |', '| 人向けの出力 |', '| `--json` の鍵 |', '| 終了コード |', '| 断る理由の語 |', '| 次 |']) {
      assert.ok(body.includes(row), `${name} ${row}`);
    }
    assert.ok(CLI_MD.includes(`| \`node host/bin/aafc.mjs ${name}\` |`), `一覧に ${name}`);
  }
  const appendix = CLI_MD.slice(CLI_MD.indexOf('## 付録 A: 部品の口'));
  for (const part of ['bridge-client', 'intake', 'access', 'mention', 'handoff', 'context', 'people', 'delivery', 'ledger', 'piggyback', 'line-client', 'token', 'app・doctor']) {
    assert.ok(appendix.includes(`**${part}**`), part);
  }
  for (const fn of ['handleEnvelope', 'decide', 'startPairing', 'tryPair', 'onJoin', 'onLeave', 'isAddressed', 'submit', 'nextOpenItem', 'writeAnswer', 'createTask', 'closeTask', 'fetchFor', 'excerptFor', 'observe', 'memberJoined', 'memberLeft', 'blockFor', 'validateMentions', 'ensureBuildTask', 'deliverAnswer', 'sendProactive', 'sweep', 'canPush', 'reserve', 'commit', 'release', 'reconcile', 'enqueue', 'peek', 'markSent', 'duePromotions', 'getAccessToken', 'createApp', 'runDoctor']) {
    assert.ok(appendix.includes(`\`${fn}(`), fn);
  }
});

test('入口 bin/aafc.mjs を process として流す', () => {
  // URL の pathname は Windows ではドライブの字の前に区切りが付いた形になり path として読めないので、fileURLToPath で OS の path にする。
  const bin = fileURLToPath(BIN);
  const ok = spawnSync(process.execPath, [bin, '--help'], { encoding: 'utf8', env: { ...process.env, AAFC_HOME: home } });
  assert.equal(ok.status, 0);
  assert.match(ok.stdout, /^使い方: node host\/bin\/aafc\.mjs/);
  const bad = spawnSync(process.execPath, [bin, 'nope', '--json'], { encoding: 'utf8', env: { ...process.env, AAFC_HOME: home } });
  assert.equal(bad.status, 2);
  assert.equal(JSON.parse(bad.stdout).reason, 'command_unknown');
});
