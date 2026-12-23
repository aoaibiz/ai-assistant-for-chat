// 届け方(spec/delivery.md・spec/cli.md 付録 A.2 delivery)。
// 順は 相乗り → Reply → Push → 待ち。Push は台帳を通る 1 本の道だけ。答えが出るまで相手には何も送らない。
// 配達の記録 state/deliveries.jsonl には決まった欄だけを書き、本文を入れない。

export const MESSAGES_PER_SEND = 5;
export const TEXT_MAX = 5000;
export const PUSH_RETRIES = 3;
export const RETRY_DELAYS_MS = Object.freeze([1000, 2000, 4000]);
export const DELIVERIES_FILE = 'state/deliveries.jsonl';
const DELIVERY_FIELDS = Object.freeze(['id', 'kind', 'conversationId', 'status', 'via', 'at', 'reason', 'mergedInto', 'recipients', 'usedPeople', 'mentionCount', 'retryKey']);
// Push の再送の鍵が効く時間(spec/platform-facts.md の「再送の鍵」: 最初の要求から 24 時間)。
export const RETRY_KEY_TTL_MS = 24 * 60 * 60 * 1000;
// 配達の記録の、結果ではない行(送る前の試し・届け直し)。
const ATTEMPT_STATUSES = new Set(['sending', 'retrying']);
const OUTBOX_NAME = /^o-[0-9]{8}-[0-9]{6}-[0-9a-f]{6}\.json$/;
const CONVERSATION = /^[UCR][0-9a-f]{32}$/;
const SLOT = /^[A-Za-z0-9_]{1,20}$/;

// 届け直し中の答え(配達の記録に届け直しの行が在り、確定の行が無い答え)の数と、最古の届け直しの時刻。
const RESULT_STATUSES = new Set(['delivered', 'ready', 'failed', 'refused', 'merged']);
export function pendingRetries(rows) {
  const firstRetry = new Map();
  const settled = new Set();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (typeof row?.id !== 'string' || row.kind !== 'answer') continue;
    if (row.status === 'retrying' && !firstRetry.has(row.id)) firstRetry.set(row.id, row.at);
    else if (RESULT_STATUSES.has(row.status)) settled.add(row.id);
  }
  let count = 0;
  let oldestAt = null;
  for (const [id, at] of firstRetry) {
    if (settled.has(id)) continue;
    count += 1;
    if (typeof at === 'string' && (oldestAt === null || Date.parse(at) < Date.parse(oldestAt))) oldestAt = at;
  }
  return { count, oldestAt };
}

// ---- 本文を通数に分ける(spec/delivery.md §2)----

function isHigh(code) {
  return code >= 0xd800 && code <= 0xdbff;
}

// 上限の所で切る位置。サロゲートの組・置き場 {名前}・`{{` `}}` の間では切らない。
function cutPoint(s, max) {
  let cut = max;
  if (isHigh(s.charCodeAt(cut - 1))) cut -= 1;
  const open = s.lastIndexOf('{', cut - 1);
  if (open >= 0 && cut - open <= 21) {
    const inside = s.slice(open + 1, cut);
    const close = s.indexOf('}', open + 1);
    if (/^[A-Za-z0-9_]*$/.test(inside) && close >= cut && s[open - 1] !== '{') cut = open;
  }
  if ((s[cut - 1] === '{' && s[cut] === '{') || (s[cut - 1] === '}' && s[cut] === '}')) cut -= 1;
  return cut > 0 ? cut : max;
}

export function splitText(text, max = TEXT_MAX) {
  const s = String(text);
  if (s.length <= max) return [s];
  const tokens = [];
  s.split('\n\n').forEach((para, pi) => {
    const paraSep = pi === 0 ? '' : '\n\n';
    if (para.length <= max) {
      tokens.push({ sep: paraSep, text: para });
      return;
    }
    para.split('\n').forEach((line, li) => {
      let sep = li === 0 ? paraSep : '\n';
      let rest = line;
      while (rest.length > max) {
        const cut = cutPoint(rest, max);
        tokens.push({ sep, text: rest.slice(0, cut) });
        rest = rest.slice(cut);
        sep = '';
      }
      tokens.push({ sep, text: rest });
    });
  });
  const out = [];
  let buf = null;
  for (const t of tokens) {
    if (buf === null) buf = t.text;
    else if (buf.length + t.sep.length + t.text.length <= max) buf += t.sep + t.text;
    else {
      out.push(buf);
      buf = t.text;
    }
  }
  if (buf !== null) out.push(buf);
  return out.filter((m) => m.length > 0);
}

