// 文脈プロバイダの骨(spec/context-provider.md)。契約どおりに not_configured を返すだけの命令。
// 標準入力に頼みの JSON を 1 つ受け、標準出力に返りの JSON を 1 つ書く。
// 自分の履歴の出どころへつなぐ時は、findHistory の中を書き換える。
const CONTRACT = 'context-provider/1';

async function readRequest() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

// 返す物は 2 通り。履歴が取れたら { status: 'ok', matchedBy: 'name-exact' か 'id', text, fetchedAt }。
// 取れなければ { status: 'unavailable', reasonCode: 'no_match' か 'ambiguous' か 'not_configured' か 'error' }。
// 対応は完全一致だけ。あいまいなら、1 件に決めずに ambiguous を返す。
async function findHistory(_request) {
  return { status: 'unavailable', reasonCode: 'not_configured' };
}

async function main() {
  const request = await readRequest();
  const base = { contract: CONTRACT, status: 'unavailable', matchedBy: 'none', source: null, fetchedAt: null, text: '' };
  if (!request || request.contract !== CONTRACT || request.kind !== 'conversation-history') {
    process.stdout.write(`${JSON.stringify({ ...base, reasonCode: 'error' })}\n`);
    return;
  }
  const found = await findHistory(request);
  process.stdout.write(`${JSON.stringify({ ...base, ...found })}\n`);
}

await main();
