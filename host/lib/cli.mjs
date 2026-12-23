// 道具 aafc の芯: main(argv, io) -> 終了コード。引数の読み・命令の登録・共通の出口(spec/cli.md)。
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as reasons from './core/reasons.mjs';
import * as hmac from './core/hmac.mjs';
import { createStore } from './core/store.mjs';
import { defaultConfig, loadConfig, resolveHome } from './core/config.mjs';
import { createSchema } from './core/schema.mjs';
import { createLog, redactText } from './core/log.mjs';
import { createClock } from './core/clock.mjs';

export const COMMAND_NAMES = Object.freeze([
  'init',
  'run',
  'doctor',
  'status',
  'pair',
  'allow',
  'webhook',
  'wait',
  'show',
  'answer',
  'task',
  'people',
  'context',
  'send',
  'quota',
  'purge',
]);
export const ENTRY = 'node host/bin/aafc.mjs';
const DEFAULT_COMMANDS_DIR = new URL('./commands/', import.meta.url);
const HEADS = Object.freeze({
  2: '使い方の誤り:',
  3: '届きません:',
  4: '断りました:',
  5: '版が違います:',
  6: '時間内に 1 件もありません:',
  10: '診断に赤が在ります:',
});
const OPTION_NAME = /^[a-z][a-z0-9-]{0,40}$/;
const OPTION_TYPES = new Set(['string', 'boolean', 'integer']);
const GLOBAL_OPTIONS = new Set(['json', 'help']);
const RESULT_EXITS = new Set([0, 10]);

export const core = Object.freeze({
  createStore,
  loadConfig,
  defaultConfig,
  resolveHome,
  reasons,
  createSchema,
  hmac,
  createLog,
  createClock,
});

function usageError(detail, name) {
  return new reasons.ReasonError('usage_invalid', detail, {
    next: name ? `${ENTRY} ${name} --help` : `${ENTRY} --help`,
  });
}

function checkDef(def, expectedName) {
  if (!def || typeof def !== 'object') throw new TypeError('命令の定義が物でない');
  if (def.name !== expectedName) throw new TypeError('命令の名前がファイルの名前と違う');
  if (typeof def.run !== 'function') throw new TypeError('run が無い');
  if (def.actions !== undefined && (!Array.isArray(def.actions) || def.actions.length === 0)) {
    throw new TypeError('actions の形が違う');
  }
  const options = def.options ?? {};
  for (const [optName, spec] of Object.entries(options)) {
    if (!OPTION_NAME.test(optName) || GLOBAL_OPTIONS.has(optName)) throw new TypeError('選択肢の名前が違う');
    if (!spec || !OPTION_TYPES.has(spec.type)) throw new TypeError('選択肢の型が違う');
    if (spec.type === 'boolean' && spec.repeat) throw new TypeError('真偽の選択肢は繰り返せない');
  }
  const pos = def.positionals ?? { min: 0, max: 0 };
  if (!Number.isInteger(pos.min) || !Number.isInteger(pos.max) || pos.min < 0 || pos.max < pos.min) {
    throw new TypeError('positionals の形が違う');
  }
  return Object.freeze({ ...def, options, positionals: pos });
}

const programCache = new Map();

export async function loadProgram(commandsDir = DEFAULT_COMMANDS_DIR) {
  const key = String(commandsDir);
  if (programCache.has(key)) return programCache.get(key);
  const registry = new Map();
  const broken = new Set();
  for (const name of COMMAND_NAMES) {
    const fileUrl = new URL(`${name}.mjs`, commandsDir);
    if (!existsSync(fileURLToPath(fileUrl))) continue;
    try {
      const mod = await import(fileUrl.href);
      if (typeof mod.register !== 'function') throw new TypeError('register が無い');
      let registered = null;
      mod.register({
        command(def) {
          if (registered) throw new TypeError('1 つのファイルに命令は 1 つ');
          registered = checkDef(def, name);
        },
      });
      if (!registered) throw new TypeError('命令が登録されない');
      registry.set(name, registered);
    } catch {
      broken.add(name);
    }
  }
  const program = Object.freeze({ registry, broken });
  programCache.set(key, program);
  return program;
}

