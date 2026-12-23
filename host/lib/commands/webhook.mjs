// 命令 webhook: LINE の Webhook の URL を API で設定・取得・検証する(spec/cli.md §2 webhook)。
// 利用の入切は変えない(LINE の API に無い)。
import { openLineParts } from './quota.mjs';

// 設定 bridge.url から受け取り役の /webhook の URL を作る(wss → https・ws → http)。作れない時は null。
export function webhookUrlFromBridge(bridgeUrl) {
  if (typeof bridgeUrl !== 'string' || bridgeUrl.length === 0) return null;
  let u;
  try {
    u = new URL(bridgeUrl);
  } catch {
    return null;
  }
  if (u.protocol === 'wss:') u.protocol = 'https:';
  else if (u.protocol === 'ws:') u.protocol = 'http:';
  else if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  u.pathname = '/webhook';
  u.search = '';
  u.hash = '';
  return u.toString();
}

function checkUrl(cmd, text) {
  let u;
  try {
    u = new URL(text);
  } catch {
    return cmd.fail('usage_invalid', '--url form');
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return cmd.fail('usage_invalid', '--url scheme');
  return text;
}

export function register(program) {
  program.command({
    name: 'webhook',
    summary: 'LINE の Webhook の URL を設定・取得・検証する',
    usage: 'webhook set [--url <URL>] [--json] | webhook get [--json] | webhook test [--json]',
    actions: ['set', 'get', 'test'],
    options: { url: { type: 'string' } },
    positionals: { min: 0, max: 0 },
    async run(cmd) {
      if (cmd.options.url !== undefined && cmd.action !== 'set') cmd.fail('usage_invalid', '--url only with set');
      const explicit = cmd.options.url !== undefined ? checkUrl(cmd, cmd.options.url) : null;
      const ctx = await openLineParts(cmd);
      const lc = ctx.parts.lineClient;
      const derived = webhookUrlFromBridge(ctx.config.bridge?.url);

      if (cmd.action === 'set') {
        const url = explicit ?? derived;
        if (url === null) cmd.fail('config_invalid', 'bridge.url required');
        const before = await lc.getWebhookEndpoint();
        await lc.setWebhookEndpoint(url);
        return { data: { endpoint: url, changed: before.endpoint !== url }, lines: [`設定しました: ${url}`] };
      }

      if (cmd.action === 'get') {
        const info = await lc.getWebhookEndpoint();
        const matchesConfig = derived !== null && info.endpoint === derived;
        return {
          data: { endpoint: info.endpoint, active: info.active, matchesConfig },
          lines: [`URL: ${info.endpoint ?? '-'}`, `利用: ${info.active ? '入' : '切'}`, `設定との一致: ${matchesConfig ? 'はい' : 'いいえ'}`],
        };
      }

      if (derived === null) cmd.fail('config_invalid', 'bridge.url required');
      const info = await lc.getWebhookEndpoint();
      if (info.endpoint !== derived) cmd.fail('webhook_url_mismatch', 'endpoint differs from bridge.url');
      const result = await lc.testWebhookEndpoint();
      if (!result.success) {
        cmd.fail('webhook_test_failed', `検証: 失敗(${result.statusCode ?? '-'}) ${result.reason ?? ''}`.trim());
      }
      return {
        data: { success: true, statusCode: result.statusCode, reason: result.reason },
        lines: ['検証: 成功'],
      };
    },
  });
}
