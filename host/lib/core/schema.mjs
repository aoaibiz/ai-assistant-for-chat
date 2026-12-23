// 形の検査。spec/schemas/ の 12 本を読み、型・必須・列挙・範囲・配列・入れ子を判定する小さな検査。
// 使う語: type・required・properties・additionalProperties(形か false)・propertyNames・enum・const・
// minimum・maximum・minLength・maxLength・pattern・items・minItems・maxItems・anyOf・$ref(`#<名前>` の形で、$defs の中の `$anchor` を指す物だけ)。
// 知らない欄は読み飛ばす(additionalProperties が無い時)。誤りの一覧に値を入れない。
import { readFileSync } from 'node:fs';
import { ReasonError } from './reasons.mjs';

const DEFAULT_DIR = new URL('../../../spec/schemas/', import.meta.url);
export const SCHEMA_NAMES = Object.freeze([
  'config',
  'question',
  'task',
  'answer',
  'outbox-item',
  'person',
  'roster',
  'context-request',
  'context-response',
  'push-ledger',
  'bridge-message',
  'event-record',
]);
const MAX_ERRORS = 50;
const MAX_DEPTH = 64;

function kindOf(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function typeMatches(type, value) {
  switch (type) {
    case 'null':
      return value === null;
    case 'array':
      return Array.isArray(value);
    case 'object':
      return kindOf(value) === 'object';
    case 'string':
      return typeof value === 'string';
    case 'boolean':
      return typeof value === 'boolean';
    case 'integer':
      return Number.isInteger(value);
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    default:
      return false;
  }
}

function deepEqual(a, b) {
  if (a === b) return true;
  if (kindOf(a) !== kindOf(b)) return false;
  if (Array.isArray(a)) return a.length === b.length && a.every((x, i) => deepEqual(x, b[i]));
  if (kindOf(a) === 'object') {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    return ka.length === kb.length && ka.every((k) => Object.hasOwn(b, k) && deepEqual(a[k], b[k]));
  }
  return false;
}

function childPath(path, key) {
  return path === '' ? String(key) : `${path}.${key}`;
}

const patternCache = new Map();
function regex(pattern) {
  let re = patternCache.get(pattern);
  if (!re) {
    re = new RegExp(pattern, 'u');
    patternCache.set(pattern, re);
  }
  return re;
}

function resolveRef(root, ref) {
  // `#<名前>` は、$defs の中で `$anchor` が同じ名前の物を指す。
  const m = /^#([A-Za-z][A-Za-z0-9_-]*)$/.exec(ref);
  const defs = root.$defs && typeof root.$defs === 'object' ? Object.values(root.$defs) : [];
  const found = m ? defs.filter((d) => d && d.$anchor === m[1]) : [];
  if (found.length !== 1) throw new TypeError(`解けない $ref です: ${ref}`);
  return found[0];
}

function walk(root, schema, value, path, errors, depth) {
  if (errors.length >= MAX_ERRORS) return;
  if (depth > MAX_DEPTH) {
    errors.push({ path, rule: 'depth' });
    return;
  }
  if (schema === true || schema === undefined) return;
  if (schema === false) {
    errors.push({ path, rule: 'false' });
    return;
  }
  if (schema.$ref) {
    walk(root, resolveRef(root, schema.$ref), value, path, errors, depth + 1);
    return;
  }
  if (Array.isArray(schema.anyOf)) {
    const ok = schema.anyOf.some((branch) => {
      const sub = [];
      walk(root, branch, value, path, sub, depth + 1);
      return sub.length === 0;
    });
    if (!ok) {
      errors.push({ path, rule: 'anyOf' });
      return;
    }
  }
  if (Object.hasOwn(schema, 'const') && !deepEqual(schema.const, value)) {
    errors.push({ path, rule: 'const' });
    return;
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((option) => deepEqual(option, value))) {
    errors.push({ path, rule: 'enum' });
    return;
  }
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((t) => typeMatches(t, value))) {
      errors.push({ path, rule: 'type' });
      return;
    }
  }
  if (typeof value === 'string') {
    if (Number.isInteger(schema.minLength) && value.length < schema.minLength) errors.push({ path, rule: 'minLength' });
    if (Number.isInteger(schema.maxLength) && value.length > schema.maxLength) errors.push({ path, rule: 'maxLength' });
    if (typeof schema.pattern === 'string' && !regex(schema.pattern).test(value)) errors.push({ path, rule: 'pattern' });
  }
  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) errors.push({ path, rule: 'minimum' });
    if (typeof schema.maximum === 'number' && value > schema.maximum) errors.push({ path, rule: 'maximum' });
  }
  if (Array.isArray(value)) {
    if (Number.isInteger(schema.minItems) && value.length < schema.minItems) errors.push({ path, rule: 'minItems' });
    if (Number.isInteger(schema.maxItems) && value.length > schema.maxItems) errors.push({ path, rule: 'maxItems' });
    if (schema.items !== undefined) {
      value.forEach((item, i) => walk(root, schema.items, item, `${path}[${i}]`, errors, depth + 1));
    }
  }
  if (kindOf(value) === 'object') {
    const props = schema.properties ?? {};
    for (const key of schema.required ?? []) {
      if (!Object.hasOwn(value, key)) errors.push({ path: childPath(path, key), rule: 'required' });
    }
    for (const [key, sub] of Object.entries(props)) {
      if (Object.hasOwn(value, key)) walk(root, sub, value[key], childPath(path, key), errors, depth + 1);
    }
    for (const key of Object.keys(value)) {
      if (Object.hasOwn(props, key)) continue;
      if (schema.propertyNames !== undefined) {
        walk(root, schema.propertyNames, key, childPath(path, key), errors, depth + 1);
      }
      if (schema.additionalProperties !== undefined && schema.additionalProperties !== true) {
        walk(root, schema.additionalProperties, value[key], childPath(path, key), errors, depth + 1);
      }
    }
  }
}

// 形の物(JSON Schema の小さな部分)と値を照らす。返りは { ok, errors: [{ path, rule }] }。
export function validateWith(schema, value) {
  const errors = [];
  walk(schema, schema, value, '', errors, 0);
  return { ok: errors.length === 0, errors };
}

export function firstErrorText(result) {
  const e = result.errors[0];
  if (!e) return null;
  return `${e.path === '' ? '(根)' : e.path} ${e.rule}`;
}

export function createSchema({ dir = DEFAULT_DIR } = {}) {
  const cache = new Map();

  function load(name) {
    if (!SCHEMA_NAMES.includes(name)) throw new TypeError(`知らない形の名前です: ${String(name)}`);
    let schema = cache.get(name);
    if (!schema) {
      schema = JSON.parse(readFileSync(new URL(`${name}.schema.json`, dir), 'utf8'));
      cache.set(name, schema);
    }
    return schema;
  }

  function validate(name, value) {
    return validateWith(load(name), value);
  }

  // 落ちたら理由の語で断る。detail は最初の誤りの場所と規則だけ。
  function check(name, value, reason) {
    const result = validate(name, value);
    if (!result.ok) throw new ReasonError(reason, firstErrorText(result));
    return value;
  }

  return Object.freeze({ names: SCHEMA_NAMES, load, validate, check });
}
