// 命令 purge の試験。保持を過ぎた物だけを片付け、設定・鍵・許可リスト・人の記録・台帳には触れない。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../lib/cli.mjs';
import { createSchema } from '../lib/core/schema.mjs';
import { createStore } from '../lib/core/store.mjs';

const NOW = '2030-03-01T00:00:00.000Z';
const OWNER = 'U' + 'a'.repeat(32);
const MEMBER = 'U' + 'b'.repeat(32);
const MEMBER2 = 'U' + 'd'.repeat(32);
const GROUP = 'C' + 'c'.repeat(32);
const schema = createSchema();

function sink() {
  const chunks = [];
  return { write: (s) => chunks.push(String(s)), text: () => chunks.join('') };
}

async function cli(h, argv, extraEnv = {}) {
  const stdout = sink();
  const stderr = sink();
  const code = await main(argv, { env: { ...h.env, ...extraEnv }, stdout, stderr });
  const out = stdout.text();
  const err = stderr.text();
  return { code, out, err, json: argv.includes('--json') ? JSON.parse(out.trim().split('\n').at(-1)) : null };
}

const sha = (text) => createHash('sha256').update(text).digest('hex');

async function listAll(dir) {
  const out = [];
  async function walk(d, rel) {
    for (const name of (await readdir(d)).sort()) {
      const abs = join(d, name);
      const r = rel ? `${rel}/${name}` : name;
      const st = await stat(abs);
      if (st.isDirectory()) await walk(abs, r);
      else out.push(r);
    }
  }
  await walk(dir, '');
  return out;
}

async function fingerprint(dir) {
  const out = [];
  async function walk(d, rel) {
    for (const name of (await readdir(d)).sort()) {
      const abs = join(d, name);
      const st = await stat(abs);
      const r = rel ? `${rel}/${name}` : name;
      if (st.isDirectory()) {
        out.push(`d ${r} ${(st.mode & 0o777).toString(8)} ${st.mtimeMs}`);
        await walk(abs, r);
      } else {
        out.push(`f ${r} ${(st.mode & 0o777).toString(8)} ${st.mtimeMs} ${sha(await readFile(abs))}`);
      }
    }
  }
  await walk(dir, '');
  return out.join('\n');
}

function question(id, over = {}) {
  return {
    schema: 'aafc-question/1',
    id,
    kind: 'question',
    receivedAt: '2030-01-10T10:00:00.000Z',
    eventTimestamp: '2030-01-10T10:00:00.000Z',
    conversation: { type: 'group', id: GROUP, name: 'Group Name' },
    requesterUserId: OWNER,
    text: 'secret question body',
    webhookEventId: 'event-1',
    followUps: [{ at: '2030-01-10T10:05:00.000Z', text: 'secret follow-up body', requesterUserId: OWNER }],
    lastActivityAt: '2030-01-10T10:05:00.000Z',
    speechStyle: 'casual',
    threadHistory: [{ id: 'q-20300101-100000-fffff0', receivedAt: '2030-01-01T10:00:00.000Z', text: 'secret history body', followUps: [{ at: '2030-01-01T10:01:00.000Z', text: 'secret history follow-up' }], answerText: 'secret history answer', closeReason: 'answered' }],
    contextExcerpt: 'secret context excerpt',
    people: {
      requester: { userId: OWNER, displayName: 'Owner Name', isOwner: true, mentionable: true, recordStatus: 'seen', record: null },
      mentioned: [{ userId: OWNER, displayName: 'Owner Name', isOwner: true, mentionable: true, recordStatus: 'seen', record: null }],
      roster: [{ userId: OWNER, displayName: 'Owner Name', addressAs: null, relationToOwner: null, distance: 'neutral', mentionable: true }],
    },
    closedAt: '2030-01-12T00:00:00.000Z',
    closeReason: 'answered',
    ...over,
  };
}

const Q_OLD = 'q-20300110-100000-aaaaaa';
const Q_RECENT = 'q-20300220-100000-bbbbbb';
const Q_OPEN = 'q-20300105-100000-cccccc';
const Q_BAD = 'q-20300106-100000-dddddd';
const A_OLD = 'q-20300110-100001-aaaaaa';
const A_RECENT = 'q-20300225-100001-bbbbbb';
const A_PENDING = 'q-20300105-100001-cccccc';
const O_OLD = 'o-20300110-100000-aaaaaa';
const O_RECENT = 'o-20300225-100000-bbbbbb';
const O_PENDING = 'o-20300105-100000-cccccc';
const P_DUE = 'q-20300105-090000-000001';
const P_WAITING = 'q-20300105-090000-000002';
const P_RECENT = 'q-20300225-090000-000003';

