// 命令 people: 人の記録を見る・書く・忘れる(spec/cli.md の people)。
import { createPeople } from '../parts/people.mjs';
import { loadCommandConfig } from '../parts/app.mjs';

const ENTRY = 'node host/bin/aafc.mjs';
const USER_ID = /^U[0-9a-f]{32}$/;
const CONVERSATION_ID = /^[UCR][0-9a-f]{32}$/;
const CLEAR_FIELDS = /^(addressAs|relationToOwner|role|distance|notes|perConversation\.[UCR][0-9a-f]{32})$/;

// 選択肢ごとに、使える命令。
const OPTION_ACTIONS = Object.freeze({
  conversation: ['list', 'set'],
  status: ['list'],
  rev: ['set'],
  'address-as': ['set'],
  relation: ['set'],
  role: ['set'],
  distance: ['set'],
  note: ['set'],
  'conversation-note': ['set'],
  clear: ['set'],
  basis: ['set'],
  'basis-conversation': ['set'],
});

function oneLine(text) {
  return String(text).replace(/[\r\n\t]+/g, ' ');
}

function usage(cmd, detail) {
  return cmd.fail('usage_invalid', detail, { next: `${ENTRY} people --help` });
}

function checkUsage(cmd) {
  const { action, positionals, options } = cmd;
  for (const name of Object.keys(options)) {
    if (!OPTION_ACTIONS[name].includes(action)) usage(cmd, `--${name} は ${action} では使えません`);
  }
  if (action === 'list' && positionals.length !== 0) usage(cmd, 'list は引数を取りません');
  if (action !== 'list' && positionals.length !== 1) usage(cmd, `${action} は利用者の ID を 1 つ取ります`);
  if (positionals.length === 1 && !USER_ID.test(positionals[0])) usage(cmd, '利用者の ID の形が違います');
  if (options.conversation !== undefined && !CONVERSATION_ID.test(options.conversation)) usage(cmd, '会話の ID の形が違います');
  if (options['basis-conversation'] !== undefined && !CONVERSATION_ID.test(options['basis-conversation'])) {
    usage(cmd, '会話の ID の形が違います');
  }
  if (action === 'set') {
    if (options.rev === undefined || options.rev < 1) usage(cmd, '--rev に 1 以上の版を渡します');
    if ((options['conversation-note'] !== undefined) !== (options.conversation !== undefined)) {
      usage(cmd, '--conversation と --conversation-note は組で渡します');
    }
    for (const name of options.clear ?? []) {
      if (!CLEAR_FIELDS.test(name)) usage(cmd, '--clear に渡せない欄です');
    }
  }
}

// 置き場・設定・時刻・記録から、命令だけで動く部品を作る(常駐の外なので LINE の口は持たない)。
async function buildPeople(cmd) {
  const { core } = cmd;
  const store = core.createStore(cmd.home);
  const config = await loadCommandConfig(cmd);
  const clock = core.createClock({ home: cmd.home, env: cmd.env });
  const schema = core.createSchema();
  const log = core.createLog({ store, clock, schema, stderr: cmd.stdio.stderr, home: cmd.home });
  return createPeople({
    home: cmd.home,
    config,
    store,
    clock,
    log,
    reasons: core.reasons,
    schema,
    hmac: core.hmac,
    ports: {},
    parts: {},
    secrets: {},
  });
}

// 部品の断りの next にある <利用者の ID> などの印を、分かる値で置き換える。
async function withNext(cmd, fill, fn) {
  const { reasons } = cmd.core;
  try {
    return await fn();
  } catch (err) {
    if (reasons.isReasonError(err) && typeof err.next === 'string' && /<[^<>]+>/.test(err.next)) {
      throw new reasons.ReasonError(err.reason, err.detail, { next: reasons.fillNext(err.next, fill), exit: err.exitCode });
    }
    throw err;
  }
}

function listLine(person) {
  return [person.userId, person.status, person.addressAs ?? '-', person.distance ?? '-'].map(oneLine).join(' ');
}

function listItem(person) {
  return {
    userId: person.userId,
    status: person.status,
    addressAs: person.addressAs ?? null,
    relationToOwner: person.relationToOwner ?? null,
    distance: person.distance ?? null,
    displayName: person.displayName ?? null,
    updatedAt: person.updatedAt,
    rev: person.rev,
  };
}

