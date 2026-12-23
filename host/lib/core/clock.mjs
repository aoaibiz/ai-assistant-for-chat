// 時刻。AAFC_NOW は、置き場に .test-home の印が在り AAFC_TEST_MODE=1 の時だけ効く。
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { randomHex } from './hmac.mjs';
import { ReasonError } from './reasons.mjs';

export const TEST_HOME_MARK = '.test-home';
const ID_PREFIXES = new Set(['q', 't', 'o']);

function two(n) {
  return String(n).padStart(2, '0');
}

export function parseNow(value) {
  const text = String(value).trim();
  if (/^[0-9]{1,16}$/.test(text)) return Number(text);
  if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}(:[0-9]{2}(\.[0-9]{1,3})?)?(Z|[+-][0-9]{2}:[0-9]{2})$/.test(text)) {
    return Number.NaN;
  }
  return Date.parse(text);
}

export function isTestHome(home, env = process.env) {
  return env.AAFC_TEST_MODE === '1' && typeof home === 'string' && home.length > 0 && existsSync(join(home, TEST_HOME_MARK));
}

export function utcDay(date) {
  return `${date.getUTCFullYear()}-${two(date.getUTCMonth() + 1)}-${two(date.getUTCDate())}`;
}

export function utcMonth(date) {
  return `${date.getUTCFullYear()}-${two(date.getUTCMonth() + 1)}`;
}

export function monthWithOffset(date, offsetMinutes = 0) {
  return utcMonth(new Date(date.getTime() + offsetMinutes * 60000));
}

export function createClock({ home = null, env = process.env } = {}) {
  const testMode = isTestHome(home, env);

  function nowMs() {
    if (testMode && typeof env.AAFC_NOW === 'string' && env.AAFC_NOW.length > 0) {
      const ms = parseNow(env.AAFC_NOW);
      if (!Number.isFinite(ms)) throw new ReasonError('usage_invalid', 'AAFC_NOW の形');
      return ms;
    }
    return Date.now();
  }

  function now() {
    return new Date(nowMs());
  }

  function iso() {
    return now().toISOString();
  }

  function newId(prefix) {
    if (!ID_PREFIXES.has(prefix)) throw new TypeError('番号の頭は q・t・o のどれかです');
    const d = now();
    const day = `${d.getUTCFullYear()}${two(d.getUTCMonth() + 1)}${two(d.getUTCDate())}`;
    const time = `${two(d.getUTCHours())}${two(d.getUTCMinutes())}${two(d.getUTCSeconds())}`;
    return `${prefix}-${day}-${time}-${randomHex(3)}`;
  }

  return Object.freeze({
    testMode,
    nowMs,
    now,
    iso,
    newId,
    day: () => utcDay(now()),
    month: (offsetMinutes = 0) => monthWithOffset(now(), offsetMinutes),
    sleep: (ms, options) => delay(ms, undefined, options),
  });
}