const answer = (id, answeredAt) => ({ schema: 'aafc-answer/1', id, text: 'secret answer body', mentions: null, usedPeople: [], answeredAt });
const outbox = (id, createdAt) => ({ schema: 'aafc-outbox/1', id, to: OWNER, text: 'secret outbox body', mentions: null, usedPeople: [], priority: 'normal', createdAt });
const pig = (id, status, over = {}) => ({ id, to: OWNER, kind: 'answer', text: 'secret piggyback body', mentions: null, priority: 'normal', status, queuedAt: '2030-01-05T09:00:00.000Z', sentAt: null, ...over });

const PROTECTED = [
  'config.json',
  'secrets/bridge-shared-secret',
  'secrets/assertion-private-key.pem',
  'secrets/channel-access-token.json',
  'state/access.json',
  'state/pairing.json',
  `state/people/${OWNER}.json`,
  'state/deliveries.jsonl',
  'state/push-ledger/2030-03.json',
  'state/tasks/t-20300101-100000-aaaaaa.json',
  'state/status.json',
  'state/log/events-2030-01.jsonl',
  'state/rejections/q-20300101-100000-aaaaaa.json',
  `state/context/${GROUP}.json`,
  `state/answers/${A_PENDING}.json`,
  `state/outbox/${O_PENDING}.json`,
  `state/questions/${Q_RECENT}.json`,
  `state/questions/${Q_OPEN}.json`,
  `state/answers/consumed/${A_RECENT}.json`,
  `state/outbox/consumed/${O_RECENT}.json`,
  `state/conversations/${OWNER}.json`,
  'state/seen-events/2030-02-27.txt',
  'state/seen-events/2030-02-28.txt',
  'state/seen-events/2030-03-01.txt',
];

