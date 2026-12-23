// 名簿 state/roster/<会話の ID>.json(spec/people.md §1)。
// 出どころは、グループと複数人トークの発話の話した人の ID と、人が入った出来事の ID だけ。本文は受け取らない。
// 表示名は名簿にだけ、取った時刻つきで持つ。retention.lineProfileHours を過ぎた控えは返さず、要る時に取り直す。

const USER_ID = /^U[0-9a-f]{32}$/;
const GROUP_ID = /^[CR][0-9a-f]{32}$/;
const ROSTER_FILE = /^[CR][0-9a-f]{32}\.json$/;
const NAME_MAX = 200;
const DEFAULT_PROFILE_HOURS = 24;
const FETCH_PARALLEL = 5;
const MISS_MS = 600000;
const SKEW_MS = 300000;

function unique(list) {
  return [...new Set(list)];
}

function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function createRoster(ctx) {
  for (const key of ['store', 'clock', 'schema', 'reasons']) {
    if (!ctx || !ctx[key]) throw new TypeError(`ctx.${key} が要ります`);
  }
  const { store, clock, schema, reasons } = ctx;
  // 取れなかった人は、しばらく取り直さない(同じ失敗を質問のたびに繰り返さない)。
  const misses = new Map();

  const fileOf = (conversationId) => `state/roster/${conversationId}.json`;
  const lockOf = (conversationId) => `roster-${conversationId}`;

  function diag(message, fields) {
    ctx.log?.diag?.('warn', message, fields);
  }

  function checkConversationId(conversationId) {
    if (typeof conversationId !== 'string' || !GROUP_ID.test(conversationId)) {
      reasons.fail('usage_invalid', 'conversationId');
    }
  }

  function retentionMs() {
    const hours = ctx.config?.retention?.lineProfileHours;
    return (Number.isFinite(hours) && hours >= 0 ? hours : DEFAULT_PROFILE_HOURS) * 3600000;
  }

  // 取った時刻から retention.lineProfileHours の内にある控えだけ、生きている控え。
  function isFresh(entry) {
    if (!plainObject(entry) || typeof entry.value !== 'string') return false;
    const at = Date.parse(entry.fetchedAt);
    if (!Number.isFinite(at)) return false;
    const age = clock.nowMs() - at;
    return age >= -SKEW_MS && age <= retentionMs();
  }

  function nameOf(row) {
    return isFresh(row?.displayName) ? row.displayName.value : null;
  }

  async function get(conversationId) {
    checkConversationId(conversationId);
    const rel = fileOf(conversationId);
    const doc = await store.readJson(rel);
    if (doc === null) return null;
    if (!schema.validate('roster', doc).ok || doc.conversationId !== conversationId) {
      reasons.fail('store_error', `roster_shape ${rel}`);
    }
    return doc;
  }

  // 錠の中で読み直し、change が members を書き換えた時だけ書く。返りは { changed, value }。
  async function mutate(conversationId, change) {
    checkConversationId(conversationId);
    return store.withLock(lockOf(conversationId), async () => {
      const doc = (await get(conversationId)) ?? {
        schema: 'aafc-roster/1',
        conversationId,
        members: {},
        updatedAt: clock.iso(),
      };
      const before = JSON.stringify(doc.members);
      const value = change(doc.members, clock.iso());
      const changed = JSON.stringify(doc.members) !== before;
      if (changed) {
        doc.updatedAt = clock.iso();
        await store.writeJson(fileOf(conversationId), doc);
      }
      return { changed, value };
    });
  }

  function newRow(now) {
    return { firstSeenAt: now, lastSeenAt: now, present: true, displayName: null };
  }

  // 話した人を見た。名簿に無ければ足し、居る事にして最後に見た時刻を書く。
  async function observe(conversationId, userId) {
    if (typeof userId !== 'string' || !USER_ID.test(userId)) reasons.fail('usage_invalid', 'userId');
    const result = await mutate(conversationId, (members, now) => {
      const row = members[userId];
      if (!row) {
        members[userId] = newRow(now);
        return { added: true };
      }
      row.lastSeenAt = now;
      row.present = true;
      return { added: false };
    });
    return { added: result.value.added };
  }

  // 出来事の順(spec/people.md §1)。order は { at(出来事の時刻の ms か null), eventId(出来事の番号か null) }。
  function orderOf(order) {
    const at = Number.isFinite(order?.at) ? order.at : null;
    const eventId = typeof order?.eventId === 'string' && order.eventId !== '' ? order.eventId : null;
    return { at, eventId };
  }

  // 人が入った出来事を使ってよいか。その人の出た出来事が残っている時、時刻の無い入り・出たのと同じ時刻か古い入りは使わない。
  function staleJoin(row, { at, eventId }) {
    const m = row?.membership ?? {};
    if (eventId !== null && eventId === m.joinEventId) return true;
    if (!Number.isFinite(m.leaveAt)) return false;
    return at === null || at <= m.leaveAt;
  }

  // 人が入った出来事。形の違う ID は読み飛ばす。出た出来事より古い入りは、その人の行を変えない。
  async function join(conversationId, userIds, order = null) {
    const ids = unique((Array.isArray(userIds) ? userIds : []).filter((u) => typeof u === 'string' && USER_ID.test(u)));
    if (ids.length === 0) return { changed: false, userIds: [] };
    const ev = orderOf(order);
    const result = await mutate(conversationId, (members, now) => {
      const used = [];
      for (const userId of ids) {
        const row = members[userId];
        if (staleJoin(row, ev)) continue;
        if (!row) {
          members[userId] = newRow(now);
        } else {
          row.lastSeenAt = now;
          row.present = true;
        }
        if (ev.at !== null || ev.eventId !== null) {
          members[userId].membership = { ...(members[userId].membership ?? {}), joinAt: ev.at, joinEventId: ev.eventId };
        }
        used.push(userId);
      }
      return used;
    });
    return { changed: result.changed, userIds: result.value };
  }

  // 人が出た出来事。行は残し、present だけを false に。名簿に居ない人は足さない。順によらず使う(厳しい方が残る)。
  async function left(conversationId, userIds, order = null) {
    const ids = unique((Array.isArray(userIds) ? userIds : []).filter((u) => typeof u === 'string' && USER_ID.test(u)));
    if (ids.length === 0) return { changed: false };
    const ev = orderOf(order);
    const result = await mutate(conversationId, (members) => {
      for (const userId of ids) {
        const row = members[userId];
        if (!row) continue;
        row.present = false;
        const m = row.membership ?? {};
        if (ev.at !== null && (!Number.isFinite(m.leaveAt) || ev.at >= m.leaveAt)) {
          row.membership = { ...m, leaveAt: ev.at, leaveEventId: ev.eventId };
        }
      }
    });
    return { changed: result.changed };
  }

  async function knows(conversationId) {
    checkConversationId(conversationId);
    return store.exists(fileOf(conversationId));
  }

  async function listRosters() {
    const names = (await store.list('state/roster')).filter((name) => ROSTER_FILE.test(name));
    const docs = [];
    for (const name of names) {
      const doc = await get(name.slice(0, -'.json'.length));
      if (doc) docs.push(doc);
    }
    return docs;
  }

  // その人が居る名簿の会話。
  async function conversationsOf(userId) {
    if (typeof userId !== 'string' || !USER_ID.test(userId)) return [];
    const out = [];
    for (const doc of await listRosters()) {
      const row = doc.members[userId];
      if (row) out.push({ conversationId: doc.conversationId, present: row.present === true });
    }
    return out;
  }

  // 生きている表示名の索引(一覧用)。同じ人が複数の名簿に居れば、取った時刻の新しい控え。
  async function nameIndex() {
    const best = new Map();
    for (const doc of await listRosters()) {
      for (const [userId, row] of Object.entries(doc.members)) {
        if (!isFresh(row.displayName)) continue;
        const known = best.get(userId);
        if (!known || Date.parse(row.displayName.fetchedAt) > known.at) {
          best.set(userId, { at: Date.parse(row.displayName.fetchedAt), value: row.displayName.value });
        }
      }
    }
    return new Map([...best].map(([userId, v]) => [userId, v.value]));
  }

  function profileName(profile) {
    const value = profile?.displayName;
    if (typeof value !== 'string' || value.length === 0) return null;
    return value.length > NAME_MAX ? value.slice(0, NAME_MAX) : value;
  }

  // 表示名を返す(Map: 利用者の ID → 名前か null)。控えが生きていればそれ、
  // 過ぎていれば、居る人だけ LINE の 1 人のプロフィールの口で取り直す。取れなければ null で進める。
  async function resolveNames(conversation, userIds) {
    const conversationId = conversation?.id;
    checkConversationId(conversationId);
    const doc = await get(conversationId);
    const names = new Map();
    const need = [];
    for (const userId of unique(userIds ?? [])) {
      const row = doc?.members?.[userId];
      const cached = nameOf(row);
      names.set(userId, cached);
      if (row && cached === null && row.present === true) need.push(userId);
    }
    const lineClient = ctx.parts?.lineClient ?? null;
    if (need.length === 0 || !lineClient || typeof lineClient.memberProfile !== 'function') return names;

    const nowMs = clock.nowMs();
    const due = need.filter((userId) => (misses.get(`${conversationId}/${userId}`) ?? 0) <= nowMs);
    if (due.length === 0) return names;
    const type = conversationId.startsWith('C') ? 'group' : 'room';
    const fetched = new Map();
    for (let i = 0; i < due.length; i += FETCH_PARALLEL) {
      await Promise.all(
        due.slice(i, i + FETCH_PARALLEL).map(async (userId) => {
          try {
            fetched.set(userId, profileName(await lineClient.memberProfile(type, conversationId, userId)));
          } catch (err) {
            const word = typeof err?.reason === 'string' ? err.reason : 'error';
            diag('roster name_fetch_failed', { reason: word });
            fetched.set(userId, null);
          }
        }),
      );
    }
    for (const [userId, value] of fetched) {
      if (value === null) misses.set(`${conversationId}/${userId}`, nowMs + MISS_MS);
      else misses.delete(`${conversationId}/${userId}`);
      names.set(userId, value);
    }
    // 控えに書く。取れなかった人の過ぎた控えは落とす(24 時間を越えて持たない)。
    try {
      await mutate(conversationId, (members, now) => {
        for (const [userId, value] of fetched) {
          const row = members[userId];
          if (!row) continue;
          row.displayName = value === null ? null : { value, fetchedAt: now };
        }
      });
    } catch (err) {
      if (!reasons.isReasonError(err)) throw err;
      diag('roster name_save_failed', { reason: err.reason });
    }
    return names;
  }

  // 1 人ぶんの表示名の控えを、全部の名簿から落とす。名簿の行(ID と時刻)は残す。
  async function dropNames(userId) {
    let rosters = 0;
    let dropped = 0;
    for (const conversation of await conversationsOf(userId)) {
      rosters += 1;
      const result = await mutate(conversation.conversationId, (members) => {
        const row = members[userId];
        if (row && row.displayName !== null) {
          row.displayName = null;
          return true;
        }
        return false;
      });
      if (result.value) dropped += 1;
    }
    return { rosters, dropped };
  }

  return Object.freeze({ get, observe, join, left, knows, conversationsOf, nameIndex, nameOf, resolveNames, dropNames });
}
