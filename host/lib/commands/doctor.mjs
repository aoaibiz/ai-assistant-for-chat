// 命令 doctor: 段ごとの確かめ(spec/cli.md の doctor)。値を出さず、理由の語と直し方を返す。赤が在れば 10。
import { createApp } from '../parts/app.mjs';
import { STAGE_COUNT, runDoctor } from '../parts/doctor.mjs';

const MARK = Object.freeze({ green: '緑', yellow: '黄', red: '赤' });

function scrub(value, redact) {
  if (typeof value === 'string') return redact(value);
  if (Array.isArray(value)) return value.map((item) => scrub(item, redact));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, scrub(item, redact)]));
  }
  return value;
}

export function register(program) {
  program.command({
    name: 'doctor',
    summary: '診断(段 1 から指定の段までを確かめる。赤が在れば終了コード 10)',
    usage: 'doctor [--stage <1〜10>] [--json]',
    options: { stage: { type: 'integer' } },
    positionals: { min: 0, max: 0 },
    async run(cmd) {
      const stage = cmd.options.stage ?? STAGE_COUNT;
      if (!Number.isInteger(stage) || stage < 1 || stage > STAGE_COUNT) cmd.fail('usage_invalid', '--stage は 1 から 10');
      const app = createApp(cmd.home, { env: cmd.env, stderr: cmd.stdio.stderr });
      const ctx = await app.assemble({ lenient: true });
      const result = await runDoctor(ctx, { stage });
      // 診断の間に発行した token も、出力の前に伏せる値へ入れる。
      await app.registerSecrets();
      const redact = (text) => ctx.log.redact(text);
      const checks = scrub(result.checks, redact);
      const lines = [];
      for (const check of checks) {
        const head = `[${MARK[check.level]}] ${check.id}`;
        lines.push(check.level === 'green' ? head : `${head} ${check.reason}`);
        if (check.level !== 'green' && check.next) lines.push(`  次: ${check.next}`);
      }
      const { counts } = result;
      lines.push(`緑 ${counts.green}・黄 ${counts.yellow}・赤 ${counts.red}`);
      const data = { stage, checks, counts };
      if (counts.red > 0) {
        const first = checks.find((check) => check.level === 'red');
        return { exitCode: 10, data, lines, next: first?.next ?? null };
      }
      return { data, lines };
    },
  });
}