// 本文の置き場の名前(`{{` と `}}` は文字の波かっこ)。
export function slotNames(text) {
  const names = [];
  const s = String(text);
  let i = 0;
  while (i < s.length) {
    if (s[i] === '{') {
      if (s[i + 1] === '{') {
        i += 2;
        continue;
      }
      const j = s.indexOf('}', i + 1);
      if (j < 0) break;
      const name = s.slice(i + 1, j);
      if (SLOT.test(name) && !names.includes(name)) names.push(name);
      i = j + 1;
      continue;
    }
    i += s[i] === '}' && s[i + 1] === '}' ? 2 : 1;
  }
  return names;
}

function unescapeBraces(text) {
  return text.replace(/\{\{/g, '{').replace(/\}\}/g, '}');
}

export function conversationOfId(id) {
  const head = String(id)[0];
  const type = head === 'U' ? 'user' : head === 'C' ? 'group' : head === 'R' ? 'room' : null;
  return type && CONVERSATION.test(String(id)) ? { type, id: String(id) } : null;
}

// 先出しの範囲の検査(spec/delivery.md §6)。access は state/access.json の中身(無ければ null)。
// 返りは { ok: true, target } か { ok: false, reason }。target は送る会話 { type, id }。
export function checkProactiveScope(config, access, to) {
  const p = config?.proactive ?? {};
  const scope = p.scope ?? 'none';
  if (scope === 'none') return { ok: false, reason: 'proactive_disabled' };
  const owner = typeof access?.owner === 'string' ? access.owner : null;
  const toOwner = to === 'owner' || (owner !== null && to === owner);
  if (scope === 'owner' && !toOwner) return { ok: false, reason: 'proactive_out_of_scope' };
  if (scope === 'listed' && !toOwner && !(Array.isArray(p.conversations) && p.conversations.includes(to))) {
    return { ok: false, reason: 'proactive_out_of_scope' };
  }
  if (scope !== 'owner' && scope !== 'listed') return { ok: false, reason: 'proactive_disabled' };
  if (toOwner) {
    if (owner === null) return { ok: false, reason: 'owner_missing' };
    return { ok: true, target: { type: 'user', id: owner } };
  }
  const target = conversationOfId(to);
  const known = target && [...(access?.users ?? []), ...(access?.groups ?? []), ...(access?.rooms ?? [])].includes(target.id);
  if (!known) return { ok: false, reason: 'conversation_unknown' };
  return { ok: true, target };
}

