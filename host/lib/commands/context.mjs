// 命令 context: 会話の文脈を見る(show)・取り直す(refresh)(spec/cli.md の context)。
import { createContextEngine } from '../parts/context.mjs';
import { loadCommandConfig } from '../parts/app.mjs';

const ID_PATTERN = /^[UCR][0-9a-f]{32}$/;
const TYPE_OF_HEAD = { U: 'user', C: 'group', R: 'room' };
const HOUR_MS = 3600000;

function countChars(text) {
  let n = 0;
  for (const _ of text) n += 1;
  return n;
}

// 会話の記録の名前は、LINE から取った控えの寿命の内だけ使う。過ぎていれば null。
function nameOf(record, lifetimeHours, nowMs) {
  const name = record?.name;
  if (!name || typeof name.value !== 'string' || typeof name.fetchedAt !== 'string') return null;
  const fetchedMs = Date.parse(name.fetchedAt);
  if (!Number.isFinite(fetchedMs) || nowMs - fetchedMs > lifetimeHours * HOUR_MS) return null;
  return name.value;
}

function view(record, withText) {
  const text = record.status === 'ok' ? record.text : '';
  const data = {
    conversationId: record.conversationId,
    status: record.status,
    matchedBy: record.matchedBy,
    source: record.source ?? null,
    fetchedAt: record.fetchedAt ?? null,
    savedAt: record.savedAt,
    textChars: countChars(text),
    reasonCode: record.reasonCode ?? null,
    outcome: record.outcome ?? null,
  };
  if (withText) data.text = text;
  const lines = [
    `状態: ${data.status}`,
    `対応: ${data.matchedBy}`,
    `取った時刻: ${data.fetchedAt ?? data.savedAt}`,
    `字数: ${data.textChars}`,
  ];
  if (withText && text !== '') lines.push('', text);
  return { data, lines };
}

function buildContext(cmd, store, config) {
  const clock = cmd.core.createClock({ home: cmd.home, env: cmd.env });
  const schema = cmd.core.createSchema();
  const log = cmd.core.createLog({ store, clock, schema, stderr: cmd.stdio.stderr, home: cmd.home });
  return {
    clock,
    ctx: {
      home: cmd.home,
      config,
      store,
      clock,
      log,
      reasons: cmd.core.reasons,
      schema,
      hmac: cmd.core.hmac,
      env: cmd.env,
    },
  };
}

// 断る時の次の命令は、会話の ID を値に置き換えて出す。
function refuse(cmd, reason, detail, id) {
  cmd.fail(reason, detail, { next: cmd.core.reasons.nextFor(reason, { '会話の ID': id }) });
}

async function run(cmd) {
  cmd.requireHome();
  const id = cmd.positionals[0];
  if (!ID_PATTERN.test(id)) cmd.fail('usage_invalid', 'conversation id form');
  const store = cmd.core.createStore(cmd.home);
  const conversation = await store.readJson(`state/conversations/${id}.json`);
  if (conversation === null || typeof conversation !== 'object' || Array.isArray(conversation)) {
    cmd.fail('conversation_unknown');
  }

  if (cmd.action === 'show') {
    const { ctx } = buildContext(cmd, store, {});
    const { state, record } = await createContextEngine(ctx).inspect(id);
    if (state === 'none') refuse(cmd, 'context_unavailable', 'no_saved_context', id);
    if (state === 'invalid') refuse(cmd, 'context_invalid', 'saved_record_invalid', id);
    return view(record, true);
  }

  const config = await loadCommandConfig(cmd);
  const { ctx, clock } = buildContext(cmd, store, config);
  const name = nameOf(conversation, config.retention.lineProfileHours, clock.nowMs());
  const result = await createContextEngine(ctx).fetchStrict({ type: TYPE_OF_HEAD[id[0]], id, name }, 'refresh');
  if (!result.called) refuse(cmd, 'context_unavailable', result.detail, id);
  if (result.outcome !== null) refuse(cmd, result.outcome, result.detail, id);
  return view(result.record, false);
}

export function register(program) {
  program.command({
    name: 'context',
    summary: '会話の文脈を見る・取り直す',
    usage: 'context show|refresh <会話の ID> [--json]',
    actions: ['show', 'refresh'],
    options: {},
    positionals: { min: 1, max: 1 },
    run,
  });
}