// 引数を読む。返りは { positionals, options, json, help }。形の違いは usage_invalid。
export function parseArgs(tokens, def) {
  const options = {};
  const positionals = [];
  let json = false;
  let help = false;
  let rest = false;
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (rest) {
      positionals.push(tok);
      continue;
    }
    if (tok === '--') {
      rest = true;
      continue;
    }
    if (tok === '-h') {
      help = true;
      continue;
    }
    if (tok.startsWith('--') && tok.length > 2) {
      const eq = tok.indexOf('=');
      const name = eq === -1 ? tok.slice(2) : tok.slice(2, eq);
      const inline = eq === -1 ? undefined : tok.slice(eq + 1);
      if (name === 'json' || name === 'help') {
        if (inline !== undefined) throw usageError(`--${name} takes no value`, def?.name);
        if (name === 'json') json = true;
        else help = true;
        continue;
      }
      const spec = def?.options?.[name];
      if (!spec) throw usageError(`unknown option --${name.slice(0, 40)}`, def?.name);
      let value;
      if (spec.type === 'boolean') {
        if (inline !== undefined) throw usageError(`--${name} takes no value`, def.name);
        value = true;
      } else {
        if (inline !== undefined) value = inline;
        else {
          if (i + 1 >= tokens.length) throw usageError(`--${name} needs a value`, def.name);
          i += 1;
          value = tokens[i];
        }
        if (spec.type === 'integer') {
          if (!/^-?[0-9]{1,15}$/.test(value)) throw usageError(`--${name} needs an integer`, def.name);
          value = Number(value);
        }
        if (Array.isArray(spec.enum) && !spec.enum.includes(value)) throw usageError(`--${name} value not in list`, def.name);
      }
      if (spec.repeat) {
        options[name] = [...(options[name] ?? []), value];
      } else {
        if (Object.hasOwn(options, name)) throw usageError(`--${name} given twice`, def.name);
        options[name] = value;
      }
      continue;
    }
    if (tok.startsWith('-') && tok !== '-') throw usageError(`unknown option ${tok.slice(0, 40)}`, def?.name);
    positionals.push(tok);
  }
  return { positionals, options, json, help };
}

function makeWriter(stream, home, secrets) {
  return (text) => {
    stream.write(redactText(text, { home, secrets }));
  };
}

function overview(program) {
  const lines = [`使い方: ${ENTRY} <命令> [引数] [--json]`, `命令ごとの使い方: ${ENTRY} <命令> --help`, '命令:'];
  for (const name of COMMAND_NAMES) {
    const def = program.registry.get(name);
    if (def) lines.push(`  ${name.padEnd(8)} ${def.summary ?? ''}`.trimEnd());
  }
  return `${lines.join('\n')}\n`;
}

function commandHelp(def) {
  const lines = [`使い方: ${ENTRY} ${def.usage ?? def.name}`];
  if (def.summary) lines.push(def.summary);
  return `${lines.join('\n')}\n`;
}

function failurePayload(name, err) {
  const known = reasons.isReasonError(err);
  const reason = known ? err.reason : 'internal_error';
  const exit = known ? err.exitCode : reasons.exitFor('internal_error');
  const detail = known ? err.detail : (err && typeof err === 'object' && typeof err.name === 'string' ? err.name : null);
  const next = known ? err.next ?? null : reasons.describe('internal_error').next;
  return { reason, exit, detail, next, command: name };
}