async function newHome(t, { retention = { messageTextDays: 30, lineProfileHours: 24 } } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'aafc-purge-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const home = join(root, 'home');
  const env = { AAFC_HOME: home, AAFC_TEST_MODE: '1', AAFC_NOW: NOW };
  assert.equal(await main(['init', '--test'], { env, stdout: sink(), stderr: sink() }), 0);
  const cfg = JSON.parse(await readFile(join(home, 'config.json'), 'utf8'));
  cfg.bridge.url = 'wss://bridge.example.com/bridge';
  cfg.line.channelId = '1234567890';
  cfg.line.assertionKid = 'kid-2030';
  cfg.retention = retention;
  await writeFile(join(home, 'config.json'), JSON.stringify(cfg, null, 2));
  const w = async (rel, value) => {
    await mkdir(join(home, ...rel.split('/').slice(0, -1)), { recursive: true });
    await writeFile(join(home, ...rel.split('/')), typeof value === 'string' ? value : `${JSON.stringify(value, null, 2)}\n`);
  };
  // 片付ける物
  await w(`state/questions/${Q_OLD}.json`, question(Q_OLD));
  await w(`state/questions/${Q_RECENT}.json`, question(Q_RECENT, { closedAt: '2030-02-20T00:00:00.000Z' }));
  await w(`state/questions/${Q_OPEN}.json`, question(Q_OPEN, { closedAt: null, closeReason: null }));
  await w(`state/questions/${Q_BAD}.json`, '{ not json');
  await w(`state/answers/consumed/${A_OLD}.json`, answer(A_OLD, '2030-01-10T10:10:00.000Z'));
  await w(`state/answers/consumed/${A_RECENT}.json`, answer(A_RECENT, '2030-02-25T10:10:00.000Z'));
  await w(`state/answers/${A_PENDING}.json`, answer(A_PENDING, '2030-01-05T10:10:00.000Z'));
  await w(`state/outbox/consumed/${O_OLD}.json`, outbox(O_OLD, '2030-01-10T10:10:00.000Z'));
  await w(`state/outbox/consumed/${O_RECENT}.json`, outbox(O_RECENT, '2030-02-25T10:10:00.000Z'));
  await w(`state/outbox/${O_PENDING}.json`, outbox(O_PENDING, '2030-01-05T10:10:00.000Z'));
  const rows = [
    JSON.stringify(pig(P_DUE, 'waiting')),
    JSON.stringify(pig(P_WAITING, 'waiting')),
    'not a json line',
    JSON.stringify(pig(P_DUE, 'sent', { sentAt: '2030-01-06T09:00:00.000Z' })),
    JSON.stringify(pig(P_RECENT, 'sent', { queuedAt: '2030-02-25T09:00:00.000Z', sentAt: '2030-02-25T09:01:00.000Z' })),
  ];
  await w('state/piggyback.jsonl', `${rows.join('\n')}\n`);
  const member = (name, fetchedAt) => ({ firstSeenAt: '2030-01-01T00:00:00.000Z', lastSeenAt: '2030-02-28T00:00:00.000Z', present: true, displayName: name === null ? null : { value: name, fetchedAt } });
  await w(`state/roster/${GROUP}.json`, { schema: 'aafc-roster/1', conversationId: GROUP, members: { [OWNER]: member('Old Name', '2030-02-20T00:00:00.000Z'), [MEMBER]: member('Fresh Name', '2030-02-28T12:00:00.000Z'), [MEMBER2]: member(null) }, updatedAt: '2030-02-28T12:00:00.000Z' });
  await w(`state/conversations/${GROUP}.json`, { schema: 'aafc-conversation/1', id: GROUP, type: 'group', status: 'active', name: { value: 'Old Group', fetchedAt: '2030-02-20T00:00:00.000Z' } });
  await w(`state/conversations/${OWNER}.json`, { schema: 'aafc-conversation/1', id: OWNER, type: 'user', status: 'active', name: { value: 'Fresh Owner', fetchedAt: '2030-02-28T12:00:00.000Z' } });
  for (const day of ['2030-02-25', '2030-02-26', '2030-02-27', '2030-02-28', '2030-03-01']) await w(`state/seen-events/${day}.txt`, 'event-a\nevent-b\n');
  // 片付けない物
  await w('state/access.json', { schema: 'aafc-access/1', rev: 1, owner: OWNER, users: [OWNER], groups: [], rooms: [], candidates: [] });
  await w('state/pairing.json', { schema: 'aafc-pairing/1', codeHash: 'x', salt: 'y', role: 'user' });
  await w(`state/people/${OWNER}.json`, { schema: 'aafc-person/1', userId: OWNER, notes: ['secret note'], updatedAt: '2030-01-01T00:00:00.000Z' });
  await w('state/deliveries.jsonl', `${JSON.stringify({ id: Q_OLD, status: 'delivered', via: 'reply' })}\n`);
  await w('state/push-ledger/2030-03.json', { schema: 'aafc-push-ledger/1', month: '2030-03', used: 1, reserved: [] });
  await w('state/tasks/t-20300101-100000-aaaaaa.json', { schema: 'aafc-task/1', id: 't-20300101-100000-aaaaaa', closedAt: '2030-01-02T00:00:00.000Z' });
  await w('state/status.json', { schema: 'aafc-status/1', pid: 1, stoppedAt: '2030-01-01T00:00:00.000Z' });
  await w('state/log/events-2030-01.jsonl', `${JSON.stringify({ at: '2030-01-01T00:00:00.000Z', event: 'x' })}\n`);
  await w('state/rejections/q-20300101-100000-aaaaaa.json', { schema: 'aafc-rejection/1', id: 'q-20300101-100000-aaaaaa' });
  await w(`state/context/${GROUP}.json`, { contract: 'context-provider/1', status: 'ok', text: 'secret context' });
  await w('secrets/channel-access-token.json', { schema: 'aafc-token-cache/1', accessToken: 'unused', expiresAt: NOW });
  return { root, home, env };
}

async function protectedPrints(home) {
  const out = {};
  for (const rel of PROTECTED) out[rel] = sha(await readFile(join(home, ...rel.split('/'))));
  return out;
}

const read = async (h, rel) => JSON.parse(await readFile(join(h.home, ...rel.split('/')), 'utf8'));

