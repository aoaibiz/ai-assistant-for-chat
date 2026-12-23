// 人物文脈の部品(spec/people.md)。人の記録 state/people/<利用者の ID>.json・質問に入れる人の欄・
// メンション付きの発言の検査・人の記録を作る手番。名簿(state/roster/)は roster.mjs が持つ。
import { createRoster } from './roster.mjs';

const USER_ID = /^U[0-9a-f]{32}$/;
const CONVERSATION_ID = /^[UCR][0-9a-f]{32}$/;
const SLOT_NAME = /^[A-Za-z0-9_]{1,20}$/;
const PER_CONVERSATION = /^perConversation\.([UCR][0-9a-f]{32})$/;
const SOURCES = Object.freeze(['provider', 'owner-said', 'self-said']);
const DISTANCES = Object.freeze(['close', 'neutral', 'formal']);
const TEXT_LIMITS = Object.freeze({ addressAs: 100, relationToOwner: 200, role: 200 });
const NOTE_MAX = 500;
const MENTION_LIMIT = 20;
const REPLY_SCOPES = Object.freeze(['roster', 'requester-only', 'none']);
const DEFAULT_ROSTER_CAP = 20;
const DEFAULT_NOTES_CAP = 20;

function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function unique(list) {
  return [...new Set(list)];
}

function countOr(value, fallback) {
  return Number.isInteger(value) && value >= 0 ? value : fallback;
}

function conversationFromSource(source) {
  if (!plainObject(source)) return null;
  if (source.type === 'group' && /^C[0-9a-f]{32}$/.test(String(source.groupId))) return { type: 'group', id: source.groupId };
  if (source.type === 'room' && /^R[0-9a-f]{32}$/.test(String(source.roomId))) return { type: 'room', id: source.roomId };
  if (source.type === 'user' && USER_ID.test(String(source.userId))) return { type: 'user', id: source.userId };
  return null;
}

// 名簿に足せる会話(グループか複数人トーク)。ID の頭と種類が合う物だけ。
function rosterConversation(conversation) {
  if (!plainObject(conversation)) return null;
  const { type, id } = conversation;
  if (type === 'group' && /^C[0-9a-f]{32}$/.test(String(id))) return { type, id };
  if (type === 'room' && /^R[0-9a-f]{32}$/.test(String(id))) return { type, id };
  return null;
}

// 本文の置き場 {名前} を順に取り出す。波かっこを 2 つ重ねた所は文字。形の違う波かっこは null。
export function parseSlots(text) {
  const slots = [];
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '{') {
      if (text[i + 1] === '{') {
        i += 2;
        continue;
      }
      const close = text.indexOf('}', i + 1);
      if (close === -1) return null;
      const name = text.slice(i + 1, close);
      if (!SLOT_NAME.test(name)) return null;
      slots.push(name);
      i = close + 1;
    } else if (c === '}') {
      if (text[i + 1] !== '}') return null;
      i += 2;
    } else {
      i += 1;
    }
  }
  return slots;
}

