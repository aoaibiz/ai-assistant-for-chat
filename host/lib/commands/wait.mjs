// aafc wait: 開いている質問か手番のうち、一番 古い 1 件を出す。無ければ待つ(spec/cli.md の wait)。何も書かない。
import { openHandoff } from '../parts/handoff.mjs';
import { loadCommandConfig } from '../parts/app.mjs';

async function pause(ctx, ms, signal) {
  try {
    await ctx.clock.sleep(ms, { signal });
  } catch (err) {
    if (err?.name !== 'AbortError') throw err;
  }
}

export function register(program) {
  program.command({
    name: 'wait',
    summary: '次の質問か手番を待って、1 件を出す',
    usage: 'wait [--timeout <秒>] [--kind question|task|any]',
    options: {
      timeout: { type: 'integer' },
      kind: { type: 'string', enum: ['question', 'task', 'any'] },
    },
    positionals: { min: 0, max: 0 },
    async run(cmd) {
      cmd.requireHome();
      const timeoutSec = cmd.options.timeout ?? 0;
      if (timeoutSec < 0) {
        cmd.fail('usage_invalid', 'timeout_negative', { next: cmd.core.reasons.nextFor('usage_invalid', { 命令: 'wait' }) });
      }
      const kind = cmd.options.kind ?? 'any';
      const { handoff, ctx } = await openHandoff(cmd, { config: await loadCommandConfig(cmd) });
      const { signal } = cmd.stdio;
      // 待つ長さは壁の時計ではなく経過で測る(試験の時刻の固定に左右されない)。
      const startedAt = performance.now();
      const deadline = timeoutSec > 0 ? startedAt + timeoutSec * 1000 : Number.POSITIVE_INFINITY;
      for (;;) {
        const found = await handoff.nextOpenItem({ kind });
        if (found) {
          if (!cmd.json) cmd.stdio.stderr.write(`ファイル: ${found.file}\n`);
          return {
            data: { kind: found.kind, id: found.id, file: found.file, item: found.item },
            lines: [JSON.stringify(found.item, null, 2)],
          };
        }
        const remaining = deadline - performance.now();
        if (signal?.aborted || remaining <= 0) cmd.fail('wait_timeout', timeoutSec > 0 ? `timeout=${timeoutSec}` : 'stopped');
        await pause(ctx, Math.min(ctx.config.handoff.pollMs, remaining), signal);
      }
    },
  });
}
