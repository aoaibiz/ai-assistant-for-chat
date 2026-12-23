// 理由の語(spec/reasons.json が正本)。語の一覧・意味・終了コード・次に流す命令と、断る時に投げる ReasonError。
import { readFileSync } from 'node:fs';

const REASONS_URL = new URL('../../../spec/reasons.json', import.meta.url);
const WORD_PATTERN = /^[a-z][a-z_]{1,40}$/;
const DETAIL_MAX = 200;
export const DEFAULT_REFUSE_EXIT = 4;

let table = null;

function load() {
  if (table) return table;
  const raw = JSON.parse(readFileSync(REASONS_URL, 'utf8'));
  if (raw.schema !== 'aafc-reasons/1' || !Array.isArray(raw.reasons)) {
    throw new TypeError('reasons.json の形が違います');
  }
  const map = new Map();
  for (const entry of raw.reasons) {
    if (!entry || typeof entry.word !== 'string' || !WORD_PATTERN.test(entry.word)) {
      throw new TypeError('reasons.json に形の違う語が在ります');
    }
    if (map.has(entry.word)) throw new TypeError(`reasons.json に同じ語が 2 回 在ります: ${entry.word}`);
    map.set(entry.word, Object.freeze({
      word: entry.word,
      where: Object.freeze([...(entry.where ?? [])]),
      meaning: String(entry.meaning ?? ''),
      exit: entry.exit ?? null,
      next: entry.next ?? null,
    }));
  }
  table = map;
  return table;
}

export function words() {
  return [...load().keys()];
}

export function isReason(word) {
  return typeof word === 'string' && load().has(word);
}

export function describe(word) {
  const entry = load().get(word);
  if (!entry) throw new TypeError(`知らない理由の語です: ${String(word)}`);
  return entry;
}

export function exitFor(word) {
  const entry = describe(word);
  return entry.exit ?? DEFAULT_REFUSE_EXIT;
}

// next の文の <番号> などの印を、分かる値で置き換える。分からない印はそのまま残す。
export function nextFor(word, fill = {}) {
  const base = describe(word).next;
  return fillNext(base, fill);
}

export function fillNext(text, fill = {}) {
  if (typeof text !== 'string') return null;
  return text.replace(/<([^<>]{1,20})>/g, (whole, key) => {
    const value = fill[key];
    return typeof value === 'string' && value.length > 0 ? value : whole;
  });
}

export function shortDetail(detail) {
  if (detail === null || detail === undefined) return null;
  const text = String(detail).replace(/[\r\n\t]+/g, ' ');
  return text.length > DETAIL_MAX ? `${text.slice(0, DETAIL_MAX - 1)}…` : text;
}

export class ReasonError extends Error {
  constructor(reason, detail = null, options = {}) {
    if (!isReason(reason)) throw new TypeError(`知らない理由の語です: ${String(reason)}`);
    super(reason);
    this.name = 'ReasonError';
    this.reason = reason;
    this.detail = shortDetail(detail);
    this.exitCode = Number.isInteger(options.exit) ? options.exit : exitFor(reason);
    this.next = options.next === undefined ? describe(reason).next : options.next;
  }
}

export function fail(reason, detail = null, options = {}) {
  throw new ReasonError(reason, detail, options);
}

export function isReasonError(err) {
  return Boolean(err) && typeof err === 'object' && typeof err.reason === 'string' && isReason(err.reason);
}
