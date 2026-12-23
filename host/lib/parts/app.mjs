// 部品の組み立てと常駐(spec/cli.md 付録 A.2 の app)。
// 部品の工場の関数を決まった順に呼んで 1 つの常駐にする。組み立てはこのファイルだけが持つ。
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { join, resolve as resolvePath } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import * as reasons from '../core/reasons.mjs';
import * as hmac from '../core/hmac.mjs';
import { createStore, latestById } from '../core/store.mjs';
import { LINE_REQUIRED, defaultConfig, loadConfig, requireConfig } from '../core/config.mjs';
import { createSchema } from '../core/schema.mjs';
import { createLog } from '../core/log.mjs';
import { createClock } from '../core/clock.mjs';

export const RUN_LOCK = 'run';
export const SWEEP_EVERY_MS = 60000;
export const STATUS_EVERY_MS = 30000;
export const TICK_MS = 1000;
const STOP_WAIT_MS = 15000;
const BRIDGE_SECRET_FILE = 'secrets/bridge-shared-secret';
const PRIVATE_KEY_FILE = 'secrets/assertion-private-key.pem';
const TOKEN_CACHE_FILE = 'secrets/channel-access-token.json';
const STATUS_FILE = 'state/status.json';
const PARTS_DIR = fileURLToPath(new URL('./', import.meta.url));

// 工場の関数を呼ぶ順(葉の部品が先)。name は ctx.parts の名前、file は parts/ の中のファイル。
export const PART_DEFS = Object.freeze([
  { name: 'mention', file: 'mention.mjs', factory: 'createMention' },
  { name: 'piggyback', file: 'piggyback.mjs', factory: 'createPiggyback' },
  { name: 'lineClient', file: 'line-client.mjs', factory: 'createLineClient' },
  { name: 'token', file: 'token.mjs', factory: 'createToken' },
  { name: 'ledger', file: 'ledger.mjs', factory: 'createLedger' },
  { name: 'context', file: 'context.mjs', factory: 'createContext' },
  { name: 'access', file: 'access.mjs', factory: 'createAccess' },
  { name: 'people', file: 'people.mjs', factory: 'createPeople' },
  { name: 'handoff', file: 'handoff.mjs', factory: 'createHandoff' },
  { name: 'delivery', file: 'delivery.mjs', factory: 'createDelivery' },
  { name: 'intake', file: 'intake.mjs', factory: 'createIntake' },
  { name: 'bridgeClient', file: 'bridge-client.mjs', factory: 'createBridgeClient' },
].map((def) => Object.freeze(def)));

const NEEDS_BRIDGE_SECRET = new Set(['intake', 'bridgeClient']);

// 命令の側から createApp を呼ぶ時の既定の差し替え。本番は空のまま(試験が使う)。
let defaultOverrides = null;

export function useDefaultOverrides(overrides) {
  const previous = defaultOverrides;
  defaultOverrides = overrides ?? null;
  return () => {
    defaultOverrides = previous;
  };
}

// 命令が設定を読む口(設定を読む命令は全部これを通す)。
// config.json が無い時は home_missing。形が違う時は、命令の理由の語に config_invalid が在れば config_invalid、
// 無ければ internal_error(detail は config_invalid で始まる)で断る。
export async function loadCommandConfig(cmd, { refuseAs = 'internal_error', require = [] } = {}) {
  cmd.requireHome();
  const store = cmd.core.createStore(cmd.home);
  const schema = cmd.core.createSchema();
  try {
    return await cmd.core.loadConfig(cmd.home, { store, schema, require });
  } catch (err) {
    if (!reasons.isReasonError(err)) throw err;
    const detail = typeof err.detail === 'string' ? err.detail : '';
    if (err.reason === 'config_invalid' && detail === 'config.json missing') return cmd.fail('home_missing');
    const unreadable = err.reason === 'store_error' && detail.includes('config.json');
    if (err.reason !== 'config_invalid' && !unreadable) throw err;
    if (refuseAs === 'config_invalid') return cmd.fail('config_invalid', detail || null);
    return cmd.fail('internal_error', `config_invalid ${detail}`.trim());
  }
}

