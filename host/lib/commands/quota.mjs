// 命令 quota: 今月の Push の台帳と LINE の実数を並べて出す(spec/cli.md §2 quota)。
// --refresh の時だけ、LINE の上限の API と送信数の API を今 読み、台帳に書く。
import { effectiveUsed } from '../parts/ledger.mjs';
import { loadCommandConfig, openCommandParts } from '../parts/app.mjs';

// 台帳と LINE の口に要る部品(token・line-client・ledger)を、組み立ての 1 か所(parts/app.mjs)から取る。
export async function openLineParts(cmd) {
  await loadCommandConfig(cmd, { refuseAs: 'config_invalid' });
  return openCommandParts(cmd);
}

export function quotaView(snap) {
  const reserved = snap.reserved.reduce((n, r) => n + r.recipients, 0);
  const remaining = snap.selfCap === null ? null : Math.max(snap.selfCap - effectiveUsed(snap), 0);
  const data = {
    month: snap.month,
    quota: { type: snap.quota.type, value: snap.quota.value ?? null, fetchedAt: snap.quota.fetchedAt ?? null },
    selfCap: snap.selfCap,
    used: snap.used,
    reserved,
    lineUsage: { totalUsage: snap.lineUsage.totalUsage ?? null, fetchedAt: snap.lineUsage.fetchedAt ?? null },
    remaining,
    capReached: snap.capReached === true,
  };
  const lines = [
    `月: ${data.month}`,
    `LINE の上限: ${data.quota.type} ${data.quota.value ?? '-'}`,
    `自前の上限: ${data.selfCap ?? '-'}`,
    `使った数: ${data.used}(予約 ${reserved})`,
    `LINE の実数: ${data.lineUsage.totalUsage ?? '-'}`,
    `残り: ${remaining ?? '-'}`,
    `上限に届いた: ${data.capReached ? 'はい' : 'いいえ'}`,
  ];
  return { data, lines };
}

export function register(program) {
  program.command({
    name: 'quota',
    summary: '今月の Push の数と上限を出す',
    usage: 'quota [--refresh] [--json]',
    options: { refresh: { type: 'boolean' } },
    positionals: { min: 0, max: 0 },
    async run(cmd) {
      const ctx = await openLineParts(cmd);
      if (cmd.options.refresh === true) await ctx.parts.ledger.reconcile();
      return quotaView(await ctx.parts.ledger.snapshot());
    },
  });
}
