// 相乗りの待ち(spec/delivery.md §4・spec/state-files.md §2.8・spec/cli.md 付録 A.2 piggyback)。
// 置き場は state/piggyback.jsonl。1 行 1 JSON で、同じ番号の行は最後の行が正。
// 読んでから書く所は錠 piggyback の中で読み直す。

export const PIGGYBACK_FILE = 'state/piggyback.jsonl';
export const PIGGYBACK_LOCK = 'piggyback';
export const DEFAULT_PROMOTE_AFTER_HOURS = 24;
const TARGET = /^[UCR][0-9a-f]{32}$/;
const KINDS = new Set(['answer', 'proactive']);
const PRIORITIES = new Set(['urgent', 'normal', 'low']);
const ID_FORM = /^[qo]-[0-9]{8}-[0-9]{6}-[0-9a-f]{6}$/;

function byQueue(a, b) {
  if (a.queuedAt !== b.queuedAt) return a.queuedAt < b.queuedAt ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export function createPiggyback(ctx) {
  const R = ctx.reasons;

  async function latest() {
    const { rows } = await ctx.store.readJsonl(PIGGYBACK_FILE);
    const map = new Map();
    for (const row of rows) {
      if (typeof row.id === 'string' && row.id.length > 0) map.set(row.id, row);
    }
    return map;
  }

  function locked(fn) {
    return ctx.store.withLock(PIGGYBACK_LOCK, fn);
  }

  // 待ちに入れる。同じ番号の waiting の行が在れば、その行を新しい中身で書き直す(queuedAt は前のまま)。
  // 送った・昇格した・外した番号は入れ直さない(二重に送らない)。
  async function enqueue({ id, to, kind, text, mentions = null, priority = 'normal' } = {}) {
    if (typeof to !== 'string' || !TARGET.test(to)) R.fail('store_error', 'piggyback target form');
    if (!KINDS.has(kind)) R.fail('store_error', 'piggyback kind');
    if (!PRIORITIES.has(priority)) R.fail('store_error', 'piggyback priority');
    if (typeof text !== 'string' || text.length === 0) R.fail('store_error', 'piggyback text');
    if (id !== undefined && id !== null && !ID_FORM.test(String(id))) R.fail('store_error', 'piggyback id form');
    const rowId = id ?? ctx.clock.newId('o');
    return locked(async () => {
      const current = (await latest()).get(rowId);
      if (current && current.status !== 'waiting') return { ...current };
      const row = {
        id: rowId,
        to,
        kind,
        text,
        mentions: mentions && Object.keys(mentions).length > 0 ? mentions : null,
        priority,
        status: 'waiting',
        queuedAt: current ? current.queuedAt : ctx.clock.iso(),
        sentAt: null,
      };
      await ctx.store.appendJsonl(PIGGYBACK_FILE, row);
      return { ...row };
    });
  }

  // 宛先の waiting の行(古い順)。宛先を渡さない時は、全部の宛先の waiting。
  async function peek(to) {
    const rows = [...(await latest()).values()].filter((r) => r.status === 'waiting' && (to === undefined || to === null || r.to === to));
    return rows.sort(byQueue).map((r) => ({ ...r }));
  }

  async function mark(ids, status) {
    const list = Array.isArray(ids) ? ids : [];
    if (list.length === 0) return;
    await locked(async () => {
      const map = await latest();
      const at = ctx.clock.iso();
      for (const id of list) {
        const row = map.get(id);
        if (!row || row.status !== 'waiting') continue;
        const next = { ...row, status, sentAt: status === 'dropped' ? row.sentAt ?? null : at };
        await ctx.store.appendJsonl(PIGGYBACK_FILE, next);
        map.set(id, next);
      }
    });
  }

  async function duePromotions() {
    const hours = ctx.config?.push?.promoteAfterHours;
    const afterMs = (typeof hours === 'number' && hours >= 0 ? hours : DEFAULT_PROMOTE_AFTER_HOURS) * 3600000;
    const now = ctx.clock.nowMs();
    return (await peek()).filter((r) => r.priority === 'normal' && now - Date.parse(r.queuedAt) >= afterMs);
  }

  return Object.freeze({
    enqueue,
    peek,
    markSent: (ids) => mark(ids, 'sent'),
    markPromoted: (ids) => mark(ids, 'promoted'),
    markDropped: (ids) => mark(ids, 'dropped'),
    duePromotions,
  });
}
