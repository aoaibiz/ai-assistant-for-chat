// Push の台帳(spec/delivery.md §5・spec/cli.md 付録 A.2 ledger)。
// 置き場は state/push-ledger/<月>.json。書くのは錠 push-ledger の中で、読み直してから。
// 判定は max(used + 予約の人数, LINE の実数) + 人数 <= selfCap。上限が読めない時は送らない。

export const LEDGER_SCHEMA = 'aafc-push-ledger/1';
export const LEDGER_LOCK = 'push-ledger';
export const DEFAULT_CAP_RATIO = 0.9;
export const DEFAULT_MONTH_OFFSET_MINUTES = 540;
// これより古い予約で、この常駐が送っている途中でない物は、送れたかが分からない予約として確定する。
export const STALE_RESERVATION_MS = 5 * 60 * 1000;
const TARGET = /^[UCR][0-9a-f]{32}$/;
const KINDS = new Set(['answer', 'proactive']);
const NOTE_MAX = 200;

function two(n) {
  return String(n).padStart(2, '0');
}

export function monthKey(ms, offsetMinutes) {
  const d = new Date(ms + offsetMinutes * 60000);
  return `${d.getUTCFullYear()}-${two(d.getUTCMonth() + 1)}`;
}

export function previousMonth(month) {
  const [y, m] = month.split('-').map(Number);
  return m === 1 ? `${y - 1}-12` : `${y}-${two(m - 1)}`;
}

export function ledgerFile(month) {
  return `state/push-ledger/${month}.json`;
}

function reservedSum(doc) {
  return doc.reserved.reduce((n, r) => n + r.recipients, 0);
}

// 使った数の見積り: 台帳の数と予約と、LINE の実数の大きい方。
export function effectiveUsed(doc) {
  return Math.max(doc.used + reservedSum(doc), Number.isInteger(doc.lineUsage?.totalUsage) ? doc.lineUsage.totalUsage : 0);
}

export function capFor(doc, pushConfig = {}) {
  if (Number.isInteger(pushConfig.selfCap) && pushConfig.selfCap >= 0) return pushConfig.selfCap;
  if (doc.quota?.type === 'limited' && Number.isInteger(doc.quota.value)) {
    const ratio = typeof pushConfig.capRatio === 'number' && pushConfig.capRatio > 0 && pushConfig.capRatio <= 1 ? pushConfig.capRatio : DEFAULT_CAP_RATIO;
    return Math.floor(Math.round(doc.quota.value * ratio * 1e6) / 1e6);
  }
  return null;
}

// 判定の芯。返りは { ok, reason, remaining }。
export function judge(doc, recipients, pushConfig = {}) {
  const cap = capFor(doc, pushConfig);
  if (cap === null) return { ok: false, reason: 'push_quota_unknown', remaining: null };
  const remaining = cap - effectiveUsed(doc);
  if (effectiveUsed(doc) + recipients <= cap) return { ok: true, reason: null, remaining };
  return { ok: false, reason: 'push_cap_reached', remaining: Math.max(remaining, 0) };
}

