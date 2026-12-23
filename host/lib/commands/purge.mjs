// 命令 purge: 保持の設定(retention.*)を過ぎた記録の片付け(spec/cli.md の purge)。
// 片付ける物: 閉じた質問・取り込み済みの答えと先出し・送り終えた相乗りの本文(text を空にして purgedAt を書く)、
// LINE から取った名前の控え(名簿の表示名・会話の名前)、3 日より古い重複の控え。
// --dry-run は数えるだけで、何も書かない(錠も取らない)。設定・鍵・許可リスト・人の記録・台帳・配達の記録には触れない。
import { latestById } from '../core/store.mjs';
import { loadCommandConfig } from '../parts/app.mjs';

const DAY_MS = 86400000;
const HOUR_MS = 3600000;
const SEEN_KEEP_DAYS = 2;
const PIGGYBACK_FILE = 'state/piggyback.jsonl';
const PIGGYBACK_LOCK = 'append-state-piggyback-jsonl';
const QUESTION_FILE = /^q-[0-9]{8}-[0-9]{6}-[0-9a-f]{6}\.json$/;
const ITEM_FILE = /^[qo]-[0-9]{8}-[0-9]{6}-[0-9a-f]{6}\.json$/;
const CONVERSATION_FILE = /^([UCR][0-9a-f]{32})\.json$/;
const SEEN_FILE = /^([0-9]{4}-[0-9]{2}-[0-9]{2})\.txt$/;
const CONVERSATION_ID = /^[UCR][0-9a-f]{32}$/;

function pastCutoff(value, cutoffMs) {
  if (typeof value !== 'string') return false;
  const at = Date.parse(value);
  return Number.isFinite(at) && at < cutoffMs;
}