test('--dry-run は数えるだけ: 置き場の全部(内容・権限・更新時刻・dir)が 1 つも変わらず、錠の dir も作らない', async (t) => {
  const h = await newHome(t);
  await rm(join(h.home, 'state', 'locks'), { recursive: true });
  const before = await fingerprint(h.home);
  const r = await cli(h, ['purge', '--dry-run', '--json']);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(Object.keys(r.json), ['ok', 'command', 'dryRun', 'counts']);
  assert.equal(r.json.dryRun, true);
  assert.deepEqual(r.json.counts, { messageText: 4, lineProfile: 2, seenEvents: 2 });
  assert.equal(await fingerprint(h.home), before);
  const human = await cli(h, ['purge', '--dry-run']);
  assert.equal(human.out, '数えるだけ\n本文: 4\nLINE の名前の控え: 2\n重複の控え: 2\n');
  assert.equal(await fingerprint(h.home), before);
});

test('purge: 数と中身。閉じた質問・取り込み済みの答えと先出し・送り終えた相乗りの本文だけが空になる', async (t) => {
  const h = await newHome(t);
  const protectedBefore = await protectedPrints(h.home);
  const filesBefore = await listAll(h.home);
  const r = await cli(h, ['purge', '--json']);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json.dryRun, false);
  assert.deepEqual(r.json.counts, { messageText: 4, lineProfile: 2, seenEvents: 2 });
  assert.match(r.err, /^読めずに飛ばした: state\/questions\/q-20300106-100000-dddddd\.json\n$/);

  const q = await read(h, `state/questions/${Q_OLD}.json`);
  const want = question(Q_OLD);
  want.text = '';
  want.followUps[0].text = '';
  want.threadHistory[0].text = '';
  want.threadHistory[0].followUps[0].text = '';
  want.threadHistory[0].answerText = '';
  want.contextExcerpt = null;
  // 同じファイルに写した LINE の名前(会話の名前・人の表示名)も空にする
  want.conversation.name = null;
  want.people.requester.displayName = null;
  want.people.mentioned[0].displayName = null;
  want.people.roster[0].displayName = null;
  want.purgedAt = NOW;
  assert.deepEqual(q, want);
  assert.ok(schema.validate('question', q).ok, '片付けた質問も質問の形に合う');
  assert.ok(schema.validate('question', question(Q_OLD)).ok);

  assert.deepEqual(await read(h, `state/answers/consumed/${A_OLD}.json`), { ...answer(A_OLD, '2030-01-10T10:10:00.000Z'), text: '', purgedAt: NOW });
  assert.deepEqual(await read(h, `state/outbox/consumed/${O_OLD}.json`), { ...outbox(O_OLD, '2030-01-10T10:10:00.000Z'), text: '', purgedAt: NOW });

  const lines = (await readFile(join(h.home, 'state', 'piggyback.jsonl'), 'utf8')).split('\n');
  assert.equal(lines.length, 6, '行の数と末尾の改行は変わらない');
  assert.deepEqual(JSON.parse(lines[0]), { ...pig(P_DUE, 'waiting'), text: '', purgedAt: NOW }, '同じ番号の古い行も空にする');
  assert.equal(lines[1], JSON.stringify(pig(P_WAITING, 'waiting')), '待ちのままの行は触れない');
  assert.equal(lines[2], 'not a json line', '壊れた行はそのまま残す');
  assert.deepEqual(JSON.parse(lines[3]), { ...pig(P_DUE, 'sent', { sentAt: '2030-01-06T09:00:00.000Z' }), text: '', purgedAt: NOW });
  assert.equal(lines[4], JSON.stringify(pig(P_RECENT, 'sent', { queuedAt: '2030-02-25T09:00:00.000Z', sentAt: '2030-02-25T09:01:00.000Z' })));
  assert.equal(lines[5], '');

  const roster = await read(h, `state/roster/${GROUP}.json`);
  assert.equal(roster.members[OWNER].displayName, null);
  assert.equal(roster.members[MEMBER].displayName.value, 'Fresh Name');
  assert.equal(roster.members[MEMBER2].displayName, null);
  assert.equal(roster.updatedAt, '2030-02-28T12:00:00.000Z');
  assert.ok(schema.validate('roster', roster).ok);
  assert.equal((await read(h, `state/conversations/${GROUP}.json`)).name, null);

  const days = (await readdir(join(h.home, 'state', 'seen-events'))).sort();
  assert.deepEqual(days, ['2030-02-27.txt', '2030-02-28.txt', '2030-03-01.txt']);

  assert.deepEqual(await protectedPrints(h.home), protectedBefore, '設定・鍵・許可リスト・人の記録・台帳・配達の記録・開いた物・保持の内の物は 1 byte も変わらない');
  const filesAfter = await listAll(h.home);
  assert.deepEqual(filesBefore.filter((f) => !filesAfter.includes(f)), ['state/seen-events/2030-02-25.txt', 'state/seen-events/2030-02-26.txt'], '消えたのは古い重複の控えだけ');
  assert.deepEqual(filesAfter.filter((f) => !filesBefore.includes(f)), []);
  assert.deepEqual(await readdir(join(h.home, 'state', 'locks')), [], '錠を残さない');
});

