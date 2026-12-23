// 命令 pair: ペアリングのコードを出す(spec/cli.md の pair)。コードは標準出力にだけ出し、置き場には塩と sha256 だけを書く。
import { openAccess } from '../parts/access.mjs';

export function register(program) {
  program.command({
    name: 'pair',
    summary: 'ペアリングのコードを出す',
    usage: 'pair [--role owner|user] [--json]',
    options: { role: { type: 'string', enum: ['owner', 'user'] } },
    positionals: { min: 0, max: 0 },
    async run(cmd) {
      const access = await openAccess(cmd);
      const issued = await access.startPairing(cmd.options.role ?? null);
      return {
        data: {
          code: issued.code,
          display: issued.display,
          role: issued.role,
          expiresAt: issued.expiresAt,
          attemptsLeft: issued.attemptsLeft,
        },
        lines: [
          `コード: ${issued.display}`,
          `役: ${issued.role}`,
          `期限: ${issued.expiresAt}`,
          'LINE で公式アカウントとの 1 対 1 のトークに、このコードを送ってください',
        ],
      };
    },
  });
}