export function createLedger(ctx) {
  const R = ctx.reasons;
  const inflight = new Set();

  function pushConfig() {
    return ctx.config?.push ?? {};
  }

  function offset() {
    const v = pushConfig().monthUtcOffsetMinutes;
    return Number.isInteger(v) ? v : DEFAULT_MONTH_OFFSET_MINUTES;
  }

  function currentMonth() {
    return monthKey(ctx.clock.nowMs(), offset());
  }

  function blank(month, carryQuota) {
    return {
      schema: LEDGER_SCHEMA,
      month,
      quota: carryQuota ? { ...carryQuota } : { type: 'unknown', value: null, fetchedAt: null },
      selfCap: null,
      used: 0,
      reserved: [],
      lineUsage: { totalUsage: null, fetchedAt: null },
      capReached: false,
      entries: [],
    };
  }

  function checkShape(doc, month) {
    const result = ctx.schema.validate('push-ledger', doc);
    if (!result.ok || doc.month !== month) R.fail('store_error', `push_ledger_invalid ${ledgerFile(month)}`);
    return doc;
  }

  // 無い月は、前の月の LINE の上限だけを引き継いだ空の台帳(上限の種類は月をまたいで同じ)。
  async function load(month) {
    const doc = await ctx.store.readJson(ledgerFile(month));
    if (doc !== null) return checkShape(doc, month);
    let carry = null;
    const prev = await ctx.store.readJson(ledgerFile(previousMonth(month)));
    if (prev !== null && ctx.schema.validate('push-ledger', prev).ok && prev.quota?.type !== 'unknown') carry = prev.quota;
    return blank(month, carry);
  }

  async function save(doc, { refused = false } = {}) {
    const cap = capFor(doc, pushConfig());
    doc.selfCap = cap;
    doc.capReached = refused || (cap !== null && effectiveUsed(doc) >= cap);
    checkShape(doc, doc.month);
    await ctx.store.writeJson(ledgerFile(doc.month), doc);
  }

  function locked(fn) {
    return ctx.store.withLock(LEDGER_LOCK, fn);
  }

  function cleanNote(note) {
    const text = typeof note === 'string' ? note.replace(/[\r\n\t]+/g, ' ') : '';
    return text.length > NOTE_MAX ? text.slice(0, NOTE_MAX) : text;
  }

  function settle(doc, reservation, note) {
    doc.reserved = doc.reserved.filter((r) => r.key !== reservation.key);
    doc.used += reservation.recipients;
    const entry = {
      at: ctx.clock.iso(),
      to: reservation.to,
      kind: reservation.kind,
      recipients: reservation.recipients,
      note: cleanNote(note),
      retryKey: reservation.key,
    };
    doc.entries.push(entry);
    return entry;
  }

  async function canPush(recipients) {
    if (!Number.isInteger(recipients) || recipients < 1) return { ok: false, reason: 'push_recipients_unknown', remaining: null };
    const doc = await load(currentMonth());
    return judge(doc, recipients, pushConfig());
  }

  async function reserve({ to, kind, recipients } = {}) {
    if (typeof to !== 'string' || !TARGET.test(to)) R.fail('store_error', 'reserve target form');
    if (!KINDS.has(kind)) R.fail('store_error', 'reserve kind');
    if (!Number.isInteger(recipients) || recipients < 1) R.fail('push_recipients_unknown', 'recipients');
    return locked(async () => {
      const doc = await load(currentMonth());
      const verdict = judge(doc, recipients, pushConfig());
      if (!verdict.ok) {
        if (verdict.reason === 'push_cap_reached' && !doc.capReached) await save(doc, { refused: true });
        R.fail(verdict.reason, verdict.remaining === null ? 'quota unknown' : `remaining ${verdict.remaining} need ${recipients}`);
      }
      const key = ctx.hmac.newRetryKey();
      doc.reserved.push({ key, at: ctx.clock.iso(), to, kind, recipients });
      await save(doc);
      inflight.add(key);
      return { key };
    });
  }

  // 予約を探す。月の区切りをまたいだ送信のため、前の月の台帳も見る。
  async function findByKey(key) {
    const month = currentMonth();
    for (const m of [month, previousMonth(month)]) {
      const doc = await ctx.store.readJson(ledgerFile(m));
      if (doc === null) continue;
      checkShape(doc, m);
      const reservation = doc.reserved.find((r) => r.key === key);
      const entry = doc.entries.find((e) => e.retryKey === key);
      if (reservation || entry) return { doc, reservation, entry };
    }
    return null;
  }

  async function commit(key, { note = '' } = {}) {
    return locked(async () => {
      const found = await findByKey(key);
      inflight.delete(key);
      if (!found) R.fail('store_error', 'reservation_missing');
      if (!found.reservation) return { ...found.entry };
      const entry = settle(found.doc, found.reservation, note);
      await save(found.doc);
      return { ...entry };
    });
  }

  async function release(key) {
    await locked(async () => {
      const found = await findByKey(key);
      inflight.delete(key);
      if (!found || !found.reservation) return;
      found.doc.reserved = found.doc.reserved.filter((r) => r.key !== key);
      await save(found.doc);
    });
  }

  // 残った予約の片付け(送れたかが分からない予約は使った側に数える)→ LINE の上限と送信数を読み、書く。
  async function reconcile() {
    await locked(async () => {
      const month = currentMonth();
      const now = ctx.clock.nowMs();
      for (const m of [previousMonth(month), month]) {
        const doc = await ctx.store.readJson(ledgerFile(m));
        if (doc === null) continue;
        checkShape(doc, m);
        const stale = doc.reserved.filter((r) => !inflight.has(r.key) && now - Date.parse(r.at) > STALE_RESERVATION_MS);
        if (stale.length === 0) continue;
        for (const r of stale) settle(doc, r, 'unconfirmed');
        await save(doc);
      }
    });
    const quota = await ctx.parts.lineClient.quota();
    const usage = await ctx.parts.lineClient.consumption();
    const fetchedAt = ctx.clock.iso();
    return locked(async () => {
      const doc = await load(currentMonth());
      doc.quota = { type: quota.type, value: quota.type === 'limited' ? quota.value : null, fetchedAt };
      doc.lineUsage = { totalUsage: usage.totalUsage, fetchedAt };
      await save(doc);
      return { quota: { ...doc.quota }, lineUsage: { ...doc.lineUsage } };
    });
  }

  async function snapshot() {
    const doc = await load(currentMonth());
    const copy = JSON.parse(JSON.stringify(doc));
    copy.selfCap = capFor(copy, pushConfig());
    copy.capReached = copy.capReached || (copy.selfCap !== null && effectiveUsed(copy) >= copy.selfCap);
    return copy;
  }

  return Object.freeze({ canPush, reserve, commit, release, reconcile, snapshot });
}
