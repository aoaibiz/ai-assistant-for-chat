// 文脈プロバイダ text-file(spec/context-provider.md)。
// $AAFC_HOME/history/ の中の、会話の名前と完全に同じ名前の文書 <名前>.txt を読み、末尾を返す。
// 標準入力に頼みの JSON を 1 つ受け、標準出力に返りの JSON を 1 つ書く。Node.js の標準だけで動く。
import { open, readdir, realpath } from 'node:fs/promises';
import { join, sep } from 'node:path';

const CONTRACT = 'context-provider/1';
const SOURCE = 'text-file';
const HISTORY_DIR = 'history';
const EXTENSION = '.txt';
const REQUEST_MAX_BYTES = 1048576;
const MAX_CHARS_LIMIT = 16777216;

function respond(fields) {
  const base = { contract: CONTRACT, status: 'unavailable', matchedBy: 'none', source: SOURCE, fetchedAt: null, text: '' };
  process.stdout.write(`${JSON.stringify({ ...base, ...fields })}\n`);
}

function unavailable(reasonCode) {
  respond({ reasonCode });
}

async function readRequest() {
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > REQUEST_MAX_BYTES) return null;
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

// 名前に区切り・`..`・制御文字が入っていれば、文書の名前としては扱わない。
function usableName(name) {
  if (typeof name !== 'string' || name.length === 0) return false;
  if (name.includes('/') || name.includes('\\') || name.includes('..')) return false;
  return !/[\u0000-\u001f\u007f]/.test(name);
}

// 末尾から n 字(字は Unicode の 1 字。対の片割れで切らない)。
function tailChars(text, n) {
  if (n <= 0) return '';
  if (text.length <= n) return text;
  return Array.from(text.slice(-2 * n)).slice(-n).join('');
}

// 文書の末尾の bytes だけを読む。1 字は UTF-8 で最大 4 バイトなので、maxChars × 4 バイトあれば足りる。
async function readTail(path, maxChars) {
  const handle = await open(path, 'r');
  try {
    const { size } = await handle.stat();
    const want = Math.min(size, maxChars * 4 + 4);
    const buffer = Buffer.alloc(want);
    await handle.read(buffer, 0, want, size - want);
    let start = 0;
    if (size > want) {
      while (start < buffer.length && (buffer[start] & 0xc0) === 0x80) start += 1;
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(start));
  } finally {
    await handle.close();
  }
}

function sameName(entry, wanted) {
  return entry.normalize('NFC') === wanted.normalize('NFC');
}

async function main() {
  const request = await readRequest();
  if (!request || request.contract !== CONTRACT || request.kind !== 'conversation-history') return unavailable('error');
  const name = request.conversation?.name;
  const maxChars = request.maxChars;
  if (!Number.isInteger(maxChars) || maxChars < 0 || maxChars > MAX_CHARS_LIMIT) return unavailable('error');

  const home = process.env.AAFC_HOME && process.env.AAFC_HOME.length > 0 ? process.env.AAFC_HOME : process.cwd();
  const dir = join(home, HISTORY_DIR);
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (err) {
    return unavailable(err?.code === 'ENOENT' ? 'not_configured' : 'error');
  }
  if (!usableName(name)) return unavailable('no_match');

  // 決めた置き場の一覧から、名前が完全に同じ通常のファイルだけを探す(symlink は辿らない)。
  const wanted = `${name}${EXTENSION}`;
  const found = entries.filter((entry) => entry.isFile() && sameName(entry.name, wanted));
  if (found.length === 0) return unavailable('no_match');
  if (found.length > 1) return unavailable('ambiguous');

  try {
    const realDir = await realpath(dir);
    const path = await realpath(join(dir, found[0].name));
    if (!path.startsWith(`${realDir}${sep}`)) return unavailable('no_match');
    const raw = await readTail(path, maxChars);
    const text = tailChars(raw.replace(/\r\n?/g, '\n'), maxChars);
    return respond({ status: 'ok', matchedBy: 'name-exact', fetchedAt: new Date().toISOString(), text });
  } catch {
    return unavailable('error');
  }
}

await main();
