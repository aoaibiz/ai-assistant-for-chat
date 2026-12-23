// aafc answer: 答えを検査して書く(spec/cli.md の answer)。検査は常駐と同じ関数(handoff の writeAnswer)を通る。
import { readFile } from 'node:fs/promises';
import { ANSWER_REFUSALS, QUESTION_ID } from '../parts/handoff.mjs';

const TEXT_BYTES_MAX = 400000;
const SLOT = /^[A-Za-z0-9_]{1,20}$/;
const USER_ID = /^U[0-9a-f]{32}$/;
const ALLOWED = new Set([...ANSWER_REFUSALS, 'home_missing', 'usage_invalid', 'internal_error', 'store_busy', 'store_error']);
// 直して書き直す断り: 次は同じ命令(spec/cli.md の answer の「次」)。
const REWRITE = new Set(ANSWER_REFUSALS.filter((w) => w === 'answer_invalid' || w === 'answer_too_long' || w.startsWith('mention_')));

// 先頭の印(UTF-8 の BOM・UTF-16 の BOM)を見て読み、改行を \n にそろえ、末尾の改行を落とす。
export function decodeText(buffer) {
  let text;
  if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
    text = buffer.subarray(3).toString('utf8');
  } else if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
    text = buffer.subarray(2).toString('utf16le');
  } else if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) {
    const swapped = Buffer.from(buffer.subarray(2));
    swapped.swap16();
    text = swapped.toString('utf16le');
  } else {
    text = buffer.toString('utf8');
  }
  return text.replace(/\r\n?/g, '\n').replace(/\n+$/, '');
}

async function readStream(stream) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    const piece = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += piece.length;
    chunks.push(piece);
    if (size > TEXT_BYTES_MAX) break;
  }
  return Buffer.concat(chunks);
}

function usage(cmd, detail) {
  cmd.fail('usage_invalid', detail, { next: cmd.core.reasons.nextFor('usage_invalid', { 命令: 'answer' }) });
}

function parseMentions(cmd, list) {
  const mentions = {};
  for (const item of list ?? []) {
    const eq = item.indexOf('=');
    if (eq <= 0) usage(cmd, 'mention_form');
    const slot = item.slice(0, eq);
    const target = item.slice(eq + 1);
    if (!SLOT.test(slot)) usage(cmd, 'mention_slot_form');
    if (Object.hasOwn(mentions, slot)) usage(cmd, 'mention_slot_twice');
    if (target === 'all') mentions[slot] = { all: true };
    else if (USER_ID.test(target)) mentions[slot] = { userId: target };
    else usage(cmd, 'mention_target_form');
  }
  return mentions;
}

function parseUsed(cmd, list) {
  const used = [];
  for (const id of list ?? []) {
    if (!USER_ID.test(id)) usage(cmd, 'used_form');
    if (!used.includes(id)) used.push(id);
  }
  return used;
}

async function readText(cmd, source) {
  let buffer;
  if (source === '-') {
    buffer = await readStream(cmd.stdio.stdin);
  } else {
    try {
      buffer = await readFile(source);
    } catch (err) {
      usage(cmd, `text_file_unreadable ${err?.code ?? 'ERR'}`);
    }
  }
  if (buffer.length > TEXT_BYTES_MAX) {
    cmd.fail('answer_too_long', 'file_size', {
      next: cmd.core.reasons.nextFor('answer_too_long', { 番号: cmd.positionals[0] }),
    });
  }
  return decodeText(buffer);
}

// 命令がほかの部品(people・delivery)を得る口。既定は、組み立て役が作る部品の入れ物。
async function defaultBuildParts(cmd) {
  let mod;
  try {
    mod = await import('../parts/app.mjs');
  } catch {
    cmd.fail('internal_error', 'app_module_unavailable');
  }
  await mod.loadCommandConfig(cmd);
  return (await mod.openCommandParts(cmd)).parts;
}

export function register(program, { buildParts = defaultBuildParts } = {}) {
  program.command({
    name: 'answer',
    summary: '答えを検査して書く',
    usage: 'answer <番号> --text-file <ファイル|-> [--mention <置き場>=<利用者の ID>]… [--mention <置き場>=all]… [--used <利用者の ID>]…',
    options: {
      'text-file': { type: 'string' },
      mention: { type: 'string', repeat: true },
      used: { type: 'string', repeat: true },
    },
    positionals: { min: 1, max: 1 },
    async run(cmd) {
      cmd.requireHome();
      const id = cmd.positionals[0];
      if (!QUESTION_ID.test(id)) usage(cmd, 'id_form');
      const source = cmd.options['text-file'];
      if (typeof source !== 'string' || source.length === 0) usage(cmd, 'text_file_required');
      const mentions = parseMentions(cmd, cmd.options.mention);
      const usedPeople = parseUsed(cmd, cmd.options.used);
      const text = await readText(cmd, source);
      try {
        const parts = await buildParts(cmd);
        const result = await parts.handoff.writeAnswer(id, { text, mentions, usedPeople });
        return {
          data: { id, file: result.file, messages: result.messages, mentionCount: result.mentionCount },
          lines: [`書きました: ${result.file}`, `通数: ${result.messages}`, `メンション: ${result.mentionCount}`],
        };
      } catch (err) {
        const reason = typeof err?.reason === 'string' ? err.reason : null;
        if (reason === null) throw err;
        if (!ALLOWED.has(reason)) cmd.fail('internal_error', `reason:${reason}`);
        const base = REWRITE.has(reason) ? cmd.core.reasons.describe('answer_invalid').next : err.next;
        const next = typeof base === 'string' ? cmd.core.reasons.fillNext(base, { 番号: id }) : null;
        cmd.fail(reason, err.detail ?? null, { next });
      }
    },
  });
}