test('purge は何度流しても同じ: 2 回目は全部 0 で、置き場は変わらない', async (t) => {
  const h = await newHome(t);
  await cli(h, ['purge']);
  const before = await fingerprint(h.home);
  const r = await cli(h, ['purge', '--json']);
  assert.deepEqual(r.json.counts, { messageText: 0, lineProfile: 0, seenEvents: 0 });
  const dry = await cli(h, ['purge', '--dry-run', '--json']);
  assert.deepEqual(dry.json.counts, { messageText: 0, lineProfile: 0, seenEvents: 0 });
  assert.equal(await fingerprint(h.home), before);
});

test('purge の人向けの出力: 種類ごとに <種類>: <数>', async (t) => {
  const h = await newHome(t);
  const r = await cli(h, ['purge']);
  assert.equal(r.code, 0);
  assert.equal(r.out, '本文: 4\nLINE の名前の控え: 2\n重複の控え: 2\n');
});

test('本文の保持が無い設定(messageTextDays が null)では、本文に触れず、名前の控えと重複の控えだけ片付ける', async (t) => {
  const h = await newHome(t, { retention: { messageTextDays: null, lineProfileHours: 24 } });
  const q = await readFile(join(h.home, 'state', 'questions', `${Q_OLD}.json`), 'utf8');
  const pg = await readFile(join(h.home, 'state', 'piggyback.jsonl'), 'utf8');
  const r = await cli(h, ['purge', '--json']);
  assert.deepEqual(r.json.counts, { messageText: 0, lineProfile: 2, seenEvents: 2 });
  assert.equal(await readFile(join(h.home, 'state', 'questions', `${Q_OLD}.json`), 'utf8'), q);
  assert.equal(await readFile(join(h.home, 'state', 'piggyback.jsonl'), 'utf8'), pg);
  const unset = await newHome(t, { retention: {} });
  assert.deepEqual((await cli(unset, ['purge', '--dry-run', '--json'])).json.counts, { messageText: 0, lineProfile: 2, seenEvents: 2 });
});

test('保持の長さは設定のとおり: 質問は閉じた日、答えと先出しは書いた日で数える。名前は lineProfileHours で決まる', async (t) => {
  const none = await newHome(t, { retention: { messageTextDays: 60, lineProfileHours: 1 } });
  const r = await cli(none, ['purge', '--dry-run', '--json']);
  assert.equal(r.json.counts.messageText, 0, '60 日前は 12 月 31 日');
  assert.equal(r.json.counts.lineProfile, 4, '1 時間より古い名前は 4 つ(新しい名前も 12 時間前)');
  const mid = await newHome(t, { retention: { messageTextDays: 49, lineProfileHours: 24 } });
  assert.equal((await cli(mid, ['purge', '--dry-run', '--json'])).json.counts.messageText, 3, '1 月 12 日に閉じた質問はまだ。1 月 10 日の答え・先出しと 1 月 6 日の相乗りは対象');
  const all = await newHome(t, { retention: { messageTextDays: 47, lineProfileHours: 24 } });
  assert.equal((await cli(all, ['purge', '--dry-run', '--json'])).json.counts.messageText, 4);
});

