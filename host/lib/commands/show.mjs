// aafc show: 質問か手番の 1 件を見る。質問は、答えと、検査の最新の落ちも添える(spec/cli.md の show)。
import { QUESTION_ID, TASK_ID, openHandoff } from '../parts/handoff.mjs';
import { loadCommandConfig } from '../parts/app.mjs';

export function register(program) {
  program.command({
    name: 'show',
    summary: '質問か手番の 1 件を見る',
    usage: 'show <番号>',
    options: {},
    positionals: { min: 1, max: 1 },
    async run(cmd) {
      cmd.requireHome();
      const id = cmd.positionals[0];
      if (!QUESTION_ID.test(id) && !TASK_ID.test(id)) {
        cmd.fail('usage_invalid', 'id_form', { next: cmd.core.reasons.nextFor('usage_invalid', { 命令: 'show' }) });
      }
      const { handoff } = await openHandoff(cmd, { config: await loadCommandConfig(cmd) });
      const found = await handoff.getItem(id);
      if (!found) cmd.fail('item_not_found', null);
      const lines = [JSON.stringify(found.item, null, 2)];
      if (found.answer) lines.push('答え:', JSON.stringify(found.answer, null, 2));
      if (found.rejection) lines.push('検査の落ち:', JSON.stringify(found.rejection, null, 2));
      lines.push(`状態: ${found.state}`);
      return {
        data: {
          kind: found.kind,
          id: found.id,
          file: found.file,
          state: found.state,
          item: found.item,
          answer: found.answer,
          rejection: found.rejection,
        },
        lines,
      };
    },
  });
}
