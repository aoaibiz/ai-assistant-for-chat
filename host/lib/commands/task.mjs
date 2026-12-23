// aafc task: 手番を閉じる(task done <番号>)。LINE へは何も出さない(spec/cli.md の task)。
import { TASK_ID, openHandoff } from '../parts/handoff.mjs';
import { loadCommandConfig } from '../parts/app.mjs';

export function register(program) {
  program.command({
    name: 'task',
    summary: '手番を閉じる',
    usage: 'task done <番号>',
    actions: ['done'],
    options: {},
    positionals: { min: 1, max: 1 },
    async run(cmd) {
      cmd.requireHome();
      const id = cmd.positionals[0];
      if (!TASK_ID.test(id)) {
        cmd.fail('usage_invalid', 'id_form', { next: cmd.core.reasons.nextFor('usage_invalid', { 命令: 'task' }) });
      }
      const { handoff } = await openHandoff(cmd, { config: await loadCommandConfig(cmd) });
      const result = await handoff.closeTask(id);
      return {
        data: { id, changed: result.changed, closedAt: result.closedAt },
        lines: [`${result.changed ? '閉じました' : '閉じてあります'}: ${id}`],
      };
    },
  });
}