function patchFrom(options) {
  const fields = {};
  if (options['address-as'] !== undefined) fields.addressAs = options['address-as'];
  if (options.relation !== undefined) fields.relationToOwner = options.relation;
  if (options.role !== undefined) fields.role = options.role;
  if (options.distance !== undefined) fields.distance = options.distance;
  if (options.note !== undefined) fields.notes = options.note;
  if (options['conversation-note'] !== undefined) fields[`perConversation.${options.conversation}`] = options['conversation-note'];
  const patch = { fields, clear: options.clear ?? [] };
  if (options.basis !== undefined) {
    patch.basis = { source: options.basis, conversationId: options['basis-conversation'] ?? null };
  }
  return patch;
}

async function listPeople(cmd, people) {
  const { conversation, status } = cmd.options;
  if (conversation !== undefined && !(await people.knowsConversation(conversation))) cmd.fail('conversation_unknown');
  const found = await people.list({ conversationId: conversation ?? null, status: status ?? null });
  return { data: { people: found.map(listItem) }, lines: found.map(listLine) };
}

async function showPerson(cmd, people, userId) {
  const person = await people.get(userId);
  const conversations = await people.conversationsOf(userId);
  if (person === null) cmd.fail('person_unknown');
  const lines = [...JSON.stringify(person, null, 2).split('\n'), `名簿に居る会話: ${conversations.length}`];
  return { data: { person, conversations }, lines };
}

async function setPerson(cmd, people, userId) {
  const patch = patchFrom(cmd.options);
  const written = await people.set(userId, patch, { rev: cmd.options.rev });
  const fields = [...Object.keys(patch.fields), ...patch.clear];
  return {
    data: { userId, rev: written.rev, status: written.status, fields },
    lines: [`書きました: ${userId}(版 ${written.rev})`],
  };
}

async function forgetPerson(cmd, people, userId) {
  const { changed } = await people.forget(userId);
  return {
    data: { userId, changed },
    lines: [changed ? `消しました: ${userId}` : `変わりません: ${userId}`],
  };
}

export function register(program) {
  program.command({
    name: 'people',
    summary: '人の記録を見る・書く・忘れる',
    usage:
      'people list [--conversation <会話の ID>] [--status seen|profiled] | people show <利用者の ID> | ' +
      'people set <利用者の ID> --rev <版> [--address-as <文>] [--relation <文>] [--role <文>] [--distance close|neutral|formal] ' +
      '[--note <文>]… [--conversation <会話の ID> --conversation-note <文>…] [--clear <欄>]… ' +
      '[--basis provider|owner-said|self-said] [--basis-conversation <会話の ID>] | people forget <利用者の ID>',
    actions: ['list', 'show', 'set', 'forget'],
    options: {
      conversation: { type: 'string' },
      status: { type: 'string', enum: ['seen', 'profiled'] },
      rev: { type: 'integer' },
      'address-as': { type: 'string' },
      relation: { type: 'string' },
      role: { type: 'string' },
      distance: { type: 'string', enum: ['close', 'neutral', 'formal'] },
      note: { type: 'string', repeat: true },
      'conversation-note': { type: 'string', repeat: true },
      clear: { type: 'string', repeat: true },
      basis: { type: 'string', enum: ['provider', 'owner-said', 'self-said'] },
      'basis-conversation': { type: 'string' },
    },
    positionals: { min: 0, max: 1 },
    async run(cmd) {
      cmd.requireHome();
      checkUsage(cmd);
      const people = await buildPeople(cmd);
      const userId = cmd.positionals[0] ?? null;
      const fill = { '利用者の ID': userId ?? '<利用者の ID>', 版: String(cmd.options.rev ?? '<版>'), 命令: 'people' };
      return withNext(cmd, fill, () => {
        switch (cmd.action) {
          case 'list':
            return listPeople(cmd, people);
          case 'show':
            return showPerson(cmd, people, userId);
          case 'set':
            return setPerson(cmd, people, userId);
          default:
            return forgetPerson(cmd, people, userId);
        }
      });
    },
  });
}