export async function main(argv = process.argv.slice(2), io = {}) {
  const env = io.env ?? process.env;
  const home = resolveHome(env);
  const secrets = io.secrets ?? [];
  const stdoutStream = io.stdout ?? process.stdout;
  const stderrStream = io.stderr ?? process.stderr;
  const out = makeWriter(stdoutStream, home, secrets);
  const err = makeWriter(stderrStream, home, secrets);
  const signal = io.signal ?? new AbortController().signal;
  const tokens = Array.isArray(argv) ? argv.map(String) : [];

  let json = tokens.includes('--json');
  let name = null;
  try {
    const program = await loadProgram(io.commandsDir ?? DEFAULT_COMMANDS_DIR);
    const firstIndex = tokens.findIndex((t) => !t.startsWith('-'));
    const head = firstIndex === -1 ? tokens : tokens.slice(0, firstIndex);
    for (const t of head) {
      if (t !== '--json' && t !== '--help' && t !== '-h') throw usageError(`unknown option ${t.slice(0, 40)}`);
    }
    if (firstIndex === -1) {
      if (head.includes('--help') || head.includes('-h')) {
        if (json) out(`${JSON.stringify({ ok: true, command: null, commands: COMMAND_NAMES.filter((n) => program.registry.has(n)) })}\n`);
        else out(overview(program));
        return 0;
      }
      throw usageError('command missing');
    }
    name = tokens[firstIndex];
    if (!COMMAND_NAMES.includes(name)) {
      const unknown = name;
      name = null;
      throw new reasons.ReasonError('command_unknown', `unknown ${unknown.slice(0, 40)}`);
    }
    if (program.broken.has(name)) throw new reasons.ReasonError('internal_error', 'module_load_failed');
    const def = program.registry.get(name);
    if (!def) throw new reasons.ReasonError('command_unknown', 'module_missing');

    const rest = [...head.filter((t) => t !== '--help' && t !== '-h' && t !== '--json'), ...tokens.slice(firstIndex + 1)];
    const parsed = parseArgs(rest, def);
    json = json || parsed.json;
    if (parsed.help || head.includes('--help') || head.includes('-h')) {
      if (json) out(`${JSON.stringify({ ok: true, command: name, usage: `${ENTRY} ${def.usage ?? name}` })}\n`);
      else out(commandHelp(def));
      return 0;
    }
    let action = null;
    let positionals = parsed.positionals;
    if (def.actions) {
      action = positionals[0];
      if (!def.actions.includes(action)) throw usageError('action missing or unknown', name);
      positionals = positionals.slice(1);
    }
    if (positionals.length < def.positionals.min || positionals.length > def.positionals.max) {
      throw usageError('positional count', name);
    }

    const cmd = Object.freeze({
      name,
      action,
      positionals: Object.freeze([...positionals]),
      options: Object.freeze({ ...parsed.options }),
      json,
      home,
      env,
      stdio: Object.freeze({ stdout: stdoutStream, stderr: stderrStream, stdin: io.stdin ?? process.stdin, signal }),
      core,
      fail(reason, detail = null, opts = {}) {
        throw new reasons.ReasonError(reason, detail, opts);
      },
      requireHome() {
        if (!existsSync(home)) throw new reasons.ReasonError('home_missing');
      },
      emit(data = {}, line = null) {
        if (json) out(`${JSON.stringify({ ok: true, command: name, ...data })}\n`);
        else if (line !== null) out(`${line}\n`);
      },
    });

    const result = await def.run(cmd);
    if (result === null || result === undefined) return 0;
    const exitCode = result.exitCode ?? 0;
    if (!RESULT_EXITS.has(exitCode)) throw new TypeError('run の終了コードは 0 か 10');
    const data = result.data ?? {};
    const lines = result.lines ?? [];
    if (exitCode === 0) {
      if (json) out(`${JSON.stringify({ ok: true, command: name, ...data })}\n`);
      else if (lines.length > 0) out(`${lines.join('\n')}\n`);
      return 0;
    }
    if (json) {
      out(`${JSON.stringify({ ok: false, command: name, reason: null, exit: exitCode, next: result.next ?? null, detail: null, ...data })}\n`);
    } else {
      if (lines.length > 0) out(`${lines.join('\n')}\n`);
      err(`${HEADS[exitCode]}\n`);
    }
    return exitCode;
  } catch (caught) {
    const p = failurePayload(name, caught);
    if (json) {
      out(`${JSON.stringify({ ok: false, command: p.command, reason: p.reason, exit: p.exit, next: p.next, detail: p.detail })}\n`);
    } else {
      const lines = [`${HEADS[p.exit] ?? HEADS[4]} ${p.reason}`, `意味: ${reasons.describe(p.reason).meaning}`];
      if (p.detail) lines.push(`詳しく: ${p.detail}`);
      if (p.next) lines.push(`次: ${p.next}`);
      err(`${lines.join('\n')}\n`);
    }
    return p.exit;
  }
}