export function createPeople(ctx) {
  for (const key of ['store', 'clock', 'config', 'schema', 'reasons']) {
    if (!ctx || !ctx[key]) throw new TypeError(`ctx.${key} が要ります`);
  }
  const { store, clock, schema, reasons } = ctx;
  const roster = ctx.roster ?? createRoster(ctx);
  let botUserId = null;

  // ほかの部品は、返した関数の中でだけ読む(工場の中では ctx.parts を読まない)。
  const part = (name) => ctx.parts?.[name] ?? null;
  const fail = (word, detail) => reasons.fail(word, detail);
  const personFile = (userId) => `state/people/${userId}.json`;
  const personLock = (userId) => `people-${userId}`;
  const rosterCap = () => countOr(ctx.config.people?.rosterCap, DEFAULT_ROSTER_CAP);
  const notesCap = () => countOr(ctx.config.people?.notesCap, DEFAULT_NOTES_CAP);

  function diag(message, fields) {
    ctx.log?.diag?.('warn', message, fields);
  }

  // 読めない時に質問の道を止めない所だけで使う。理由の語の失敗は、記録して fallback で進む。
  async function guard(fn, fallback, label) {
    try {
      return await fn();
    } catch (err) {
      if (!reasons.isReasonError(err)) throw err;
      diag(`people ${label}`, { reason: err.reason });
      return fallback;
    }
  }

  async function readPerson(userId) {
    const rel = personFile(userId);
    const doc = await store.readJson(rel);
    if (doc === null) return null;
    if (!schema.validate('person', doc).ok || doc.userId !== userId) fail('store_error', `person_shape ${rel}`);
    return doc;
  }

  // seen の記録は機械が作る(ID と状態だけ)。在れば何も変えない。
  async function ensureSeen(userId) {
    return store.withLock(personLock(userId), async () => {
      if ((await readPerson(userId)) !== null) return false;
      await store.writeJson(personFile(userId), {
        schema: 'aafc-person/1',
        userId,
        status: 'seen',
        updatedAt: clock.iso(),
        rev: 1,
      });
      return true;
    });
  }

  // ---- 観測 ----

  function degraded(err) {
    if (!reasons.isReasonError(err)) throw err;
    diag('people observe_failed', { reason: err.reason });
    return err.reason;
  }

  async function observe(conversation, userId) {
    if (plainObject(conversation) && conversation.type === 'user') return { added: false };
    const target = rosterConversation(conversation);
    if (!target || typeof userId !== 'string' || !USER_ID.test(userId)) return { added: false, reason: 'usage_invalid' };
    let added = false;
    try {
      ({ added } = await roster.observe(target.id, userId));
      await ensureSeen(userId);
      return { added };
    } catch (err) {
      return { added, reason: degraded(err) };
    }
  }

  // order は出来事の { at, eventId }(出た出来事より古い入りは名簿を戻さない。spec/people.md §1)。
  async function memberJoined(conversation, userIds, order) {
    const target = rosterConversation(conversation);
    if (!target) return { changed: false, reason: 'usage_invalid' };
    let changed = false;
    try {
      const result = await roster.join(target.id, userIds, order ?? null);
      changed = result.changed;
      for (const userId of result.userIds) await ensureSeen(userId);
      return { changed };
    } catch (err) {
      return { changed, reason: degraded(err) };
    }
  }

  async function memberLeft(conversation, userIds, order) {
    const target = rosterConversation(conversation);
    if (!target) return { changed: false, reason: 'usage_invalid' };
    try {
      return await roster.left(target.id, userIds, order ?? null);
    } catch (err) {
      return { changed: false, reason: degraded(err) };
    }
  }

  // ---- 質問へ入れる人の欄 ----

  async function resolveBotUserId() {
    if (botUserId) return botUserId;
    const lineClient = part('lineClient');
    if (!lineClient || typeof lineClient.botInfo !== 'function') return null;
    try {
      const info = await lineClient.botInfo();
      if (typeof info?.userId === 'string') botUserId = info.userId;
    } catch (err) {
      diag('people bot_info_failed', { reason: typeof err?.reason === 'string' ? err.reason : 'error' });
    }
    return botUserId;
  }

  // 発話の中でメンションされた人(bot を除く)。isSelf の欄が 1 つも無い形の時は、bot の情報の ID と比べる。
  async function mentionedUserIds(event) {
    const mentionees = event?.message?.mention?.mentionees;
    if (!Array.isArray(mentionees)) return [];
    const users = mentionees.filter((m) => plainObject(m) && m.type === 'user' && typeof m.userId === 'string' && USER_ID.test(m.userId));
    const hasIsSelf = mentionees.some((m) => plainObject(m) && Object.hasOwn(m, 'isSelf'));
    let ids;
    if (hasIsSelf) {
      ids = users.filter((m) => m.isSelf !== true).map((m) => m.userId);
    } else {
      const bot = users.length > 0 ? await resolveBotUserId() : null;
      ids = users.filter((m) => m.userId !== bot).map((m) => m.userId);
    }
    return unique(ids).slice(0, MENTION_LIMIT);
  }

  function recordView(record, conversationId) {
    return {
      addressAs: record.addressAs ?? null,
      relationToOwner: record.relationToOwner ?? null,
      role: record.role ?? null,
      distance: record.distance ?? null,
      notes: [...(record.notes ?? [])],
      conversationNotes: [...(record.perConversation?.[conversationId]?.notes ?? [])],
    };
  }

  async function isOwner(userId) {
    const access = part('access');
    if (!access || typeof access.isOwner !== 'function') return false;
    return (await access.isOwner(userId)) === true;
  }

  function byRecent(a, b) {
    const diff = Date.parse(b[1].lastSeenAt) - Date.parse(a[1].lastSeenAt);
    if (diff !== 0 && Number.isFinite(diff)) return diff;
    return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;
  }

  async function blockFor(event) {
    const source = event?.source;
    const conversation = conversationFromSource(source);
    const inGroup = conversation !== null && conversation.type !== 'user';
    const requesterId = typeof source?.userId === 'string' && USER_ID.test(source.userId) ? source.userId : null;
    const mentionedIds = await mentionedUserIds(event);

    const doc = inGroup ? await guard(() => roster.get(conversation.id), null, 'roster_read_failed') : null;
    const members = doc?.members ?? {};
    const shown = new Set([requesterId, ...mentionedIds].filter(Boolean));
    const otherIds = Object.entries(members)
      .filter(([userId]) => !shown.has(userId))
      .sort(byRecent)
      .slice(0, rosterCap())
      .map(([userId]) => userId);
    const ids = unique([requesterId, ...mentionedIds, ...otherIds].filter(Boolean));

    const names = inGroup ? await guard(() => roster.resolveNames(conversation, ids), new Map(), 'name_resolve_failed') : new Map();
    const records = new Map();
    await Promise.all(
      ids.map(async (userId) => {
        records.set(userId, await guard(() => readPerson(userId), null, 'person_read_failed'));
      }),
    );

    const conversationId = conversation?.id ?? null;
    async function fullEntry(userId) {
      const record = records.get(userId) ?? null;
      return {
        userId,
        displayName: names.get(userId) ?? null,
        isOwner: await isOwner(userId),
        mentionable: members[userId]?.present === true,
        recordStatus: record ? record.status : 'none',
        record: record ? recordView(record, conversationId) : null,
      };
    }
    function shortEntry(userId) {
      const record = records.get(userId) ?? null;
      return {
        userId,
        displayName: names.get(userId) ?? null,
        addressAs: record?.addressAs ?? null,
        relationToOwner: record?.relationToOwner ?? null,
        distance: record?.distance ?? null,
        mentionable: members[userId]?.present === true,
      };
    }
    return {
      requester: requesterId ? await fullEntry(requesterId) : null,
      mentioned: await Promise.all(mentionedIds.map(fullEntry)),
      roster: otherIds.map(shortEntry),
    };
  }

  // ---- 人の記録を書く・読む・消す ----

  function textValue(field, value) {
    if (typeof value !== 'string' || value.trim().length === 0 || value.length > TEXT_LIMITS[field]) {
      fail('person_invalid', `${field} text`);
    }
    return value;
  }

  function noteList(field, value) {
    if (!Array.isArray(value) || value.length === 0) fail('person_invalid', `${field} notes`);
    if (value.length > notesCap()) fail('person_invalid', `${field} notes_cap`);
    for (const note of value) {
      if (typeof note !== 'string' || note.trim().length === 0 || note.length > NOTE_MAX) fail('person_invalid', `${field} note`);
    }
    return [...value];
  }

  function fieldName(name) {
    if (name in TEXT_LIMITS || name === 'distance' || name === 'notes') return name;
    if (typeof name === 'string' && PER_CONVERSATION.test(name)) return name;
    return fail('person_invalid', 'field_unknown');
  }

  // patch の形だけを見る(置き場は読まない)。返りは書く欄・消す欄・根拠。
  function planPatch(patch) {
    if (!plainObject(patch)) fail('person_invalid', 'patch');
    const fields = patch.fields ?? {};
    const clear = patch.clear ?? [];
    if (!plainObject(fields) || !Array.isArray(clear)) fail('person_invalid', 'patch');
    const writes = new Map();
    for (const [rawName, value] of Object.entries(fields)) {
      const name = fieldName(rawName);
      if (name in TEXT_LIMITS) writes.set(name, textValue(name, value));
      else if (name === 'distance') {
        if (!DISTANCES.includes(value)) fail('person_invalid', 'distance');
        writes.set(name, value);
      } else writes.set(name, noteList(name, value));
    }
    const clears = unique(clear.map(fieldName));
    if (clears.some((name) => writes.has(name))) fail('person_invalid', 'field_in_both');
    if (writes.size + clears.length === 0) fail('person_invalid', 'patch_empty');

    let basis = null;
    if (writes.size > 0) {
      const given = patch.basis;
      if (!plainObject(given) || given.source === undefined || given.source === null) fail('basis_missing', 'source');
      if (!SOURCES.includes(given.source)) fail('person_invalid', 'basis_source');
      const conversationId = given.conversationId ?? null;
      if (given.source === 'provider' && conversationId === null) fail('basis_missing', 'conversationId');
      basis = { source: given.source, conversationId };
    }
    return { writes, clears, basis };
  }

  async function knowsConversation(conversationId) {
    if (typeof conversationId !== 'string' || !CONVERSATION_ID.test(conversationId)) return false;
    if (/^[CR]/.test(conversationId) && (await roster.knows(conversationId))) return true;
    return store.exists(`state/conversations/${conversationId}.json`);
  }

  async function set(userId, patch, opts) {
    const rev = opts?.rev;
    if (!Number.isInteger(rev) || rev < 1) fail('usage_invalid', 'rev');
    const plan = planPatch(patch);
    if (typeof userId !== 'string' || !USER_ID.test(userId)) fail('person_unknown', 'userId');

    return store.withLock(personLock(userId), async () => {
      const current = await readPerson(userId);
      if (current === null || (await roster.conversationsOf(userId)).length === 0) fail('person_unknown', 'not_in_roster');
      const mentioned = [
        ...(plan.basis?.conversationId ? [plan.basis.conversationId] : []),
        ...[...plan.writes.keys(), ...plan.clears].map((name) => PER_CONVERSATION.exec(name)?.[1]).filter(Boolean),
      ];
      for (const conversationId of unique(mentioned)) {
        if (!(await knowsConversation(conversationId))) fail('conversation_unknown', 'conversationId');
      }
      if (current.rev !== rev) fail('rev_mismatch', `current ${current.rev}`);

      const now = clock.iso();
      const next = {
        schema: 'aafc-person/1',
        userId,
        addressAs: current.addressAs ?? null,
        relationToOwner: current.relationToOwner ?? null,
        role: current.role ?? null,
        distance: current.distance ?? null,
        notes: [...(current.notes ?? [])],
        perConversation: structuredClone(current.perConversation ?? {}),
        basis: [...(current.basis ?? [])],
        status: 'profiled',
        updatedAt: now,
        rev: current.rev + 1,
      };
      for (const [name, value] of plan.writes) {
        const target = PER_CONVERSATION.exec(name)?.[1];
        if (target) next.perConversation[target] = { notes: value };
        else next[name] = value;
      }
      for (const name of plan.clears) {
        const target = PER_CONVERSATION.exec(name)?.[1];
        if (target) delete next.perConversation[target];
        else if (name === 'notes') next.notes = [];
        else next[name] = null;
      }
      const touched = new Set([...plan.writes.keys(), ...plan.clears]);
      next.basis = next.basis
        .filter((row) => !touched.has(row.field))
        .concat(
          [...plan.writes.keys()].map((field) => ({
            field,
            source: plan.basis.source,
            at: now,
            conversationId: plan.basis.conversationId,
          })),
        );
      schema.check('person', next, 'person_invalid');
      await store.writeJson(personFile(userId), next);
      return next;
    });
  }

  async function get(userId) {
    if (typeof userId !== 'string' || !USER_ID.test(userId)) return null;
    return readPerson(userId);
  }

  async function list(opts) {
    const conversationId = opts?.conversationId ?? null;
    const status = opts?.status ?? null;
    if (conversationId !== null && (typeof conversationId !== 'string' || !CONVERSATION_ID.test(conversationId))) {
      fail('usage_invalid', 'conversationId');
    }
    if (status !== null && status !== 'seen' && status !== 'profiled') fail('usage_invalid', 'status');
    let ids;
    let names;
    if (conversationId !== null && /^[CR]/.test(conversationId)) {
      const doc = await roster.get(conversationId);
      ids = doc ? Object.keys(doc.members) : [];
      names = new Map(ids.map((userId) => [userId, roster.nameOf(doc.members[userId])]));
    } else if (conversationId !== null) {
      ids = [conversationId];
      names = new Map();
    } else {
      ids = (await store.list('state/people'))
        .filter((name) => name.endsWith('.json'))
        .map((name) => name.slice(0, -'.json'.length))
        .filter((name) => USER_ID.test(name));
      names = await roster.nameIndex();
    }
    const out = [];
    for (const userId of [...ids].sort()) {
      const record = await readPerson(userId);
      if (record === null || (status !== null && record.status !== status)) continue;
      out.push({ ...record, displayName: names.get(userId) ?? null });
    }
    return out;
  }

  async function conversationsOf(userId) {
    return roster.conversationsOf(userId);
  }

  // 1 人ぶんの記録を消し、名簿の表示名の控えも落とす。名簿の行(ID と時刻)は残る。
  async function forget(userId) {
    if (typeof userId !== 'string' || !USER_ID.test(userId)) fail('person_unknown', 'userId');
    const removed = await store.withLock(personLock(userId), async () => {
      const had = store.exists(personFile(userId));
      await store.remove(personFile(userId));
      return had;
    });
    const names = await roster.dropNames(userId);
    if (!removed && names.rosters === 0) fail('person_unknown', 'not_in_roster');
    return { changed: removed || names.dropped > 0 };
  }

  // ---- 手番 ----

  function contextPayload(saved) {
    if (!plainObject(saved) || saved.status !== 'ok') return null;
    const text = typeof saved.text === 'string' ? saved.text : '';
    const messages = Array.isArray(saved.messages)
      ? saved.messages.filter(plainObject).map((m) => ({
          at: typeof m.at === 'string' ? m.at : null,
          speaker: typeof m.speaker === 'string' ? m.speaker : null,
          text: typeof m.text === 'string' ? m.text : '',
        }))
      : null;
    if (text === '' && (messages === null || messages.length === 0)) return null;
    return messages === null ? { text } : { text, messages };
  }

  // その会話に居る seen の人が居て、文脈が在る時だけ、人の記録を作る手番を立てる(会話ごとに開いている手番は 1 件まで)。
  async function ensureBuildTask(conversation) {
    const none = { taskId: null, created: false };
    const target = rosterConversation(conversation);
    if (!target) return none;
    const handoff = part('handoff');
    if (!handoff || typeof handoff.createTask !== 'function') {
      diag('people build_task_unavailable', { reason: 'handoff_missing' });
      return none;
    }
    try {
      const doc = await roster.get(target.id);
      if (!doc) return none;
      const ids = Object.keys(doc.members).sort();
      const records = new Map();
      for (const userId of ids) records.set(userId, await readPerson(userId));
      const hasSeen = ids.some((userId) => doc.members[userId].present === true && records.get(userId)?.status === 'seen');
      if (!hasSeen) return none;
      const context = contextPayload(await part('context')?.get?.(target.id));
      if (context === null) return none;
      const names = await roster.resolveNames(target, ids);
      const payload = {
        context,
        roster: ids.map((userId) => ({ userId, displayName: names.get(userId) ?? null, present: doc.members[userId].present === true })),
        people: ids
          .filter((userId) => records.get(userId))
          .map((userId) => {
            const record = records.get(userId);
            return { userId, status: record.status, rev: record.rev, ...recordView(record, target.id) };
          }),
      };
      const name = typeof conversation.name === 'string' ? conversation.name.slice(0, 200) : null;
      const result = await handoff.createTask({ type: target.type, id: target.id, name }, payload);
      return { taskId: typeof result?.id === 'string' ? result.id : null, created: result?.created === true };
    } catch (err) {
      if (!reasons.isReasonError(err)) throw err;
      diag('people build_task_failed', { reason: err.reason });
      return none;
    }
  }

  // ---- メンション付きの発言の検査(spec/people.md §5 の順) ----

  function mentionEntries(mentions) {
    if (mentions === undefined || mentions === null) return [];
    if (!plainObject(mentions)) fail('answer_invalid', 'mentions');
    return Object.entries(mentions).map(([slot, target]) => {
      if (!SLOT_NAME.test(slot)) fail('answer_invalid', 'slot_name');
      if (!plainObject(target)) fail('answer_invalid', 'mention_target');
      const all = target.all === true;
      const user = typeof target.userId === 'string';
      if (all === user) fail('answer_invalid', 'mention_target');
      return { slot, all, userId: all ? null : target.userId };
    });
  }

  async function validateMentions(input) {
    const { conversation, text, mentions, scope, requesterUserId } = input ?? {};
    if (scope !== 'reply' && scope !== 'proactive') fail('answer_invalid', 'scope');
    if (typeof text !== 'string') fail('answer_invalid', 'text');
    const entries = mentionEntries(mentions);
    if (entries.length === 0) return { count: 0 };

    if (!plainObject(conversation) || !['user', 'group', 'room'].includes(conversation.type)) fail('answer_invalid', 'conversation');
    if (conversation.type === 'user') fail('mention_not_in_direct');

    const slots = parseSlots(text);
    if (slots === null) fail('answer_invalid', 'braces');
    const wanted = new Set(entries.map((e) => e.slot));
    const unpaired = entries.find((e) => !slots.includes(e.slot))?.slot ?? slots.find((slot) => !wanted.has(slot));
    if (unpaired !== undefined) fail('mention_slot_mismatch', `slot ${unpaired}`);
    if (slots.length !== new Set(slots).size) fail('mention_slot_mismatch', 'slot_twice');

    if (entries.length > MENTION_LIMIT) fail('mention_limit', `count ${entries.length}`);
    if (entries.some((e) => e.all) && ctx.config.mentions?.allowAll !== true) fail('mention_all_disabled');

    if (scope === 'reply') {
      const mode = ctx.config.mentions?.inReplies ?? 'roster';
      const allowed =
        mode === 'roster' ||
        (mode === 'requester-only' && entries.every((e) => !e.all && typeof requesterUserId === 'string' && e.userId === requesterUserId));
      if (!REPLY_SCOPES.includes(mode) || !allowed) fail('mention_out_of_scope', `inReplies ${REPLY_SCOPES.includes(mode) ? mode : 'invalid'}`);
    } else {
      if ((ctx.config.proactive?.mentions ?? 'none') !== 'roster') fail('mention_out_of_scope', 'proactive.mentions');
    }

    const doc = typeof conversation.id === 'string' && /^[CR][0-9a-f]{32}$/.test(conversation.id) ? await roster.get(conversation.id) : null;
    const rows = entries.filter((e) => !e.all).map((e) => ({ slot: e.slot, row: doc?.members?.[e.userId] }));
    const unknown = rows.find((r) => !r.row);
    if (unknown) fail('mention_target_unknown', `slot ${unknown.slot}`);
    const gone = rows.find((r) => r.row.present !== true);
    if (gone) fail('mention_target_left', `slot ${gone.slot}`);
    return { count: entries.length };
  }

  return Object.freeze({
    observe,
    memberJoined,
    memberLeft,
    blockFor,
    validateMentions,
    set,
    get,
    list,
    forget,
    ensureBuildTask,
    knowsConversation,
    conversationsOf,
  });
}
