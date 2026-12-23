// 命令 send: 先出しを頼む(spec/cli.md §2 send・spec/delivery.md §6)。
// 範囲(proactive.*)・メンション・本文を検査し、通れば state/outbox/<番号>.json を書く。送るのは常駐の見回り。
import { readFile } from 'node:fs/promises';
import { resolve as resolvePath } from 'node:path';
import { checkProactiveScope, splitText, MESSAGES_PER_SEND } from '../parts/delivery.mjs';
import { loadCommandConfig, openCommandParts } from '../parts/app.mjs';

const TARGET = /^(owner|[UCR][0-9a-f]{32})$/;
const USER = /^U[0-9a-f]{32}$/;
const SLOT = /^[A-Za-z0-9_]{1,20}$/;

// メンションの宛先の検査に使う people の部品(組み立ては parts/app.mjs)。
async function loadPeople(cmd) {
  return (await openCommandParts(cmd)).parts.people;
}

function parseMentions(cmd, list) {
  const out = {};
  for (const raw of list ?? []) {
    const eq = raw.indexOf('=');
    const slot = eq === -1 ? '' : raw.slice(0, eq);
    const target = eq === -1 ? '' : raw.slice(eq + 1);
    if (!SLOT.test(slot)) cmd.fail('usage_invalid', '--mention slot form');
    if (Object.hasOwn(out, slot)) cmd.fail('usage_invalid', '--mention slot given twice');
    if (target === 'all') out[slot] = { all: true };
    else if (USER.test(target)) out[slot] = { userId: target };
    else cmd.fail('usage_invalid', '--mention target form');
  }
  return out;
}

async function readTextArg(cmd, where) {
  if (where === '-') {
    const chunks = [];
    for await (const chunk of cmd.stdio.stdin) chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
    return Buffer.concat(chunks).toString('utf8');
  }
  try {
    return await readFile(resolvePath(where), 'utf8');
  } catch {
    return cmd.fail('usage_invalid', '--text-file unreadable');
  }
}

export function createSendCommand(deps = {}) {
  const people = deps.loadPeople ?? loadPeople;
  return {
    name: 'send',
    summary: '先出しを頼む(送るのは常駐の見回り)',
    usage:
      'send --to <owner|会話の ID> --text-file <ファイル|-> [--priority urgent|normal|low] [--mention <置き場>=<利用者の ID>]… [--mention <置き場>=all]… [--used <利用者の ID>]… [--json]',
    options: {
      to: { type: 'string' },
      'text-file': { type: 'string' },
      priority: { type: 'string', enum: ['urgent', 'normal', 'low'] },
      mention: { type: 'string', repeat: true },
      used: { type: 'string', repeat: true },
    },
    positionals: { min: 0, max: 0 },
    async run(cmd) {
      const to = cmd.options.to;
      const where = cmd.options['text-file'];
      if (to === undefined) cmd.fail('usage_invalid', '--to required');
      if (where === undefined) cmd.fail('usage_invalid', '--text-file required');
      if (!TARGET.test(to)) cmd.fail('usage_invalid', '--to form');
      const priority = cmd.options.priority ?? 'normal';
      const mentions = parseMentions(cmd, cmd.options.mention);
      const used = [...(cmd.options.used ?? [])];
      for (const u of used) if (!USER.test(u)) cmd.fail('usage_invalid', '--used form');

      const { core } = cmd;
      const config = await loadCommandConfig(cmd);
      const store = core.createStore(cmd.home);
      const schema = core.createSchema();
      const clock = core.createClock({ home: cmd.home, env: cmd.env });
      const access = await store.readJson('state/access.json');
      const scope = checkProactiveScope(config, access, to);
      if (!scope.ok) cmd.fail(scope.reason, 'to');

      const text = await readTextArg(cmd, where);
      if (text.length === 0) cmd.fail('answer_invalid', 'text empty');
      const messages = splitText(text).length;
      if (messages > MESSAGES_PER_SEND) cmd.fail('answer_too_long', `messages ${messages}`);

      const slots = Object.keys(mentions);
      let mentionCount = 0;
      if (slots.length > 0) {
        if (config.proactive?.mentions !== 'roster') cmd.fail('mention_out_of_scope', 'proactive.mentions');
        const checker = await people(cmd);
        const result = await checker.validateMentions({ conversation: scope.target, text, mentions, scope: 'proactive', requesterUserId: null });
        mentionCount = Number.isInteger(result?.count) ? result.count : slots.length;
      }

      const id = clock.newId('o');
      const item = { schema: 'aafc-outbox/1', id, to, text, priority, createdAt: clock.iso() };
      if (slots.length > 0) item.mentions = mentions;
      if (used.length > 0) item.usedPeople = used;
      schema.check('outbox-item', item, 'answer_invalid');
      const file = `state/outbox/${id}.json`;
      await store.writeJson(file, item);
      return {
        data: { id, file, priority, to, messages, mentionCount },
        lines: [`頼みました: ${id}(${priority})`, `ファイル: ${file}`],
      };
    },
  };
}

export function register(program) {
  program.command(createSendCommand());
}
