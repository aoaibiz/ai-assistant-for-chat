// 入口(node host/bin/aafc.mjs で流す)。lib/cli.mjs の main を呼ぶだけ。止める合図は 1 回目だけ受け、命令へ渡す。
import { main } from '../lib/cli.mjs';

const controller = new AbortController();
for (const signalName of ['SIGINT', 'SIGTERM']) {
  process.once(signalName, () => controller.abort());
}
process.exitCode = await main(process.argv.slice(2), { signal: controller.signal });