test('開いている質問・保存前の答えと先出し・待ちの相乗りは、どれだけ古くても残る', async (t) => {
  const h = await newHome(t, { retention: { messageTextDays: 1, lineProfileHours: 24 } });
  await cli(h, ['purge']);
  assert.equal((await read(h, `state/questions/${Q_OPEN}.json`)).text, 'secret question body');
  assert.equal((await read(h, `state/answers/${A_PENDING}.json`)).text, 'secret answer body');
  assert.equal((await read(h, `state/outbox/${O_PENDING}.json`)).text, 'secret outbox body');
  const lines = (await readFile(join(h.home, 'state', 'piggyback.jsonl'), 'utf8')).split('\n');
  assert.equal(JSON.parse(lines[1]).text, 'secret piggyback body');
  assert.equal((await read(h, `state/questions/${Q_OLD}.json`)).text, '');
  assert.equal((await read(h, `state/questions/${Q_RECENT}.json`)).text, '', '1 日の保持なら 2 月 20 日の質問も対象');
});

test('設定が読めなければ、何も片付けずに断る(internal_error・3)', async (t) => {
  const h = await newHome(t);
  await writeFile(join(h.home, 'config.json'), '{ "schema": "aafc-config/1", "retention": { "messageTextDays": 0 } }');
  const before = await fingerprint(h.home);
  const r = await cli(h, ['purge', '--json']);
  assert.equal(r.code, 3);
  assert.equal(r.json.reason, 'internal_error');
  assert.equal(await fingerprint(h.home), before);
});

test('置き場が無ければ home_missing(3)。引数の誤りは 2。--dry-run=1 は 2', async (t) => {
  const h = await newHome(t);
  const gone = await cli(h, ['purge', '--json'], { AAFC_HOME: join(h.root, 'nowhere') });
  assert.equal(gone.code, 3);
  assert.equal(gone.json.reason, 'home_missing');
  assert.equal((await cli(h, ['purge', 'extra', '--json'])).code, 2);
  assert.equal((await cli(h, ['purge', '--apply', '--json'])).code, 2);
  assert.equal((await cli(h, ['purge', '--dry-run=1', '--json'])).code, 2);
});

test('質問は会話の錠の中で書き直す: 錠が開くまで待ち、開いたら片付ける', async (t) => {
  const h = await newHome(t);
  const store = createStore(h.home);
  const lock = await store.acquireLock(`conversation-${GROUP}`);
  let finished = false;
  const run = cli(h, ['purge', '--json']).then((r) => {
    finished = true;
    return r;
  });
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(finished, false, '錠が開くまで終わらない');
  assert.equal((await read(h, `state/questions/${Q_OLD}.json`)).text, 'secret question body');
  await lock.release();
  const r = await run;
  assert.equal(r.code, 0, r.err);
  assert.equal((await read(h, `state/questions/${Q_OLD}.json`)).text, '');
});

test('purge と相乗りの追記が重なっても、追記した行は 1 行も消えない', async (t) => {
  const h = await newHome(t);
  const store = createStore(h.home);
  const added = Array.from({ length: 20 }, (_, i) => pig(`q-20300228-100000-${String(i).padStart(6, '0')}`, 'waiting', { queuedAt: '2030-02-28T10:00:00.000Z' }));
  const appends = (async () => {
    for (const row of added) await store.appendJsonl('state/piggyback.jsonl', row);
  })();
  const purges = [1, 2, 3].map(() => cli(h, ['purge', '--json']));
  const results = await Promise.all([appends, ...purges]);
  for (const r of results.slice(1)) assert.equal(r.code, 0, r.err);
  const text = await readFile(join(h.home, 'state', 'piggyback.jsonl'), 'utf8');
  for (const row of added) assert.equal(text.split('\n').filter((l) => l.includes(`"${row.id}"`)).length, 1, row.id);
  assert.equal(text.split('\n').filter((l) => l.includes('secret piggyback body')).length, 22, '待ちの 2 行と追記の 20 行は本文が残り、片付けた行は本文が無い');
  const counts = results.slice(1).map((r) => r.json.counts.messageText).reduce((a, b) => a + b, 0);
  assert.ok(counts >= 4, '4 件は誰かが片付けた');
});

test('purge の出力に本文・名前・絶対 path が出ない', async (t) => {
  const h = await newHome(t);
  const r = await cli(h, ['purge']);
  const j = await cli(h, ['purge', '--json']);
  for (const text of [r.out, r.err, j.out, j.err]) {
    for (const v of ['secret', 'Old Name', 'Old Group', h.home]) assert.equal(text.includes(v), false, v);
  }
});