// 命令が部品を得る口。常駐と同じ組み立て(createApp)から、作れた部品の入った ctx を返す。
// 常駐の外なので部品を起こさない(start を呼ばない)。鍵や橋の URL が無くても、作れた部品は返す。
export async function openCommandParts(cmd) {
  const app = createApp(cmd.home, { env: cmd.env, stderr: cmd.stdio.stderr });
  return app.assemble({ lenient: true });
}

function isPlain(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function overlay(target, source) {
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (isPlain(value) && isPlain(target[key])) overlay(target[key], value);
    else target[key] = clone(value);
  }
  return target;
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

function isoOf(value) {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : null;
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value).toISOString();
  return typeof value === 'string' ? value : null;
}

function asReason(err, detail) {
  return reasons.isReasonError(err) ? err : new reasons.ReasonError('internal_error', detail);
}

function mergeOverrides(overrides) {
  const base = defaultOverrides ?? {};
  const given = overrides ?? {};
  return {
    ...base,
    ...given,
    ports: { ...(base.ports ?? {}), ...(given.ports ?? {}) },
    factories: { ...(base.factories ?? {}), ...(given.factories ?? {}) },
  };
}

export function createApp(homeArg, overridesArg = {}) {
  const overrides = mergeOverrides(overridesArg);
  const home = resolvePath(homeArg);
  const env = overrides.env ?? process.env;
  const store = createStore(home);
  const clock = overrides.clock ?? createClock({ home, env });
  const schema = createSchema();
  const log = createLog({ store, clock, schema, stderr: overrides.stderr ?? process.stderr, home });
  const ports = {
    fetchImpl: globalThis.fetch,
    WebSocketImpl: globalThis.WebSocket,
    spawnImpl: spawn,
    ...overrides.ports,
  };
  const partsDir = typeof overrides.partsDir === 'string' ? overrides.partsDir : PARTS_DIR;
  const tickMs = Number.isInteger(overrides.tickMs) && overrides.tickMs > 0 ? overrides.tickMs : TICK_MS;
  // 経った時間(戻らない時計)。試験の時刻(AAFC_NOW)が止まっていても、状態の記録と見回りが進むように使う。
  const monotonicNow = typeof overrides.monotonicNow === 'function' ? overrides.monotonicNow : () => performance.now();
  const parts = {};
  const ctx = { home, config: null, store, clock, log, reasons, schema, hmac, ports, parts, env, secrets: {} };

  const listeners = new Set();
  let assembly = null;
  let phase = 'idle';
  let lock = null;
  let timer = null;
  let ticking = false;
  let startedAt = null;
  let lastStatusAt = 0;
  let lastSweepAt = 0;
  let lastStatusMono = 0;
  let lastSweepMono = 0;
  let bridgeSnapshot = { state: 'connecting', since: null, lastAuthOkAt: null, lastError: null };
  let statusChain = Promise.resolve();
  let statusOpen = false;
  let statusWritten = false;
  let startPromise = null;
  let stopPromise = null;
  let bridgeStarted = false;
  let handoffStarted = false;
  let lastCounts = { reservations: 0, waiting: 0 };

  // 呼んだ側へ返す失敗: 理由の語は保ち、detail は伏せる値を伏せてから渡す。
  function publicError(err) {
    if (!reasons.isReasonError(err)) return new reasons.ReasonError('internal_error', 'start_failed');
    const detail = typeof err.detail === 'string' ? log.redact(err.detail) : null;
    return new reasons.ReasonError(err.reason, detail, { next: err.next, exit: err.exitCode });
  }

  // 模擬の通しの API の頭。環境変数 AAFC_LINE_API_BASE が在る時だけ、設定の line.apiBase より先に効く。
  // 設定がまだ無い段 1 からも効く(spec/cli.md の 1.1)。無ければ今までどおり設定の値か公式の頭。
  // 形の違う値は頭を空にする(診断の段 1 が api_base_missing で赤)。lenient でない時は config_invalid で断る。
  const envApiBase = typeof env.AAFC_LINE_API_BASE === 'string' && env.AAFC_LINE_API_BASE.trim().length > 0
    ? env.AAFC_LINE_API_BASE.trim()
    : null;
  const envApiBaseOk = envApiBase === null || schema.validate('config', { schema: 'aafc-config/1', line: { apiBase: envApiBase } }).ok;
  function withEnvApiBase(config) {
    if (envApiBase !== null) config.line = { ...(isPlain(config.line) ? config.line : {}), apiBase: envApiBaseOk ? envApiBase : '' };
    return config;
  }

  async function resolveConfig(lenient) {
    let loaded;
    try {
      loaded = await loadConfig(home, { store, schema, require: [] });
    } catch (err) {
      if (!lenient) throw err;
      return { config: deepFreeze(withEnvApiBase(defaultConfig())), problem: err };
    }
    const merged = clone(loaded);
    if (isPlain(overrides.config)) overlay(merged, overrides.config);
    const checked = schema.validate('config', merged);
    if (!checked.ok) {
      const first = checked.errors[0];
      const err = new reasons.ReasonError('config_invalid', `${first.path === '' ? '(根)' : first.path} ${first.rule}`);
      if (!lenient) throw err;
      return { config: deepFreeze(withEnvApiBase(defaultConfig())), problem: err };
    }
    withEnvApiBase(merged);
    if (!envApiBaseOk) {
      const err = new reasons.ReasonError('config_invalid', 'AAFC_LINE_API_BASE pattern');
      if (!lenient) throw err;
      return { config: deepFreeze(merged), problem: err };
    }
    try {
      requireConfig(merged, LINE_REQUIRED);
      return { config: deepFreeze(merged), problem: null };
    } catch (err) {
      if (!lenient) throw err;
      return { config: deepFreeze(merged), problem: err };
    }
  }

  async function readBridgeSecret() {
    const raw = await store.readText(BRIDGE_SECRET_FILE);
    return typeof raw === 'string' ? raw.trim() : '';
  }

  // 伏せる値の登録。token の控えは発行のたびに変わるので、診断の後にもう一度 呼べる。
  async function registerSecrets() {
    const found = [];
    try {
      const bridge = await readBridgeSecret();
      if (bridge) found.push(bridge);
    } catch {
      // 読めない物は伏せる相手が無い。
    }
    try {
      const cache = await store.readJson(TOKEN_CACHE_FILE);
      if (cache && typeof cache.accessToken === 'string') found.push(cache.accessToken);
    } catch {
      // 控えが壊れていても止めない。
    }
    for (const name of ['LINE_CHANNEL_ACCESS_TOKEN', 'LINE_CHANNEL_SECRET']) {
      if (typeof env[name] === 'string' && env[name].length > 0) found.push(env[name]);
    }
    for (const value of found) log.addSecret(value);
  }

  async function loadFactory(def) {
    const injected = overrides.factories[def.name];
    if (typeof injected === 'function') return injected;
    const path = join(partsDir, def.file);
    if (!existsSync(path)) throw new reasons.ReasonError('internal_error', `part_missing ${def.file}`);
    let mod;
    try {
      mod = await import(pathToFileURL(path).href);
    } catch {
      throw new reasons.ReasonError('internal_error', `part_load_failed ${def.file}`);
    }
    if (typeof mod[def.factory] !== 'function') {
      throw new reasons.ReasonError('internal_error', `part_invalid ${def.file}`);
    }
    return mod[def.factory];
  }

  async function onDeliver(envelope) {
    try {
      const out = await parts.intake.handleEnvelope({ body: envelope?.body, signature: envelope?.signature });
      return out?.ack === true;
    } catch (err) {
      log.diag('warn', 'deliver failed', { reason: reasons.isReasonError(err) ? err.reason : 'internal_error' });
      return false;
    }
  }

  function onState(raw) {
    const name = typeof raw === 'string' ? raw : raw?.state;
    if (typeof name !== 'string') return;
    for (const fn of listeners) {
      try {
        fn(name);
      } catch {
        // 聞き手の失敗で常駐を止めない。
      }
    }
    if (statusOpen) refreshStatus().catch(() => {});
  }

  async function build(lenient) {
    const problems = [];
    const record = (err) => {
      if (!lenient) throw err;
      problems.push(err);
    };
    const { config, problem } = await resolveConfig(lenient);
    if (problem) problems.push(problem);
    ctx.config = config;
    let bridge = null;
    try {
      bridge = (await readBridgeSecret()) || null;
      if (bridge === null) record(new reasons.ReasonError('secret_missing', BRIDGE_SECRET_FILE));
      const hasEnvToken = typeof env.LINE_CHANNEL_ACCESS_TOKEN === 'string' && env.LINE_CHANNEL_ACCESS_TOKEN.length > 0;
      if (!hasEnvToken && !store.exists(PRIVATE_KEY_FILE)) record(new reasons.ReasonError('secret_missing', PRIVATE_KEY_FILE));
    } catch (err) {
      if (!reasons.isReasonError(err) || !lenient) throw err;
      problems.push(err);
    }
    await registerSecrets();

    const factories = [];
    for (const def of PART_DEFS) {
      try {
        factories.push([def, await loadFactory(def)]);
      } catch (err) {
        record(asReason(err, `part_load_failed ${def.file}`));
      }
    }
    const base = { home, config, store, clock, log, reasons, schema, hmac, ports, parts, env };
    for (const [def, factory] of factories) {
      const partCtx = {
        ...base,
        secrets: NEEDS_BRIDGE_SECRET.has(def.name) ? { bridge } : {},
        ...(def.name === 'bridgeClient' ? { onDeliver, onState } : {}),
      };
      try {
        const made = await factory(partCtx);
        if (made === null || typeof made !== 'object') throw new reasons.ReasonError('internal_error', `part_invalid ${def.file}`);
        parts[def.name] = made;
      } catch (err) {
        record(asReason(err, `part_failed ${def.name}`));
      }
    }
    ctx.secrets = { bridge };
    return { problems };
  }

  // 部品を全部 作って ctx.parts を埋める。lenient は、足りない物・壊れた設定があっても作れた分だけ返す(診断用)。
  async function assemble({ lenient = false } = {}) {
    if (assembly === null) {
      assembly = build(lenient).catch((err) => {
        assembly = null;
        throw err;
      });
    }
    const done = await assembly;
    if (!lenient && done.problems.length > 0) throw done.problems[0];
    return ctx;
  }

  async function takeRunLock() {
    try {
      return await store.acquireLock(RUN_LOCK, { timeoutMs: 0 });
    } catch (err) {
      if (reasons.isReasonError(err) && err.reason === 'store_busy') {
        throw new reasons.ReasonError('already_running', 'lock run');
      }
      throw err;
    }
  }

  async function readBridge() {
    try {
      const s = await parts.bridgeClient.state();
      bridgeSnapshot = {
        state: typeof s?.state === 'string' ? s.state : bridgeSnapshot.state,
        since: isoOf(s?.since),
        lastAuthOkAt: isoOf(s?.lastAuthOkAt),
        lastError: typeof s?.lastError === 'string' ? s.lastError : null,
      };
    } catch {
      // 読めなければ前の写しのまま書く。
    }
    return bridgeSnapshot;
  }

  function writeStatus(extra = {}) {
    const body = {
      schema: 'aafc-status/1',
      pid: process.pid,
      startedAt,
      updatedAt: clock.iso(),
      stoppedAt: null,
      bridge: bridgeSnapshot,
      ...extra,
    };
    // 書けたら true、書けなかったら false(診断に残す)。鎖そのものは落とさない。
    statusChain = statusChain
      .then(() => store.writeJson(STATUS_FILE, body))
      .then(
        () => true,
        (err) => {
          log.diag('warn', 'status write failed', { reason: reasons.isReasonError(err) ? err.reason : 'internal_error' });
          return false;
        },
      );
    return statusChain;
  }

  async function refreshStatus(extra = {}) {
    await readBridge();
    return writeStatus(extra);
  }

  async function runSweep() {
    try {
      await parts.delivery.sweep();
    } catch (err) {
      log.diag('warn', 'sweep failed', { reason: reasons.isReasonError(err) ? err.reason : 'internal_error' });
    }
  }

  // 1 秒ごとに時計を見て、30 秒ごとに状態を書き、1 分ごとに見回りを流す。時計は ctx.clock(AAFC_NOW に従う)と、
  // 経った時間の早い方で数える(試験で時刻を止めていても、1 分 経てば見回りが流れる)。
  async function tick() {
    if (ticking || phase !== 'started') return;
    ticking = true;
    try {
      const now = clock.nowMs();
      const mono = monotonicNow();
      if (now - lastStatusAt >= STATUS_EVERY_MS || mono - lastStatusMono >= STATUS_EVERY_MS) {
        const before = [lastStatusAt, lastStatusMono];
        lastStatusAt = now;
        lastStatusMono = mono;
        // 書けなかった時(Windows で読み手が開いている間の置き換え等)は、30 秒を待たずに次の刻みで書き直す。
        if ((await refreshStatus()) === false) [lastStatusAt, lastStatusMono] = before;
      }
      if (now - lastSweepAt >= SWEEP_EVERY_MS || mono - lastSweepMono >= SWEEP_EVERY_MS) {
        lastSweepAt = now;
        lastSweepMono = mono;
        await runSweep();
      }
    } finally {
      ticking = false;
    }
  }

  async function openCounts() {
    let reservations = 0;
    let waiting = 0;
    try {
      const month = clock.month(ctx.config?.push?.monthUtcOffsetMinutes ?? 0);
      const ledger = await store.readJson(`state/push-ledger/${month}.json`);
      if (Array.isArray(ledger?.reserved)) reservations = ledger.reserved.length;
      const { rows } = await store.readJsonl('state/piggyback.jsonl');
      waiting = latestById(rows).filter((row) => row.status === 'waiting').length;
    } catch (err) {
      log.diag('warn', 'count failed', { reason: reasons.isReasonError(err) ? err.reason : 'internal_error' });
    }
    return { reservations, waiting };
  }

  async function quiet(label, fn) {
    try {
      await fn();
    } catch (err) {
      log.diag('warn', `${label} failed`, { reason: reasons.isReasonError(err) ? err.reason : 'internal_error' });
    }
  }

  async function shutdown() {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
    const until = Date.now() + STOP_WAIT_MS;
    while (ticking && Date.now() < until) await delay(5);
    statusOpen = false;
    if (bridgeStarted) await quiet('bridge stop', () => parts.bridgeClient.stop());
    if (handoffStarted) await quiet('handoff stop', () => parts.handoff.stop());
    bridgeStarted = false;
    handoffStarted = false;
  }

  async function doStart() {
    phase = 'starting';
    stopPromise = null;
    lastCounts = { reservations: 0, waiting: 0 };
    try {
      lock = await takeRunLock();
      await assemble({ lenient: false });
      startedAt = clock.iso();
      lastStatusAt = clock.nowMs();
      lastSweepAt = lastStatusAt;
      lastStatusMono = monotonicNow();
      lastSweepMono = lastStatusMono;
      bridgeSnapshot = { state: 'connecting', since: startedAt, lastAuthOkAt: null, lastError: null };
      statusOpen = true;
      statusWritten = true;
      await writeStatus();
      await quiet('ledger reconcile', () => parts.ledger.reconcile());
      handoffStarted = true;
      await parts.handoff.start();
      bridgeStarted = true;
      await parts.bridgeClient.start();
      await refreshStatus();
      phase = 'started';
      timer = setInterval(() => {
        tick().catch(() => {});
      }, tickMs);
    } catch (err) {
      await shutdown();
      if (statusWritten) await writeStatus({ stoppedAt: clock.iso(), bridge: { ...bridgeSnapshot, state: 'stopped' } });
      await statusChain;
      if (lock) await lock.release().catch(() => {});
      lock = null;
      phase = 'idle';
      throw publicError(err);
    }
  }

  async function start() {
    if (phase === 'started' || startPromise !== null) return startPromise ?? undefined;
    startPromise = doStart().finally(() => {
      startPromise = null;
    });
    return startPromise;
  }

  async function doStop() {
    phase = 'stopping';
    await shutdown();
    lastCounts = await openCounts();
    await readBridge();
    await writeStatus({ stoppedAt: clock.iso(), bridge: { ...bridgeSnapshot, state: 'stopped' } });
    await statusChain;
    if (lock) await lock.release().catch(() => {});
    lock = null;
    phase = 'stopped';
    return lastCounts;
  }

  // 止める。開いている予約と待ちの数を返す(書き出しは、部品の stop と原子的な書き込みで済んでいる)。
  async function stop() {
    if (startPromise !== null) await startPromise.catch(() => {});
    if (phase === 'stopped') return lastCounts;
    if (phase !== 'started') return { reservations: 0, waiting: 0 };
    stopPromise ??= doStop();
    return stopPromise;
  }

  function onBridgeState(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  return Object.freeze({
    home,
    parts,
    start,
    stop,
    assemble,
    onBridgeState,
    registerSecrets,
    get ctx() {
      return ctx;
    },
  });
}
