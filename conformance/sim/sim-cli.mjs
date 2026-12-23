// 模擬の LINE の命令口。人の役が、公式の画面と LINE のアプリの代わりに使う。
// 使い方と口の一覧は README.md。出力は 1 行の JSON。チャネルシークレットは画面に出さない(secret-file でファイルへ)。
// 終了コード: 0 成功 / 2 使い方の誤り / 3 模擬に届かない / 4 模擬が断った(reason つき)

import fs from 'node:fs';
import path from 'node:path';
import { createLineSim, SimError } from './line-sim.mjs';

const EXIT = { ok: 0, usage: 2, unreachable: 3, refused: 4 };

class Usage extends Error {}

function out(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

function parseArgs(argv) {
  const positional = [];
  const flags = new Map();
  const valued = new Set(['sim', 'port', 'host', 'seed', 'work-dir', 'name', 'out', 'jwk-file', 'secret-file', 'type', 'value', 'by', 'text', 'parts',
    'user', 'chat', 'channel', 'mention', 'kind', 'ms', 'seconds', 'minutes', 'hours', 'days', 'route', 'status', 'times', 'hang-ms', 'member']);
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      const key = eq < 0 ? a.slice(2) : a.slice(2, eq);
      if (valued.has(key)) {
        let v;
        if (eq >= 0) v = a.slice(eq + 1);
        else {
          i += 1;
          v = argv[i];
          if (v === undefined) throw new Usage('--' + key + ' needs a value');
        }
        if (!flags.has(key)) flags.set(key, []);
        flags.get(key).push(v);
      } else {
        flags.set(key, [true]);
      }
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

const one = (flags, key) => (flags.has(key) ? flags.get(key)[0] : undefined);
const all = (flags, key) => (flags.has(key) ? flags.get(key) : []);
const has = (flags, key) => flags.has(key);

function need(positional, n, shape) {
  if (positional.length < n) throw new Usage('missing argument: ' + shape);
}

function toBool(word) {
  if (word === 'on') return true;
  if (word === 'off') return false;
  throw new Usage('use on or off');
}

function number(flags, key) {
  const v = one(flags, key);
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Usage('--' + key + ' must be a number');
  return n;
}

async function serve(flags) {
  const sim = createLineSim({
    seed: one(flags, 'seed'),
    workDir: one(flags, 'work-dir'),
    allowHttpEndpoint: !has(flags, 'require-https'),
  });
  const workDir = sim.ensureWorkDir();
  const { origin, port } = await sim.start({ port: number(flags, 'port') || 0, host: one(flags, 'host') });
  fs.writeFileSync(path.join(workDir, 'sim-info.json'), JSON.stringify({ origin, pid: process.pid }) + '\n');
  out({ ok: true, origin, port, pid: process.pid, workDir, infoFile: 'sim-info.json' });
  const stop = () => {
    sim.stop().then(() => process.exit(EXIT.ok), () => process.exit(EXIT.ok));
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  // 制御の口の shutdown でも止まる: サーバーが閉じたら、この process も終わる
  await new Promise((resolve) => {
    const timer = setInterval(() => {
      if (!sim.server) {
        clearInterval(timer);
        resolve();
      }
    }, 100);
  });
  return EXIT.ok;
}

async function call(origin, method, segs, body) {
  const url = origin.replace(/\/+$/, '') + '/' + ['_sim', ...segs].map(encodeURIComponent).join('/');
  let res;
  try {
    res = await fetch(url, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  } catch {
    out({ ok: false, reason: 'sim_unreachable', next: 'start the sim: node sim-cli.mjs serve' });
    return { exit: EXIT.unreachable };
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) {
    out({ ok: false, reason: data.error || 'refused', detail: data.detail || '', status: res.status });
    return { exit: EXIT.refused };
  }
  out(data);
  return { exit: EXIT.ok };
}

function sayBody(flags) {
  const user = one(flags, 'user');
  if (!user) throw new Usage('say needs --user');
  const body = { userId: user };
  if (has(flags, 'chat')) body.chatId = one(flags, 'chat');
  else if (has(flags, 'channel')) body.channelId = one(flags, 'channel');
  else throw new Usage('say needs --chat (group) or --channel (one to one)');
  const kind = one(flags, 'kind');
  if (kind) body.kind = kind;
  if (has(flags, 'parts')) {
    try {
      body.parts = JSON.parse(one(flags, 'parts'));
    } catch {
      throw new Usage('--parts must be JSON');
    }
  } else {
    const parts = [];
    if (has(flags, 'mention-bot')) parts.push({ mention: 'bot' });
    if (has(flags, 'mention-all')) parts.push({ mention: 'all' });
    for (const u of all(flags, 'mention')) parts.push({ mention: u });
    const text = one(flags, 'text');
    if (parts.length > 0) {
      if (text !== undefined) parts.push(' ' + text);
      body.parts = parts;
    } else if (text !== undefined) {
      body.text = text;
    } else if (kind === undefined || kind === 'text') {
      throw new Usage('say needs --text, --parts or a mention flag');
    }
  }
  if (has(flags, 'omit-speaker')) body.omitSpeaker = true;
  if (has(flags, 'legacy-mention')) body.legacyMention = true;
  if (has(flags, 'hide-mentioned-user-ids')) body.hideMentionedUserIds = true;
  return body;
}

function advanceBody(flags) {
  const units = { ms: 1, seconds: 1000, minutes: 60000, hours: 3600000, days: 86400000 };
  let total = 0;
  let seen = 0;
  for (const [k, f] of Object.entries(units)) {
    const n = number(flags, k);
    if (n !== undefined) {
      total += n * f;
      seen += 1;
    }
  }
  if (seen === 0) throw new Usage('advance needs --ms, --seconds, --minutes, --hours or --days');
  return { ms: total };
}

async function run(argv) {
  const { positional, flags } = parseArgs(argv);
  const [group, verb] = positional;
  if (!group) throw new Usage('a command is required');
  if (group === 'serve') return serve(flags);
  const origin = one(flags, 'sim') || process.env.LINE_SIM_ORIGIN;
  if (!origin) throw new Usage('--sim <origin> or LINE_SIM_ORIGIN is required');
  const id = positional[2];
  const id2 = positional[3];
  switch (group) {
    case 'health':
      return (await call(origin, 'GET', ['health'])).exit;
    case 'info':
      return (await call(origin, 'GET', ['info'])).exit;
    case 'shutdown':
      return (await call(origin, 'POST', ['shutdown'], {})).exit;
    case 'channel':
      switch (verb) {
        case 'create': {
          // --secret-file: 置いた受け取り役に入れたチャネルシークレットを、ファイルから読んで使う(画面には出さない)。
          const secretFile = one(flags, 'secret-file');
          const secret = secretFile ? fs.readFileSync(secretFile, 'utf8').trim() : undefined;
          return (await call(origin, 'POST', ['channels'], { displayName: one(flags, 'name'), useWebhook: has(flags, 'use-webhook'), allowJoinGroups: has(flags, 'allow-join-groups'), secret })).exit;
        }
        case 'show':
          need(positional, 3, 'channel show <channelId>');
          return (await call(origin, 'GET', ['channels', id])).exit;
        case 'secret-file': {
          need(positional, 3, 'channel secret-file <channelId> --out <file>');
          if (!one(flags, 'out')) throw new Usage('--out <file> is required');
          return (await call(origin, 'POST', ['channels', id, 'secret-file'], { file: one(flags, 'out') })).exit;
        }
        case 'key': {
          need(positional, 3, 'channel key <channelId> --jwk-file <file>');
          const file = one(flags, 'jwk-file');
          if (!file) throw new Usage('--jwk-file <file> is required');
          let jwk;
          try {
            jwk = JSON.parse(fs.readFileSync(file, 'utf8'));
          } catch {
            throw new Usage('the key file could not be read as JSON');
          }
          return (await call(origin, 'POST', ['channels', id, 'keys'], { jwk })).exit;
        }
        case 'webhook-use':
          need(positional, 4, 'channel webhook-use <channelId> on|off');
          return (await call(origin, 'PUT', ['channels', id, 'webhook-use'], { on: toBool(id2) })).exit;
        case 'webhook-redelivery':
          need(positional, 4, 'channel webhook-redelivery <channelId> on|off');
          return (await call(origin, 'PUT', ['channels', id, 'webhook-redelivery'], { on: toBool(id2) })).exit;
        case 'webhook-url':
          need(positional, 4, 'channel webhook-url <channelId> <url>');
          return (await call(origin, 'PUT', ['channels', id, 'webhook-endpoint'], { endpoint: id2 })).exit;
        case 'allow-join':
          need(positional, 4, 'channel allow-join <channelId> on|off');
          return (await call(origin, 'PUT', ['channels', id, 'allow-join-groups'], { on: toBool(id2) })).exit;
        case 'quota': {
          need(positional, 3, 'channel quota <channelId> --type limited|none [--value N]');
          return (await call(origin, 'PUT', ['channels', id, 'quota'], { type: one(flags, 'type'), value: number(flags, 'value') })).exit;
        }
        case 'api': {
          need(positional, 5, 'channel api <channelId> <name> on|off');
          return (await call(origin, 'PUT', ['channels', id, 'api-availability'], { name: id2, available: toBool(positional[4]) })).exit;
        }
        default:
          throw new Usage('channel: create | show | secret-file | key | webhook-url | webhook-use | webhook-redelivery | allow-join | quota | api');
      }
    case 'user':
      if (verb !== 'create') throw new Usage('user: create');
      return (await call(origin, 'POST', ['users'], { displayName: one(flags, 'name') })).exit;
    case 'group':
      if (verb === 'create') {
        return (await call(origin, 'POST', ['groups'], { name: one(flags, 'name'), type: one(flags, 'type'), members: all(flags, 'member') })).exit;
      }
      if (verb === 'show') {
        need(positional, 3, 'group show <chatId>');
        return (await call(origin, 'GET', ['chats', id])).exit;
      }
      throw new Usage('group: create | show');
    case 'friend':
      need(positional, 4, 'friend add|block <channelId> <userId>');
      if (verb === 'add') return (await call(origin, 'POST', ['channels', id, 'friends'], { userId: id2 })).exit;
      if (verb === 'block') return (await call(origin, 'POST', ['channels', id, 'blocks'], { userId: id2 })).exit;
      throw new Usage('friend: add | block');
    case 'bot':
      need(positional, 4, 'bot invite|remove <channelId> <chatId>');
      if (verb === 'invite') return (await call(origin, 'POST', ['channels', id, 'invite-bot'], { chatId: id2, byUserId: one(flags, 'by') })).exit;
      if (verb === 'remove') return (await call(origin, 'POST', ['channels', id, 'remove-bot'], { chatId: id2 })).exit;
      throw new Usage('bot: invite | remove');
    case 'member':
      need(positional, 4, 'member join|leave <chatId> <userId>');
      if (verb === 'join') return (await call(origin, 'POST', ['chats', id, 'join'], { userId: id2 })).exit;
      if (verb === 'leave') return (await call(origin, 'POST', ['chats', id, 'leave'], { userId: id2 })).exit;
      throw new Usage('member: join | leave');
    case 'say':
      return (await call(origin, 'POST', ['say'], sayBody(flags))).exit;
    case 'redeliver':
      need(positional, 2, 'redeliver <eventId>');
      return (await call(origin, 'POST', ['events', verb, 'redeliver'], {})).exit;
    case 'advance':
      return (await call(origin, 'POST', ['advance'], advanceBody(flags))).exit;
    case 'sent':
    case 'events':
    case 'requests':
    case 'usage':
      need(positional, 2, group + ' <channelId>');
      return (await call(origin, 'GET', ['channels', verb, group])).exit;
    case 'fail-next':
      return (await call(origin, 'POST', ['fail-next'], { route: one(flags, 'route'), status: number(flags, 'status'), times: number(flags, 'times'), after: has(flags, 'after'), hangMs: number(flags, 'hang-ms') })).exit;
    case 'clear-failures':
      return (await call(origin, 'POST', ['clear-failures'], {})).exit;
    default:
      throw new Usage('unknown command: ' + group);
  }
}

try {
  process.exitCode = await run(process.argv.slice(2));
} catch (err) {
  if (err instanceof Usage) {
    out({ ok: false, reason: 'usage', detail: err.message, next: 'see README.md' });
    process.exitCode = EXIT.usage;
  } else if (err instanceof SimError) {
    out({ ok: false, reason: err.reason, detail: err.detail });
    process.exitCode = EXIT.refused;
  } else {
    out({ ok: false, reason: 'sim_error', detail: String(err && err.message ? err.message : err).slice(0, 200) });
    process.exitCode = EXIT.unreachable;
  }
}
