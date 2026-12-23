// 設定 config.json(aafc-config/1)の既定・読み・検査。秘密を入れない。
import { homedir } from 'node:os';
import { isAbsolute, join, resolve as resolvePath } from 'node:path';
import { existsSync, statSync } from 'node:fs';
import { ReasonError } from './reasons.mjs';
import { createSchema, firstErrorText } from './schema.mjs';

export const OFFICIAL_API_BASE = 'https://api.line.me';
export const HOME_DIR_NAME = '.ai-assistant-for-chat';
export const CONFIG_FILE = 'config.json';
export const LINE_REQUIRED = Object.freeze(['bridge.url', 'line.channelId', 'line.assertionKid']);

const DEFAULTS = {
  schema: 'aafc-config/1',
  bridge: { url: null },
  line: { channelId: null, assertionKid: null, apiBase: OFFICIAL_API_BASE },
  access: { groupReplyMode: 'mention-only', autoRegisterOnJoin: 'owner-present', callNames: [] },
  handoff: { waitLimitMs: 1800000, pollMs: 500, historyExchanges: 10, historyTextCap: 2000 },
  answerer: { onItem: null },
  delivery: { replyWindowMs: 55000 },
  push: { selfCap: null, capRatio: 0.9, promoteAfterHours: 24, monthUtcOffsetMinutes: 540, reconcileMinutes: 60 },
  proactive: { scope: 'none', conversations: [], mentions: 'none' },
  mentions: { inReplies: 'roster', allowAll: false },
  context: { command: null, timeoutMs: 20000, maxAgeHours: 24, excerptChars: 4000, maxBytes: 1048576 },
  people: { rosterCap: 20, notesCap: 20 },
  style: { direct: 'casual', group: 'formal' },
  retention: { lineProfileHours: 24, messageTextDays: null },
  messages: { paired: '登録しました。', onJoin: '' },
};

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

export function defaultConfig() {
  return clone(DEFAULTS);
}

// 物どうしは鍵ごとに重ね、配列と値は置き換える。知らない鍵は残す(読み飛ばす)。
export function mergeConfig(raw) {
  const out = defaultConfig();
  const merge = (target, source) => {
    for (const [key, value] of Object.entries(source)) {
      if (isPlainObject(value) && isPlainObject(target[key])) merge(target[key], value);
      else target[key] = clone(value);
    }
  };
  if (isPlainObject(raw)) merge(out, raw);
  return out;
}

export function getPath(obj, dotted) {
  let cur = obj;
  for (const key of dotted.split('.')) {
    if (!isPlainObject(cur) || !Object.hasOwn(cur, key)) return undefined;
    cur = cur[key];
  }
  return cur;
}

export function requireConfig(config, keys = LINE_REQUIRED) {
  for (const key of keys) {
    const value = getPath(config, key);
    if (value === undefined || value === null || value === '') {
      throw new ReasonError('config_invalid', `${key} required`);
    }
  }
  return config;
}

export function isOfficialApiBase(config) {
  return getPath(config, 'line.apiBase') === OFFICIAL_API_BASE;
}

export function resolveHome(env = process.env, homedirImpl = homedir) {
  const fromEnv = typeof env.AAFC_HOME === 'string' ? env.AAFC_HOME.trim() : '';
  if (fromEnv) return isAbsolute(fromEnv) ? fromEnv : resolvePath(fromEnv);
  return join(homedirImpl(), HOME_DIR_NAME);
}

export function validateConfig(raw, schema = createSchema()) {
  return schema.validate('config', raw);
}

// 置き場の config.json を読み、検査し、既定と重ねて凍結して返す。require は要る鍵の一覧。
export async function loadConfig(home, { store = null, schema = createSchema(), require = [] } = {}) {
  let isDir = false;
  try {
    isDir = statSync(home).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) throw new ReasonError('home_missing');
  let raw;
  if (store) {
    raw = await store.readJson(CONFIG_FILE);
  } else {
    const { readFile } = await import('node:fs/promises');
    const path = join(home, CONFIG_FILE);
    if (!existsSync(path)) raw = null;
    else {
      try {
        raw = JSON.parse(await readFile(path, 'utf8'));
      } catch {
        throw new ReasonError('config_invalid', `${CONFIG_FILE} json_invalid`);
      }
    }
  }
  if (raw === null) throw new ReasonError('config_invalid', `${CONFIG_FILE} missing`);
  const result = validateConfig(raw, schema);
  if (!result.ok) throw new ReasonError('config_invalid', firstErrorText(result));
  const merged = mergeConfig(raw);
  requireConfig(merged, require);
  return deepFreeze(merged);
}
