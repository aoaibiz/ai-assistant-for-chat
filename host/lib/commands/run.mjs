// 命令 run: 部品を組み立てて常駐にする(spec/cli.md の run)。止める合図(SIGINT・SIGTERM)で書き出して 0 で終わる。
import { createApp, loadCommandConfig } from '../parts/app.mjs';

export function register(program) {
  program.command({
    name: 'run',
    summary: '常駐(橋・受け口・答えの取り込み・届け・見回り)',
    usage: 'run [--json]',
    options: {},
    positionals: { min: 0, max: 0 },
    async run(cmd) {
      await loadCommandConfig(cmd, { refuseAs: 'config_invalid' });
      const app = createApp(cmd.home, { env: cmd.env, stderr: cmd.stdio.stderr });
      let announced = false;
      const early = [];
      const say = (state) => cmd.emit({ event: 'bridge', state }, `橋: ${state}`);
      app.onBridgeState((state) => {
        if (announced) say(state);
        else early.push(state);
      });
      await app.start();
      cmd.emit({ event: 'started' }, '常駐を始めました');
      announced = true;
      for (const state of early) say(state);
      const signal = cmd.stdio.signal;
      if (!signal.aborted) {
        await new Promise((resolve) => {
          signal.addEventListener('abort', resolve, { once: true });
        });
      }
      const flushed = await app.stop();
      cmd.emit(
        { event: 'stopped', flushed: { reservations: flushed.reservations, waiting: flushed.waiting } },
        `常駐を止めました(予約 ${flushed.reservations}・待ち ${flushed.waiting})`,
      );
      return null;
    },
  });
}
