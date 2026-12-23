// 命令 status: 今の状態(spec/cli.md の status)。置き場だけを読む。外へ出ない・何も書かない。
import { latestById } from '../core/store.mjs';
import { residentState } from '../parts/doctor.mjs';
import { pendingRetries } from '../parts/delivery.mjs';

const QUESTION_FILE = /^q-[0-9]{8}-[0-9]{6}-[0-9a-f]{6}\.json$/;
const TASK_FILE = /^t-[0-9]{8}-[0-9]{6}-[0-9a-f]{6}\.json$/;

async function readOr(fn, fallback) {
  try {
    return await fn();
  } catch {
    return fallback;
  }
}

async function countOpenQuestions(store) {
  const answered = new Set([
    ...(await store.list('state/answers')),
    ...(await store.list('state/answers/consumed')),
  ]);
  let open = 0;
  for (const name of await store.list('state/questions')) {
    if (!QUESTION_FILE.test(name) || answered.has(name)) continue;
    const item = await readOr(() => store.readJson(`state/questions/${name}`), null);
    if (item && item.closedAt === null) open += 1;
  }
  return open;
}

async function countOpenTasks(store) {
  let open = 0;
  for (const name of await store.list('state/tasks')) {
    if (!TASK_FILE.test(name)) continue;
    const item = await readOr(() => store.readJson(`state/tasks/${name}`), null);
    if (item && item.closedAt === null) open += 1;
  }
  return open;
}

function summarizeLedger(ledger, config) {
  const configCap = Number.isInteger(config?.push?.selfCap) ? config.push.selfCap : null;
  if (!ledger || typeof ledger !== 'object') return { used: 0, reserved: 0, selfCap: configCap, lineUsage: null };
  const reserved = Array.isArray(ledger.reserved)
    ? ledger.reserved.reduce((sum, row) => sum + (Number.isInteger(row?.recipients) ? row.recipients : 0), 0)
    : 0;
  return {
    used: Number.isInteger(ledger.used) ? ledger.used : 0,
    reserved,
    selfCap: Number.isInteger(ledger.selfCap) ? ledger.selfCap : configCap,
    lineUsage: Number.isInteger(ledger.lineUsage?.totalUsage) ? ledger.lineUsage.totalUsage : null,
  };
}

export function register(program) {
  program.command({
    name: 'status',
    summary: '今の状態(常駐・橋・持ち主・待ちの数・今月の Push)',
    usage: 'status [--json]',
    options: {},
    positionals: { min: 0, max: 0 },
    async run(cmd) {
      cmd.requireHome();
      const { core } = cmd;
      const store = core.createStore(cmd.home);
      const clock = core.createClock({ home: cmd.home, env: cmd.env });
      const config = await readOr(() => core.loadConfig(cmd.home, { store, require: [] }), core.defaultConfig());

      const status = await readOr(() => store.readJson('state/status.json'), null);
      const resident = residentState(status, clock.nowMs());
      let bridge = 'unknown';
      if (resident.running && typeof status?.bridge?.state === 'string') bridge = status.bridge.state;
      else if (resident.reason === 'stopped') bridge = 'stopped';

      const access = await store.readJson('state/access.json');
      const owner = typeof access?.owner === 'string' && access.owner.length > 0;
      const openQuestions = await countOpenQuestions(store);
      const openTasks = await countOpenTasks(store);
      const { rows } = await store.readJsonl('state/piggyback.jsonl');
      const waitingPiggyback = latestById(rows).filter((row) => row.status === 'waiting').length;
      const deliveryRetrying = pendingRetries((await store.readJsonl('state/deliveries.jsonl')).rows);

      const month = clock.month(config.push?.monthUtcOffsetMinutes ?? 0);
      const ledger = await store.readJson(`state/push-ledger/${month}.json`);
      const push = { month, ...summarizeLedger(ledger, config) };

      const lines = [
        `常駐: ${resident.running ? '動いている' : '止まっている'}`,
        `橋: ${bridge}`,
        `持ち主: ${owner ? '登録済み' : '未登録'}`,
        `開いている質問: ${openQuestions}`,
        `開いている手番: ${openTasks}`,
        `相乗りの待ち: ${waitingPiggyback}`,
        `届け直し中の答え: ${deliveryRetrying.count}${deliveryRetrying.oldestAt ? `(最古 ${deliveryRetrying.oldestAt})` : ''}`,
        `今月の Push: ${push.used}/${push.selfCap ?? '-'}(予約 ${push.reserved})`,
      ];
      if (!resident.running) lines.push('次: node host/bin/aafc.mjs run');
      return {
        data: { running: resident.running, bridge, owner, openQuestions, openTasks, waitingPiggyback, deliveryRetrying, push },
        lines,
      };
    },
  });
}