export function createDelivery(ctx) {
  const R = ctx.reasons;
  const chains = new Map();

  const parts = () => ctx.parts;

  // 同じ鍵の仕事を 1 つずつ流す(同じ宛先へ同時に 2 本 送らない)。
  function withKey(key, fn) {
    const prev = chains.get(key) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.then(
      () => {},
      () => {},
    );
    chains.set(key, tail);
    tail.then(() => {
      if (chains.get(key) === tail) chains.delete(key);
    });
    return run;
  }

  function diag(message, fields) {
    try {
      ctx.log?.diag?.('warn', message, fields);
    } catch {
      // 記録の失敗で届けを止めない。
    }
  }

  function messagesFor(text, mentions) {
    const lc = parts().lineClient;
    const useV2 = mentions && typeof mentions === 'object' && Object.keys(mentions).length > 0;
    return splitText(text).map((chunk) => {
      if (!useV2) return lc.textMessage(chunk);
      if (slotNames(chunk).some((n) => Object.hasOwn(mentions, n))) return lc.textV2Message(chunk, mentions);
      return lc.textMessage(unescapeBraces(chunk));
    });
  }

  // 相乗りの行を、空いた枠に古い順で載せる。メンションの無い行どうしは 1 通にまとめる。
  function pack(rows, free) {
    const lc = parts().lineClient;
    const messages = [];
    const ids = [];
    let buf = null;
    const used = () => messages.length + (buf === null ? 0 : 1);
    for (const row of rows) {
      const plain = !(row.mentions && Object.keys(row.mentions).length > 0) && row.text.length <= TEXT_MAX;
      if (plain) {
        if (buf !== null && buf.length + 2 + row.text.length <= TEXT_MAX) {
          buf += `\n\n${row.text}`;
          ids.push(row.id);
          continue;
        }
        if (used() + 1 > free) break;
        if (buf !== null) messages.push(lc.textMessage(buf));
        buf = row.text;
        ids.push(row.id);
        continue;
      }
      const own = messagesFor(row.text, row.mentions);
      if (used() + own.length > free) break;
      if (buf !== null) {
        messages.push(lc.textMessage(buf));
        buf = null;
      }
      messages.push(...own);
      ids.push(row.id);
    }
    if (buf !== null) messages.push(lc.textMessage(buf));
    return { messages, ids };
  }

  async function record(row) {
    const full = {
      id: row.id,
      kind: row.kind,
      conversationId: row.conversationId,
      status: row.status,
      via: row.via ?? null,
      at: ctx.clock.iso(),
      reason: row.reason ?? null,
      mergedInto: row.mergedInto ?? null,
      recipients: Number.isInteger(row.recipients) ? row.recipients : null,
      usedPeople: Array.isArray(row.usedPeople) ? row.usedPeople.filter((u) => typeof u === 'string') : [],
      mentionCount: Number.isInteger(row.mentionCount) ? row.mentionCount : 0,
      retryKey: typeof row.retryKey === 'string' ? row.retryKey : null,
    };
    const out = {};
    for (const key of DELIVERY_FIELDS) out[key] = full[key];
    await ctx.store.appendJsonl(DELIVERIES_FILE, out);
    return out;
  }

  // 結果の最後の行(送る前の試しの行と届け直しの行は数えない)と、送る前の試しの行の並び。
  async function historyOf(id) {
    const { rows } = await ctx.store.readJsonl(DELIVERIES_FILE);
    let last = null;
    const attempts = [];
    for (const row of rows) {
      if (row.id !== id) continue;
      if (row.status === 'sending') attempts.push(row);
      else if (!ATTEMPT_STATUSES.has(row.status)) last = row;
    }
    return { last, attempts };
  }

  async function lastDelivery(id) {
    return (await historyOf(id)).last;
  }

  // 届け直しの送り方を決める(spec/delivery.md §3)。
  // 「送ったかが分からない試し」(送る前の行の後に結果の行が無い)が在る時、別の名乗り(Reply の後の Push・新しい再送の鍵)で
  // 送るのは 1 回 まで(重なりは多くて 1 回)。Push は、最後の Push の試しの鍵を、その鍵の最初の試しから 24 時間 の内なら使い回す。
  function planRetry(attempts) {
    const now = ctx.clock.nowMs();
    const lastPush = attempts.filter((a) => a.via === 'push' && typeof a.retryKey === 'string').at(-1) ?? null;
    let pushKey = null;
    if (lastPush) {
      const first = attempts.find((a) => a.retryKey === lastPush.retryKey);
      if (now - Date.parse(first.at) <= RETRY_KEY_TTL_MS) pushKey = lastPush.retryKey;
    }
    const unconfirmedReply = attempts.some((a) => a.via === 'reply');
    const resent = attempts.some((a) => a.reason === 'delivery_unconfirmed');
    // 次に Push を新しい鍵で送る事が、重なりの起こり得る送り直しになるか。
    const newPushIsResend = pushKey === null && (lastPush !== null || unconfirmedReply);
    return { pushKey, skipReply: attempts.length > 0, newPushIsResend, resendBudgetLeft: !resent };
  }

  // 許可リストは access の部品の口(list)から読む(ほかの部品のファイルの形に結ばれない)。
  async function readAccess() {
    try {
      return await ctx.parts.access.list();
    } catch {
      return null;
    }
  }

  function eventTimeMs(event, question) {
    if (event && Number.isFinite(event.timestamp)) return event.timestamp;
    const t = Date.parse(question?.eventTimestamp ?? '');
    return Number.isFinite(t) ? t : null;
  }

  function windowMs() {
    const v = ctx.config?.delivery?.replyWindowMs;
    return Number.isInteger(v) && v >= 0 ? v : 55000;
  }

  function isTransient(err) {
    return err?.reason === 'line_api_error' && (err.status === null || err.status === undefined || err.status >= 500);
  }

  // Reply を 1 回。相乗りを載せた本文が断られたら、答えだけでもう 1 回。
  async function tryReply(replyToken, own, packed) {
    const lc = parts().lineClient;
    const attempts = packed.ids.length > 0 ? [[...own, ...packed.messages], own] : [own];
    let reason = 'reply_rejected';
    for (let i = 0; i < attempts.length; i += 1) {
      try {
        await lc.reply(replyToken, attempts[i]);
        return { delivered: true, includedIds: i === 0 ? packed.ids : [], reason: null };
      } catch (err) {
        reason = err?.reason === 'reply_rejected' ? 'reply_rejected' : 'line_api_error';
        if (reason !== 'reply_rejected') break;
      }
    }
    return { delivered: false, includedIds: [], reason };
  }

  async function recipientsOf(conv) {
    if (conv.type === 'user') return 1;
    try {
      const n = await parts().lineClient.memberCount(conv.type, conv.id);
      return Number.isInteger(n) && n >= 1 ? n : null;
    } catch {
      return null;
    }
  }

  // Push を 1 本: 予約 → 再送の鍵つきで送る → 確定。5xx と時間切れは同じ鍵でやり直す。
  // reuseKey: 前の試しの鍵(予約し直さない)。beforeSend(key): 送る前に試しの行を書く(投げたら送らない)。
  async function pushOnce(to, kind, recipients, messages, { reuseKey = null, beforeSend = null } = {}) {
    const { ledger, lineClient } = parts();
    let key = reuseKey;
    if (key === null) {
      try {
        ({ key } = await ledger.reserve({ to, kind, recipients }));
      } catch (err) {
        return { delivered: false, reason: err?.reason ?? 'push_quota_unknown', code: 'ledger' };
      }
    }
    if (beforeSend) {
      try {
        await beforeSend(key);
      } catch (err) {
        if (reuseKey === null) await ledger.release(key).catch(() => {});
        throw err;
      }
    }
    for (let attempt = 0; ; attempt += 1) {
      let result = null;
      let failure = null;
      try {
        result = await lineClient.push(to, messages, key);
      } catch (err) {
        failure = err;
      }
      if (result) {
        try {
          await ledger.commit(key, { note: result.accepted ? 'accepted' : 'sent' });
        } catch (err) {
          diag('push ledger commit failed', { reason: err?.reason ?? 'error' });
        }
        return { delivered: true, reason: null, accepted: result.accepted === true };
      }
      if (failure?.reason === 'token_issue_failed' && attempt === 0) {
        await ledger.release(key);
        return { delivered: false, reason: 'token_issue_failed', code: 'token' };
      }
      const transient = isTransient(failure) || failure?.reason === 'token_issue_failed';
      if (transient && attempt < PUSH_RETRIES) {
        await ctx.clock.sleep(RETRY_DELAYS_MS[attempt] ?? RETRY_DELAYS_MS.at(-1));
        continue;
      }
      if (transient) {
        await ledger.commit(key, { note: 'unconfirmed' }).catch(() => {});
        return { delivered: false, reason: 'push_failed', code: 'unknown' };
      }
      await ledger.release(key);
      return { delivered: false, reason: 'push_failed', code: 'client' };
    }
  }

  async function recordPiggybacked(rows, ids) {
    if (ids.length === 0) return;
    await parts().piggyback.markSent(ids);
    for (const id of ids) {
      const row = rows.find((r) => r.id === id);
      if (!row) continue;
      await record({ id, kind: row.kind, conversationId: row.to, status: 'delivered', via: 'piggyback', mentionCount: row.mentions ? Object.keys(row.mentions).length : 0 });
    }
  }

  // ---- 答え ----

  async function deliverAnswer({ event = null, question = null, answer } = {}) {
    const id = answer?.id ?? question?.id;
    if (typeof id !== 'string') return { status: 'failed', via: null, reason: 'answer_invalid' };
    return withKey(`answer:${id}`, async () => {
      const conv = conversationOfId(question?.conversation?.id ?? '');
      const mentions = answer?.mentions && Object.keys(answer.mentions).length > 0 ? answer.mentions : null;
      const base = {
        id,
        kind: 'answer',
        conversationId: conv?.id ?? null,
        usedPeople: answer?.usedPeople,
        mentionCount: mentions ? Object.keys(mentions).length : 0,
      };
      const { last: prior, attempts } = await historyOf(id);
      if (prior && prior.status !== 'waiting') return { status: prior.status, via: prior.via ?? null, reason: prior.reason ?? null };
      const plan = planRetry(attempts);
      if (!conv || typeof answer?.text !== 'string' || answer.text.length === 0) {
        await record({ ...base, status: 'failed', reason: 'answer_invalid' });
        return { status: 'failed', via: null, reason: 'answer_invalid' };
      }
      const own = messagesFor(answer.text, mentions);
      if (own.length > MESSAGES_PER_SEND) {
        await record({ ...base, status: 'failed', reason: 'answer_too_long' });
        return { status: 'failed', via: null, reason: 'answer_too_long' };
      }
      return withKey(`to:${conv.id}`, async () => {
        const rows = (await parts().piggyback.peek(conv.id)).filter((r) => r.id !== id);
        const packed = pack(rows, MESSAGES_PER_SEND - own.length);
        let reason = null;
        const replyToken = typeof event?.replyToken === 'string' && event.replyToken.length > 0 ? event.replyToken : null;
        // 前に試した答えは Reply をしない(Reply の token は 1 回 限りで、前の Reply が届いたかを照らせない)。
        if (replyToken && !plan.skipReply) {
          const t = eventTimeMs(event, question);
          if (t !== null && ctx.clock.nowMs() - t <= windowMs()) {
            await record({ ...base, status: 'sending', via: 'reply' });
            const r = await tryReply(replyToken, own, packed);
            if (r.delivered) {
              await record({ ...base, status: 'delivered', via: 'reply' });
              await recordPiggybacked(rows, r.includedIds);
              return { status: 'delivered', via: 'reply', reason: null };
            }
            reason = r.reason;
          } else {
            reason = 'reply_window_passed';
          }
        }
        const recipients = await recipientsOf(conv);
        if (recipients === null) {
          reason = 'push_recipients_unknown';
        } else {
          if (plan.newPushIsResend && !plan.resendBudgetLeft) {
            // 送ったかが分からない試しの後の送り直しを、既に 1 回 使った。もう 1 回 別の名乗りでは送らない。
            R.fail('delivery_unconfirmed', 'resend budget used');
          }
          const sending = (key) => record({ ...base, status: 'sending', via: 'push', retryKey: key, reason: plan.newPushIsResend ? 'delivery_unconfirmed' : null });
          // 使い回す鍵の Push は、前と同じ本文(相乗りを載せない答えだけ)で送る。
          let included = plan.pushKey === null ? packed.ids : [];
          const first = plan.pushKey === null ? [...own, ...packed.messages] : own;
          let p = await pushOnce(conv.id, 'answer', recipients, first, { reuseKey: plan.pushKey, beforeSend: sending });
          if (!p.delivered && p.code === 'client' && included.length > 0) {
            included = [];
            p = await pushOnce(conv.id, 'answer', recipients, own, { beforeSend: sending });
          }
          if (p.delivered) {
            await record({ ...base, status: 'delivered', via: 'push', recipients });
            await recordPiggybacked(rows, included);
            return { status: 'delivered', via: 'push', reason: null };
          }
          reason = p.reason;
        }
        await parts().piggyback.enqueue({ id, to: conv.id, kind: 'answer', text: answer.text, mentions, priority: 'normal' });
        await record({ ...base, status: 'ready', reason });
        return { status: 'ready', via: null, reason };
      });
    });
  }

  // Reply だけを 1 回(Push に回さない)。
  async function replyOnce({ event = null, text } = {}) {
    if (typeof text !== 'string' || text.length === 0) return { delivered: false, reason: 'answer_invalid' };
    const chunks = splitText(text);
    if (chunks.length > MESSAGES_PER_SEND) return { delivered: false, reason: 'answer_too_long' };
    const replyToken = typeof event?.replyToken === 'string' && event.replyToken.length > 0 ? event.replyToken : null;
    const t = eventTimeMs(event, null);
    if (!replyToken || t === null || ctx.clock.nowMs() - t > windowMs()) return { delivered: false, reason: 'reply_window_passed' };
    try {
      await parts().lineClient.reply(replyToken, chunks.map((c) => parts().lineClient.textMessage(c)));
      return { delivered: true, reason: null };
    } catch (err) {
      return { delivered: false, reason: err?.reason === 'reply_rejected' ? 'reply_rejected' : 'line_api_error' };
    }
  }

  // ---- 先出し ----

  async function sendProactive(item) {
    const id = item?.id;
    if (typeof id !== 'string') return { status: 'refused', via: null, reason: 'answer_invalid' };
    return withKey(`outbox:${id}`, async () => {
      const prior = await lastDelivery(id);
      if (prior) return { status: prior.status, via: prior.via ?? null, reason: prior.reason ?? null };
      const mentions = item.mentions && Object.keys(item.mentions).length > 0 ? item.mentions : null;
      const base = { id, kind: 'proactive', usedPeople: item.usedPeople, mentionCount: mentions ? Object.keys(mentions).length : 0 };
      let conv = null;
      if (item.to === 'owner') {
        const access = await readAccess();
        if (typeof access?.owner === 'string') conv = { type: 'user', id: access.owner };
      } else {
        conv = conversationOfId(item.to);
      }
      if (!conv) {
        const reason = item.to === 'owner' ? 'owner_missing' : 'proactive_out_of_scope';
        await record({ ...base, conversationId: null, status: 'refused', reason });
        return { status: 'refused', via: null, reason };
      }
      base.conversationId = conv.id;
      const priority = ['urgent', 'normal', 'low'].includes(item.priority) ? item.priority : 'normal';
      const own = typeof item.text === 'string' && item.text.length > 0 ? messagesFor(item.text, mentions) : [];
      if (own.length === 0 || own.length > MESSAGES_PER_SEND) {
        const reason = own.length === 0 ? 'answer_invalid' : 'answer_too_long';
        await record({ ...base, status: 'refused', reason });
        return { status: 'refused', via: null, reason };
      }
      if (priority === 'urgent') {
        const sent = await withKey(`to:${conv.id}`, async () => {
          const rows = (await parts().piggyback.peek(conv.id)).filter((r) => r.id !== id);
          const packed = pack(rows, MESSAGES_PER_SEND - own.length);
          const recipients = await recipientsOf(conv);
          if (recipients === null) return { delivered: false, reason: 'push_recipients_unknown' };
          let included = packed.ids;
          let p = await pushOnce(conv.id, 'proactive', recipients, [...own, ...packed.messages]);
          if (!p.delivered && p.code === 'client' && included.length > 0) {
            included = [];
            p = await pushOnce(conv.id, 'proactive', recipients, own);
          }
          if (!p.delivered) return { delivered: false, reason: p.reason };
          await record({ ...base, status: 'delivered', via: 'push', recipients });
          await recordPiggybacked(rows, included);
          return { delivered: true };
        });
        if (sent.delivered) return { status: 'delivered', via: 'push', reason: null };
        await parts().piggyback.enqueue({ id, to: conv.id, kind: 'proactive', text: item.text, mentions, priority });
        await record({ ...base, status: 'waiting', reason: sent.reason });
        return { status: 'waiting', via: null, reason: sent.reason };
      }
      await parts().piggyback.enqueue({ id, to: conv.id, kind: 'proactive', text: item.text, mentions, priority });
      await record({ ...base, status: 'waiting' });
      return { status: 'waiting', via: null, reason: null };
    });
  }

  // 取り込みの時の検査。返りは { ok: true } か { ok: false, reason, detail }。
  async function acceptOutbox(item, id) {
    const shape = ctx.schema.validate('outbox-item', item);
    // 空の本文(根の anyOf)は下の text_empty で断る。
    const errors = shape.errors.filter((e) => !(e.path === '' && e.rule === 'anyOf' && typeof item?.text === 'string'));
    if (errors.length > 0) {
      const e = errors[0];
      return { ok: false, reason: 'answer_invalid', detail: `${e.path || '(根)'} ${e.rule}` };
    }
    if (item.id !== id) return { ok: false, reason: 'answer_invalid', detail: 'id file_name' };
    // 片付けた後の形(本文が空・purgedAt つき)は、送る頼みとして受けない。
    if (item.text.trim() === '') return { ok: false, reason: 'answer_invalid', detail: 'text_empty' };
    const access = await readAccess();
    const scope = checkProactiveScope(ctx.config, access, item.to);
    if (!scope.ok) return { ok: false, reason: scope.reason, detail: 'to' };
    if (splitText(item.text).length > MESSAGES_PER_SEND) return { ok: false, reason: 'answer_too_long', detail: 'text' };
    const mentions = item.mentions && Object.keys(item.mentions).length > 0 ? item.mentions : null;
    if (mentions) {
      if (ctx.config?.proactive?.mentions !== 'roster') return { ok: false, reason: 'mention_out_of_scope', detail: 'proactive.mentions' };
      try {
        await parts().people.validateMentions({ conversation: scope.target, text: item.text, mentions, scope: 'proactive', requesterUserId: null });
      } catch (err) {
        const reason = typeof err?.reason === 'string' && R.isReason(err.reason) ? err.reason : 'answer_invalid';
        return { ok: false, reason, detail: 'mentions' };
      }
    }
    return { ok: true, target: scope.target };
  }

  async function importOutbox() {
    let count = 0;
    const names = (await ctx.store.list('state/outbox')).filter((n) => OUTBOX_NAME.test(n));
    for (const name of names) {
      const rel = `state/outbox/${name}`;
      const id = name.slice(0, -'.json'.length);
      let item = null;
      try {
        item = await ctx.store.readJson(rel);
      } catch {
        item = null;
      }
      if (item === null) continue;
      const prior = await lastDelivery(id);
      if (!prior) {
        const check = await acceptOutbox(item, id);
        if (!check.ok) {
          await ctx.store.writeJson(`state/rejections/${id}.json`, { schema: 'aafc-rejection/1', id, kind: 'outbox', reason: check.reason, detail: check.detail ?? null, at: ctx.clock.iso() });
          await record({ id, kind: 'proactive', conversationId: conversationOfId(item?.to ?? '')?.id ?? null, status: 'refused', reason: check.reason, usedPeople: item?.usedPeople });
        } else {
          await sendProactive(item);
        }
      }
      await ctx.store.move(rel, `state/outbox/consumed/${name}`);
      count += 1;
    }
    return count;
  }

  // 昇格: 期限を過ぎた normal と、上限で待った urgent を、宛先ごとに 1 本の Push へ。上限の外は待ちのまま。
  async function promote() {
    const { piggyback, ledger } = parts();
    const due = await piggyback.duePromotions();
    const urgent = (await piggyback.peek()).filter((r) => r.priority === 'urgent');
    const byTo = new Map();
    for (const row of [...urgent, ...due]) {
      if (!byTo.has(row.to)) byTo.set(row.to, []);
      if (!byTo.get(row.to).some((r) => r.id === row.id)) byTo.get(row.to).push(row);
    }
    let promoted = 0;
    for (const [to, rows] of byTo) {
      const conv = conversationOfId(to);
      if (!conv) continue;
      const check = await ledger.canPush(1);
      if (!check.ok) continue;
      promoted += await withKey(`to:${to}`, async () => {
        const still = new Set((await piggyback.peek(to)).map((r) => r.id));
        const live = rows.filter((r) => still.has(r.id));
        if (live.length === 0) return 0;
        const recipients = await recipientsOf(conv);
        if (recipients === null) return 0;
        const sendRows = async (list) => {
          const packed = pack(list, MESSAGES_PER_SEND);
          if (packed.ids.length === 0) return { sent: 0, client: false };
          const p = await pushOnce(to, list[0].kind, recipients, packed.messages);
          if (!p.delivered) return { sent: 0, client: p.code === 'client' };
          await piggyback.markPromoted(packed.ids);
          for (const rid of packed.ids) {
            const row = list.find((r) => r.id === rid);
            await record({ id: rid, kind: row.kind, conversationId: to, status: 'delivered', via: 'push', recipients, mentionCount: row.mentions ? Object.keys(row.mentions).length : 0 });
          }
          return { sent: packed.ids.length, client: false };
        };
        const first = await sendRows(live);
        if (first.sent > 0 || !first.client) return first.sent;
        if (live.length === 1) {
          await piggyback.markDropped([live[0].id]);
          await record({ id: live[0].id, kind: live[0].kind, conversationId: to, status: 'failed', reason: 'push_failed' });
          return 0;
        }
        let n = 0;
        for (const row of live) {
          const one = await sendRows([row]);
          n += one.sent;
          if (one.client) {
            await piggyback.markDropped([row.id]);
            await record({ id: row.id, kind: row.kind, conversationId: to, status: 'failed', reason: 'push_failed' });
          }
        }
        return n;
      });
    }
    return promoted;
  }

  // 同じ宛先・同じ優先度の、メンションの無い waiting を 1 行にまとめる(前の行は dropped)。
  async function mergeWaiting() {
    const { piggyback } = parts();
    const all = await piggyback.peek();
    const groups = new Map();
    for (const row of all) {
      if (row.mentions && Object.keys(row.mentions).length > 0) continue;
      const k = `${row.to} ${row.priority}`;
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(row);
    }
    let merged = 0;
    for (const rows of groups.values()) {
      if (rows.length < 2) continue;
      merged += await withKey(`to:${rows[0].to}`, async () => {
        let n = 0;
        let survivor = null;
        let text = '';
        let absorbed = [];
        const flush = async () => {
          if (survivor && absorbed.length > 0) {
            await piggyback.enqueue({ id: survivor.id, to: survivor.to, kind: survivor.kind, text, mentions: null, priority: survivor.priority });
            await piggyback.markDropped(absorbed.map((r) => r.id));
            for (const row of absorbed) {
              await record({ id: row.id, kind: row.kind, conversationId: row.to, status: 'merged', mergedInto: survivor.id });
            }
            n += absorbed.length;
          }
        };
        for (const row of rows) {
          if (survivor && text.length + 2 + row.text.length <= TEXT_MAX) {
            text += `\n\n${row.text}`;
            absorbed.push(row);
            continue;
          }
          await flush();
          survivor = row;
          text = row.text;
          absorbed = [];
        }
        await flush();
        return n;
      });
    }
    return merged;
  }

  async function maybeReconcile() {
    const { ledger } = parts();
    const snap = await ledger.snapshot();
    const minutes = ctx.config?.push?.reconcileMinutes;
    const everyMs = (typeof minutes === 'number' && minutes > 0 ? minutes : 60) * 60000;
    const last = snap.lineUsage?.fetchedAt ? Date.parse(snap.lineUsage.fetchedAt) : null;
    if (last !== null && ctx.clock.nowMs() - last < everyMs) return 0;
    await ledger.reconcile();
    return 1;
  }

  // 保持の日数を過ぎた相乗りの本文の数(消すのは purge の命令だけ)。
  async function countExpired() {
    const days = ctx.config?.retention?.messageTextDays;
    if (!Number.isInteger(days) || days < 0) return 0;
    const { rows } = await ctx.store.readJsonl('state/piggyback.jsonl');
    const latest = new Map();
    for (const row of rows) if (typeof row.id === 'string') latest.set(row.id, row);
    const limit = ctx.clock.nowMs() - days * 86400000;
    let n = 0;
    for (const row of latest.values()) {
      if (row.status !== 'waiting' && typeof row.text === 'string' && row.text.length > 0 && Date.parse(row.queuedAt) < limit) n += 1;
    }
    return n;
  }

  async function sweep() {
    const counts = { imported: 0, promoted: 0, merged: 0, reconciled: 0, marked: 0 };
    const steps = [
      ['imported', importOutbox],
      ['promoted', promote],
      ['merged', mergeWaiting],
      ['reconciled', maybeReconcile],
      ['marked', countExpired],
    ];
    for (const [name, step] of steps) {
      try {
        counts[name] = await step();
      } catch (err) {
        diag('sweep step failed', { step: name, reason: err?.reason ?? 'error' });
      }
    }
    return counts;
  }

  return Object.freeze({ deliverAnswer, replyOnce, sendProactive, sweep, splitText: (text) => splitText(text) });
}