function blankText(value) {
  return typeof value === 'string' ? '' : value;
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function blankQuestion(question, purgedAt) {
  const next = { ...question, text: '', contextExcerpt: null, purgedAt };
  if (Array.isArray(question.followUps)) next.followUps = question.followUps.map((f) => ({ ...f, text: blankText(f?.text) }));
  if (Array.isArray(question.threadHistory)) {
    next.threadHistory = question.threadHistory.map((turn) => ({
      ...turn,
      text: blankText(turn?.text),
      followUps: Array.isArray(turn?.followUps) ? turn.followUps.map((f) => ({ ...f, text: blankText(f?.text) })) : turn?.followUps,
      answerText: blankText(turn?.answerText),
    }));
  }
  // 同じファイルに写した LINE の名前(会話の名前・人の表示名)も、本文と一緒に空にする。
  if (isObject(question.conversation) && typeof question.conversation.name === 'string') {
    next.conversation = { ...question.conversation, name: null };
  }
  if (isObject(question.people)) {
    const blankName = (p) => (isObject(p) && typeof p.displayName === 'string' ? { ...p, displayName: null } : p);
    next.people = { ...question.people };
    if (isObject(question.people.requester)) next.people.requester = blankName(question.people.requester);
    for (const key of ['mentioned', 'roster']) {
      if (Array.isArray(question.people[key])) next.people[key] = question.people[key].map(blankName);
    }
  }
  return next;
}

export function register(program) {
  program.command({
    name: 'purge',
    summary: '保持を過ぎた記録の片付け(--dry-run は数えるだけ)',
    usage: 'purge [--dry-run] [--json]',
    options: { 'dry-run': { type: 'boolean' } },
    positionals: { min: 0, max: 0 },
    async run(cmd) {
      const { core } = cmd;
      const apply = cmd.options['dry-run'] !== true;
      const config = await loadCommandConfig(cmd);
      const store = core.createStore(cmd.home);
      const clock = core.createClock({ home: cmd.home, env: cmd.env });
      const nowMs = clock.nowMs();
      const nowIso = clock.iso();
      const textDays = config.retention?.messageTextDays;
      const textCutoff = Number.isInteger(textDays) ? nowMs - textDays * DAY_MS : null;
      const profileCutoff = nowMs - (config.retention?.lineProfileHours ?? 24) * HOUR_MS;
      const seenCutoffDay = new Date(nowMs - SEEN_KEEP_DAYS * DAY_MS).toISOString().slice(0, 10);

      const skipped = [];
      const safeRead = async (rel) => {
        try {
          return await store.readJson(rel);
        } catch (err) {
          if (core.reasons.isReasonError(err) && err.reason === 'store_error') {
            skipped.push(rel);
            return null;
          }
          throw err;
        }
      };
      const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

      // ---- 本文 ----
      async function purgeQuestions() {
        let count = 0;
        const due = (q) => isObject(q) && q.purgedAt === undefined && pastCutoff(q.closedAt, textCutoff);
        for (const name of await store.list('state/questions')) {
          if (!QUESTION_FILE.test(name)) continue;
          const rel = `state/questions/${name}`;
          const q = await safeRead(rel);
          if (!due(q)) continue;
          if (!apply) {
            count += 1;
            continue;
          }
          const convId = q.conversation?.id;
          if (typeof convId !== 'string' || !CONVERSATION_ID.test(convId)) continue;
          await store.withLock(`conversation-${convId}`, async () => {
            const cur = await safeRead(rel);
            if (!due(cur)) return;
            await store.writeJson(rel, blankQuestion(cur, nowIso));
            count += 1;
          });
        }
        return count;
      }

      async function purgeConsumed(dir, atField) {
        let count = 0;
        const due = (item) => isObject(item) && typeof item.text === 'string' && item.text !== '' && pastCutoff(item[atField], textCutoff);
        for (const name of await store.list(dir)) {
          if (!ITEM_FILE.test(name)) continue;
          const rel = `${dir}/${name}`;
          const item = await safeRead(rel);
          if (!due(item)) continue;
          if (apply) await store.writeJson(rel, { ...item, text: '', purgedAt: nowIso });
          count += 1;
        }
        return count;
      }

      // 相乗りは 1 つの追記のファイル。同じ番号の行は全部 空にし、錠の中で丸ごと書き直す(壊れた行はそのまま残す)。
      function piggybackDue(rows) {
        const ids = new Set();
        for (const row of latestById(rows)) {
          if (row.status === 'waiting') continue;
          if (!pastCutoff(typeof row.sentAt === 'string' ? row.sentAt : row.queuedAt, textCutoff)) continue;
          if (rows.some((r) => r.id === row.id && typeof r.text === 'string' && r.text !== '')) ids.add(row.id);
        }
        return ids;
      }

      async function purgePiggyback() {
        // 対象が無ければ錠を取らない(何も書かない回は置き場を触らない)。数えるだけの時もここまで。
        const { rows: seen } = await store.readJsonl(PIGGYBACK_FILE);
        const first = piggybackDue(seen).size;
        if (!apply || first === 0) return first;
        return store.withLock(PIGGYBACK_LOCK, async () => {
          const text = await store.readText(PIGGYBACK_FILE);
          if (text === null) return 0;
          const parsed = text.split('\n').map((line) => {
            if (line.trim() === '') return { line, row: null };
            try {
              const row = JSON.parse(line);
              return { line, row: isObject(row) ? row : null };
            } catch {
              return { line, row: null };
            }
          });
          const ids = piggybackDue(parsed.map((p) => p.row).filter(Boolean));
          if (ids.size === 0) return 0;
          const out = parsed.map(({ line, row }) => {
            if (row === null || !ids.has(row.id) || typeof row.text !== 'string' || row.text === '') return line;
            return JSON.stringify({ ...row, text: '', purgedAt: nowIso });
          });
          await store.writeText(PIGGYBACK_FILE, out.join('\n'));
          return ids.size;
        });
      }

      // ---- LINE から取った名前の控え ----
      async function purgeRosters() {
        let count = 0;
        const stale = (entry) => isObject(entry?.displayName) && pastCutoff(entry.displayName.fetchedAt, profileCutoff);
        const staleCount = (roster) => (isObject(roster?.members) ? Object.values(roster.members).filter(stale).length : 0);
        for (const name of await store.list('state/roster')) {
          const m = CONVERSATION_FILE.exec(name);
          if (!m) continue;
          const rel = `state/roster/${name}`;
          const roster = await safeRead(rel);
          if (staleCount(roster) === 0) continue;
          if (!apply) {
            count += staleCount(roster);
            continue;
          }
          await store.withLock(`roster-${m[1]}`, async () => {
            const cur = await safeRead(rel);
            const n = staleCount(cur);
            if (n === 0) return;
            const members = Object.fromEntries(
              Object.entries(cur.members).map(([id, entry]) => [id, stale(entry) ? { ...entry, displayName: null } : entry]),
            );
            await store.writeJson(rel, { ...cur, members });
            count += n;
          });
        }
        return count;
      }

      async function purgeConversationNames() {
        let count = 0;
        const stale = (c) => isObject(c) && isObject(c.name) && pastCutoff(c.name.fetchedAt, profileCutoff);
        for (const name of await store.list('state/conversations')) {
          const m = CONVERSATION_FILE.exec(name);
          if (!m) continue;
          const rel = `state/conversations/${name}`;
          if (!stale(await safeRead(rel))) continue;
          if (!apply) {
            count += 1;
            continue;
          }
          await store.withLock(`conversation-${m[1]}`, async () => {
            const cur = await safeRead(rel);
            if (!stale(cur)) return;
            await store.writeJson(rel, { ...cur, name: null });
            count += 1;
          });
        }
        return count;
      }

      // ---- 重複の控え ----
      async function purgeSeenEvents() {
        let count = 0;
        for (const name of await store.list('state/seen-events')) {
          const m = SEEN_FILE.exec(name);
          if (!m || m[1] >= seenCutoffDay) continue;
          if (apply) await store.remove(`state/seen-events/${name}`);
          count += 1;
        }
        return count;
      }

      let messageText = 0;
      if (textCutoff !== null) {
        messageText += await purgeQuestions();
        messageText += await purgeConsumed('state/answers/consumed', 'answeredAt');
        messageText += await purgeConsumed('state/outbox/consumed', 'createdAt');
        messageText += await purgePiggyback();
      }
      const lineProfile = (await purgeRosters()) + (await purgeConversationNames());
      const seenEvents = await purgeSeenEvents();
      for (const rel of skipped) cmd.stdio.stderr.write(`読めずに飛ばした: ${rel}\n`);

      const counts = { messageText, lineProfile, seenEvents };
      const lines = [
        ...(apply ? [] : ['数えるだけ']),
        `本文: ${messageText}`,
        `LINE の名前の控え: ${lineProfile}`,
        `重複の控え: ${seenEvents}`,
      ];
      return { data: { dryRun: !apply, counts }, lines };
    },
  });
}
