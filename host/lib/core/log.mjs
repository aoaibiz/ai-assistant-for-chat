// 記録。出来事の記録(state/log/events-<月>.jsonl)は決まった欄だけを書き、本文を入れない。
// 標準エラーへの診断と全部の出力は、伏せる値・token の形・秘密鍵の形・置き場の絶対 path を伏せる。
import { realpathSync } from 'node:fs';
import { resolve as resolvePath } from 'node:path';
import { ReasonError } from './reasons.mjs';
import { utcMonth } from './clock.mjs';

export const EVENT_FIELDS = Object.freeze([
  'at',
  'type',
  'sourceType',
  'conversationId',
  'userId',
  'webhookEventId',
  'isRedelivery',
  'outcome',
  'error',
  'detail',
]);
const REQUIRED_EVENT_FIELDS = EVENT_FIELDS.slice(0, 8);
export const MASK = '[伏せた値]';
const DETAIL_MAX = 200;

const PATTERNS = [
  /-----BEGIN [A-Z0-9 ]+-----[\s\S]*?-----END [A-Z0-9 ]+-----/g,
  /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}/g,
  /\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
];

// 置き場の path の区切り: `/`・`\`・JSON の中の `\\`。続けて並んでも 1 つの区切りと見る。
const SEPARATOR = String.raw`(?:\\\\|\\|/)+`;
const homePatternCache = new Map();

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// 置き場の path の形(渡された形・正規化した形・実の path)ごとの式。区切りの違いと大文字小文字の違い
// (Windows と macOS は区別しない・ドライブの字を含む)は式の側で吸う。長い形から先に当てる。
function homePatterns(home) {
  const cached = homePatternCache.get(home);
  if (cached) return cached;
  const forms = new Set([home]);
  try {
    forms.add(resolvePath(home));
  } catch {
    // 正規化できない形は、渡された形だけで伏せる。
  }
  try {
    forms.add(realpathSync.native(home));
  } catch {
    // 置き場がまだ無い時は、実の path を引かない。
  }
  const patterns = [];
  for (const form of [...forms].sort((a, b) => b.length - a.length)) {
    const segments = form.split(/[\\/]+/);
    while (segments.length > 1 && segments.at(-1) === '') segments.pop();
    if (!segments.some((s) => s !== '')) continue;
    patterns.push(new RegExp(segments.map(escapeRegExp).join(SEPARATOR), 'giu'));
  }
  homePatternCache.set(home, patterns);
  return patterns;
}

// 伏せる。secrets は伏せる値の集まり、home は置き場の絶対 path。
export function redactText(text, { secrets = [], home = null } = {}) {
  let out = String(text);
  const values = [...secrets].filter((v) => typeof v === 'string' && v.length >= 6).sort((a, b) => b.length - a.length);
  for (const value of values) out = out.split(value).join(MASK);
  for (const pattern of PATTERNS) {
    out = out.replace(pattern, (match, head) => (head && /^bearer$/i.test(head) ? `${head} ${MASK}` : MASK));
  }
  if (typeof home === 'string' && home.length > 1) {
    for (const pattern of homePatterns(home)) out = out.replace(pattern, () => '$AAFC_HOME');
  }
  return out;
}

export function createLog({ store = null, clock = null, schema = null, stderr = process.stderr, home = null } = {}) {
  const secrets = new Set();

  function addSecret(value) {
    if (typeof value !== 'string') return;
    const trimmed = value.trim();
    if (trimmed.length >= 6) secrets.add(trimmed);
    if (value.length >= 6) secrets.add(value);
  }

  function redact(text) {
    return redactText(text, { secrets, home: home ?? store?.home ?? null });
  }

  function nowIso() {
    return clock ? clock.iso() : new Date().toISOString();
  }

  // 決まった欄だけを残し、本文などほかの欄は捨てる。detail は伏せて短くする。
  function shapeEvent(record) {
    const row = {};
    for (const key of EVENT_FIELDS) {
      if (record && Object.hasOwn(record, key) && record[key] !== undefined) row[key] = record[key];
    }
    for (const key of REQUIRED_EVENT_FIELDS) {
      if (!Object.hasOwn(row, key)) row[key] = key === 'at' ? nowIso() : null;
    }
    if (typeof row.detail === 'string') {
      const d = redact(row.detail).replace(/[\r\n\t]+/g, ' ');
      row.detail = d.length > DETAIL_MAX ? d.slice(0, DETAIL_MAX) : d;
    }
    return row;
  }

  async function event(record) {
    if (!store) throw new TypeError('出来事の記録には store が要ります');
    const row = shapeEvent(record);
    if (schema) {
      const result = schema.validate('event-record', row);
      if (!result.ok) throw new ReasonError('internal_error', 'event_record_shape');
    }
    const month = utcMonth(new Date(Date.parse(row.at)));
    await store.appendJsonl(`state/log/events-${month}.jsonl`, row);
    return row;
  }

  function diag(level, message, fields = {}) {
    const parts = [`[${level}]`, String(message)];
    for (const [key, value] of Object.entries(fields)) parts.push(`${key}=${typeof value === 'string' ? value : JSON.stringify(value)}`);
    stderr.write(`${redact(parts.join(' ')).replace(/[\r\n]+/g, ' ')}\n`);
  }

  return Object.freeze({
    addSecret,
    redact,
    shapeEvent,
    event,
    diag,
    secretCount: () => secrets.size,
  });
}
