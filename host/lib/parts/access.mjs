// 相手の決まり(spec/access-control.md): 許可リスト・ペアリング・グループの出入り・候補。
// 知らない相手には反応しない。呼ばれていない発話の本文は、どこにも書かない。
import { randomInt } from 'node:crypto';

export const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const CODE_LENGTH = 8;
export const PAIRING_TTL_MS = 15 * 60 * 1000;
export const PAIRING_ATTEMPTS = 5;
export const CANDIDATE_LIMIT = 200;

const ACCESS_FILE = 'state/access.json';
const PAIRING_FILE = 'state/pairing.json';
const ACCESS_SCHEMA = 'aafc-access/1';
const PAIRING_SCHEMA = 'aafc-pairing/1';
const CONVERSATION_SCHEMA = 'aafc-conversation/1';
const KINDS = Object.freeze(['user', 'group', 'room']);
const LIST_KEY = Object.freeze({ user: 'users', group: 'groups', room: 'rooms' });
const ID_PATTERN = Object.freeze({
  user: /^U[0-9a-f]{32}$/,
  group: /^C[0-9a-f]{32}$/,
  room: /^R[0-9a-f]{32}$/,
});
const CODE_INPUT_MAX = 64;
// 許可リストに残す、ペアリングが通った出来事の数(新しい物から)。
export const PAIRED_EVENTS_MAX = 20;
const EVENT_ID_PATTERN = /^[\x21-\x7e]{1,200}$/;

export function isValidId(kind, id) {
  return KINDS.includes(kind) && typeof id === 'string' && ID_PATTERN[kind].test(id);
}

// 1 対 1 の発話からコードを取り出す。空白と - を除き、8 字が全部 コードの字の時だけ返す(形でなければ null)。
export function codeFromText(text) {
  if (typeof text !== 'string' || text.length === 0 || text.length > CODE_INPUT_MAX) return null;
  const squeezed = text.replace(/[\s-]+/g, '');
  if (!/^[A-Za-z0-9]{8}$/.test(squeezed)) return null;
  const upper = squeezed.toUpperCase();
  for (const ch of upper) {
    if (!CODE_ALPHABET.includes(ch)) return null;
  }
  return upper;
}

function emptyAccess() {
  return { schema: ACCESS_SCHEMA, rev: 0, owner: null, users: [], groups: [], rooms: [], candidates: [] };
}

function isStringArray(value) {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function isCandidate(value) {
  return (
    value !== null &&
    typeof value === 'object' &&
    KINDS.includes(value.kind) &&
    typeof value.id === 'string' &&
    typeof value.at === 'string' &&
    typeof value.reason === 'string'
  );
}

function isPairedEvent(value) {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof value.eventId === 'string' &&
    typeof value.userId === 'string' &&
    typeof value.codeCreatedAt === 'string'
  );
}

function reasonOf(err) {
  return err && typeof err.reason === 'string' ? err.reason : 'internal_error';
}

export function createAccess(ctx) {
  const { store, clock, config, hmac, reasons } = ctx;

  // ほかの部品は、返した関数の中でだけ読む(組み立ての順に依らないため)。
  function part(name) {
    const found = ctx.parts?.[name];
    if (!found) throw new TypeError(`部品 ${name} が渡されていません`);
    return found;
  }

  let botUserIdCache = null;

  // ---- 許可リスト ----
  function normalizeAccess(raw) {
    const bad = (field) => reasons.fail('store_error', `access_invalid ${field}`);
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw) || raw.schema !== ACCESS_SCHEMA) bad('schema');
    if (!Number.isInteger(raw.rev) || raw.rev < 0) bad('rev');
    if (raw.owner !== null && typeof raw.owner !== 'string') bad('owner');
    for (const key of ['users', 'groups', 'rooms']) {
      if (!isStringArray(raw[key])) bad(key);
    }
    if (!Array.isArray(raw.candidates) || !raw.candidates.every(isCandidate)) bad('candidates');
    if (raw.pairedEvents !== undefined && (!Array.isArray(raw.pairedEvents) || !raw.pairedEvents.every(isPairedEvent))) bad('pairedEvents');
    return structuredClone(raw);
  }

  async function readAccess() {
    const raw = await store.readJson(ACCESS_FILE);
    return raw === null ? emptyAccess() : normalizeAccess(raw);
  }

  // 錠 access の中で読み直してから書く。edit は { changed, ...値 } を返す。変わらなければ版も書き込みも変えない。
  async function mutateAccess(edit) {
    return store.withLock('access', async () => {
      const acc = await readAccess();
      const result = edit(acc);
      if (result.changed) {
        acc.rev += 1;
        await store.writeJson(ACCESS_FILE, acc);
      }
      return { ...result, rev: acc.rev };
    });
  }

  function isAllowedUser(acc, userId) {
    return typeof userId === 'string' && (acc.owner === userId || acc.users.includes(userId));
  }

  function dropCandidate(acc, kind, id) {
    const before = acc.candidates.length;
    acc.candidates = acc.candidates.filter((c) => !(c.kind === kind && c.id === id));
    return acc.candidates.length !== before;
  }

  function putCandidate(acc, kind, id, reason, { keepFirst }) {
    const exists = acc.candidates.some((c) => c.kind === kind && c.id === id);
    if (exists && keepFirst) return false;
    dropCandidate(acc, kind, id);
    acc.candidates.push({ kind, id, at: clock.iso(), reason });
    while (acc.candidates.length > CANDIDATE_LIMIT) acc.candidates.shift();
    return true;
  }

  // ---- 会話の記録 ----
  function styleFor(type) {
    return type === 'user' ? config.style.direct : config.style.group;
  }

  async function upsertConversation(type, id, edit) {
    const rel = `state/conversations/${id}.json`;
    return store.withLock(`conversation-${id}`, async () => {
      const current = await store.readJson(rel);
      const base =
        current !== null && typeof current === 'object' && !Array.isArray(current)
          ? current
          : {
              schema: CONVERSATION_SCHEMA,
              id,
              type,
              status: 'candidate',
              joinedAt: null,
              registeredAt: null,
              registeredBy: null,
              speechStyle: styleFor(type),
              name: null,
              context: { status: 'none', at: null },
            };
      const next = edit({ ...base });
      await store.writeJson(rel, next);
      return next;
    });
  }

  async function fetchGroupName(type, id) {
    if (type !== 'group') return null;
    try {
      const summary = await part('lineClient').groupSummary(id);
      const value = summary?.groupName;
      return typeof value === 'string' && value !== '' ? { value, fetchedAt: clock.iso() } : null;
    } catch {
      return null;
    }
  }

  // 許可リストへ足し、候補から外し、会話の記録を active にする。足したのが今なら added が true。
  async function registerConversation(type, id, registeredBy, extra = {}) {
    const key = LIST_KEY[type];
    const result = await mutateAccess((acc) => {
      let changed = dropCandidate(acc, type, id);
      let added = false;
      if (!acc[key].includes(id)) {
        acc[key].push(id);
        changed = true;
        added = true;
      }
      return { changed, added };
    });
    if (result.added) {
      const at = clock.iso();
      await upsertConversation(type, id, (c) => ({
        ...c,
        status: 'active',
        registeredAt: at,
        registeredBy,
        ...extra,
      }));
    }
    return result;
  }

  // ---- ペアリング ----
  function normalizePairing(raw) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw) || raw.schema !== PAIRING_SCHEMA) return null;
    if (typeof raw.codeHash !== 'string' || typeof raw.salt !== 'string') return null;
    if (raw.role !== 'owner' && raw.role !== 'user') return null;
    if (typeof raw.createdAt !== 'string' || typeof raw.expiresAt !== 'string') return null;
    if (!Number.isInteger(raw.attemptsLeft)) return null;
    return raw;
  }

  function makeCode() {
    let code = '';
    for (let i = 0; i < CODE_LENGTH; i += 1) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
    return code;
  }

  async function startPairing(role) {
    if (role !== null && role !== undefined && role !== 'owner' && role !== 'user') {
      reasons.fail('usage_invalid', 'role');
    }
    return store.withLock('access', async () => {
      const acc = await readAccess();
      const effective = role ?? (acc.owner === null ? 'owner' : 'user');
      if (effective === 'owner' && acc.owner !== null) reasons.fail('pairing_owner_exists', 'owner set');
      const code = makeCode();
      const salt = hmac.randomHex(16);
      const created = clock.now();
      const record = {
        schema: PAIRING_SCHEMA,
        codeHash: hmac.sha256Hex(salt + code),
        salt,
        role: effective,
        createdAt: created.toISOString(),
        expiresAt: new Date(created.getTime() + PAIRING_TTL_MS).toISOString(),
        attemptsLeft: PAIRING_ATTEMPTS,
      };
      await store.writeJson(PAIRING_FILE, record);
      return {
        code,
        display: `${code.slice(0, 4)}-${code.slice(4)}`,
        role: effective,
        expiresAt: record.expiresAt,
        attemptsLeft: record.attemptsLeft,
      };
    });
  }

  // ペアリングが通った出来事(許可リストの pairedEvents)。番号が無い・形が違う出来事は null。
  function pairedEventOf(acc, event) {
    const eventId = event?.webhookEventId;
    if (typeof eventId !== 'string' || !EVENT_ID_PATTERN.test(eventId) || !Array.isArray(acc.pairedEvents)) return null;
    return acc.pairedEvents.find((p) => p.eventId === eventId) ?? null;
  }

  // 会話の記録を、ペアリングで登録した形にする(済んでいれば変えない)。
  async function markPaired(userId) {
    const at = clock.iso();
    await upsertConversation('user', userId, (c) =>
      c.status === 'active' && c.registeredAt !== null
        ? c
        : {
            ...c,
            status: 'active',
            joinedAt: c.joinedAt ?? at,
            registeredAt: at,
            registeredBy: 'pairing',
          },
    );
  }

  // ペアリングが通った出来事がもう一度 届いた(前の受け取りが済みの印を書く前に止まった)。
  // 質問にも返事にもせず、残っていれば同じコードの pairing.json を消し、会話の記録を合わせる。
  async function finishPairedAgain(entry) {
    await store.withLock('access', async () => {
      const pairing = normalizePairing(await store.readJson(PAIRING_FILE));
      if (pairing !== null && pairing.createdAt === entry.codeCreatedAt) await store.remove(PAIRING_FILE);
    });
    await markPaired(entry.userId);
  }

  // コードの形の本文だけを試行に数える。コードも本文も置き場に書かない。
  // 通った時は、許可を書く 1 回の書き込みに、その出来事の番号を入れる(再送を重複と見分けるため)。
  async function tryPair(userId, text, eventId = null) {
    const code = codeFromText(text);
    if (code === null || !isValidId('user', userId)) return { outcome: null, role: null };
    const result = await store.withLock('access', async () => {
      const pairing = normalizePairing(await store.readJson(PAIRING_FILE));
      if (pairing === null) return { outcome: null, role: null };
      if (pairing.attemptsLeft <= 0) return { outcome: 'pairing_locked', role: pairing.role };
      const expiresMs = Date.parse(pairing.expiresAt);
      if (!Number.isFinite(expiresMs) || clock.nowMs() > expiresMs) return { outcome: 'pairing_expired', role: pairing.role };

      const given = hmac.sha256Hex(pairing.salt + code);
      if (!hmac.safeEqual(given, pairing.codeHash)) {
        await store.writeJson(PAIRING_FILE, { ...pairing, attemptsLeft: pairing.attemptsLeft - 1 });
        return { outcome: 'pairing_wrong_code', role: pairing.role };
      }

      const acc = await readAccess();
      let role = 'user';
      if (!acc.users.includes(userId)) acc.users.push(userId);
      if (pairing.role === 'owner' && acc.owner === null) {
        acc.owner = userId;
        role = 'owner';
      }
      dropCandidate(acc, 'user', userId);
      if (typeof eventId === 'string' && EVENT_ID_PATTERN.test(eventId)) {
        const kept = Array.isArray(acc.pairedEvents) ? acc.pairedEvents.filter((p) => p.eventId !== eventId) : [];
        kept.push({ eventId, userId, codeCreatedAt: pairing.createdAt });
        acc.pairedEvents = kept.slice(-PAIRED_EVENTS_MAX);
      }
      acc.rev += 1;
      await store.writeJson(ACCESS_FILE, acc);
      await store.remove(PAIRING_FILE);
      return { outcome: 'pairing_ok', role };
    });
    if (result.outcome === 'pairing_ok') {
      const at = clock.iso();
      await upsertConversation('user', userId, (c) => ({
        ...c,
        status: 'active',
        joinedAt: c.joinedAt ?? at,
        registeredAt: at,
        registeredBy: 'pairing',
      }));
    }
    return result;
  }

  // ---- 出来事ごとの動き ----
  function targetOf(event, types) {
    const source = event?.source;
    const type = source?.type;
    if (!types.includes(type)) throw new TypeError('出来事の送り元の種類が違います');
    const id = type === 'group' ? source.groupId : type === 'room' ? source.roomId : source.userId;
    if (!isValidId(type, id)) throw new TypeError('出来事の送り元の ID の形が違います');
    return { type, id };
  }

  async function onFollow(event) {
    const { id } = targetOf(event, ['user']);
    await mutateAccess((acc) => {
      if (isAllowedUser(acc, id)) return { changed: false };
      return { changed: putCandidate(acc, 'user', id, 'candidate_recorded', { keepFirst: true }) };
    });
    return { outcome: 'candidate_recorded' };
  }

  async function replyOnJoin(event) {
    const text = config.messages.onJoin;
    if (typeof text !== 'string' || text === '') return;
    try {
      await part('delivery').replyOnce({ event, text });
    } catch (err) {
      ctx.log.diag('warn', 'join_reply_failed', { reason: reasonOf(err) });
    }
  }

  // 文脈の取り込みは待たない(答えの待ちを延ばさない)。失敗は記録に出し、最初の質問の前にもう一度 取る。
  function fetchContextInBackground(conversation) {
    try {
      Promise.resolve(part('context').fetchFor(conversation, 'join')).catch((err) => {
        ctx.log.diag('warn', 'context_fetch_failed', { reason: reasonOf(err) });
      });
    } catch (err) {
      ctx.log.diag('warn', 'context_fetch_failed', { reason: reasonOf(err) });
    }
  }

  async function ownerPresence(type, id, owner) {
    try {
      const profile = await part('lineClient').memberProfile(type, id, owner);
      if (profile === null) return 'absent';
      return typeof profile === 'object' ? 'present' : 'unconfirmed';
    } catch {
      return 'unconfirmed';
    }
  }

  // 参加と退出の出来事の順(spec/access-control.md §2)。会話ごとに最後の参加と退出の出来事の時刻と番号を
  // 会話の記録(membership)に残す。退出と同じ時刻か古い参加(順が入れ替わって届いた古い招待・その再送)は、状態を変えない。
  function eventTimeOf(event) {
    return Number.isFinite(event?.timestamp) ? event.timestamp : null;
  }

  function eventIdOf(event) {
    return typeof event?.webhookEventId === 'string' && event.webhookEventId !== '' ? event.webhookEventId : null;
  }

  async function membershipOf(id) {
    const doc = await store.readJson(`state/conversations/${id}.json`);
    const m = doc?.membership;
    return m !== null && typeof m === 'object' && !Array.isArray(m) ? m : {};
  }

  // 参加の出来事を状態の変更に使ってよいか。退出が残っている時、時刻の無い参加・退出と同じ時刻か古い参加は使わない。
  function staleJoin(m, at, eventId) {
    if (eventId !== null && eventId === m.joinEventId) return true;
    if (!Number.isFinite(m.leaveAt)) return false;
    return at === null || at <= m.leaveAt;
  }

  async function onJoin(event) {
    const { type, id } = targetOf(event, ['group', 'room']);
    const conversation = { type, id };
    const eventAt = eventTimeOf(event);
    const eventId = eventIdOf(event);
    if (staleJoin(await membershipOf(id), eventAt, eventId)) return { outcome: 'stale_event', conversation };
    const joined = (c) => ({ ...c, membership: { ...(c.membership ?? {}), joinAt: eventAt, joinEventId: eventId } });
    const joinedAt = clock.iso();
    const acc = await readAccess();
    let registeredBy = null;
    const alreadyAllowed = acc[LIST_KEY[type]].includes(id);
    let outcome = 'candidate_recorded';

    if (!alreadyAllowed) {
      const mode = config.access.autoRegisterOnJoin;
      if (mode === 'always') {
        registeredBy = 'join-always';
      } else if (mode === 'owner-present') {
        if (acc.owner === null) {
          outcome = 'join_owner_unconfirmed';
        } else {
          const presence = await ownerPresence(type, id, acc.owner);
          if (presence === 'present') registeredBy = 'join-owner-present';
          else outcome = presence === 'absent' ? 'join_owner_absent' : 'join_owner_unconfirmed';
        }
      }
    }

    if (registeredBy === null && !alreadyAllowed) {
      await mutateAccess((a) => ({ changed: putCandidate(a, type, id, outcome, { keepFirst: false }) }));
      await upsertConversation(type, id, (c) => joined({ ...c, status: 'candidate', joinedAt }));
      return { outcome, conversation };
    }

    if (registeredBy !== null) await registerConversation(type, id, registeredBy, { joinedAt });
    await upsertConversation(type, id, joined);
    const name = await fetchGroupName(type, id);
    if (name !== null) await upsertConversation(type, id, (c) => ({ ...c, name }));
    await replyOnJoin(event);
    fetchContextInBackground({ type, id, name: name?.value ?? null });
    return { outcome: 'registered', conversation };
  }

  // 退出は、順によらず使う(厳しい方が残る)。残す時刻は、今までの退出と比べて新しい方。
  async function onLeave(event) {
    const { type, id } = targetOf(event, ['group', 'room']);
    const key = LIST_KEY[type];
    const eventAt = eventTimeOf(event);
    const eventId = eventIdOf(event);
    await mutateAccess((acc) => {
      const before = acc[key].length;
      acc[key] = acc[key].filter((x) => x !== id);
      const droppedCandidate = dropCandidate(acc, type, id);
      return { changed: acc[key].length !== before || droppedCandidate };
    });
    await upsertConversation(type, id, (c) => {
      const m = c.membership ?? {};
      const newer = eventAt !== null && (!Number.isFinite(m.leaveAt) || eventAt >= m.leaveAt);
      return { ...c, status: 'left', membership: newer ? { ...m, leaveAt: eventAt, leaveEventId: eventId } : m };
    });
    return { outcome: 'left', conversation: { type, id } };
  }

  // ---- 発話 ----
  function drop(outcome, conversation) {
    return { verdict: 'drop', outcome, conversation, registeredNow: false };
  }

  async function sendPaired(event) {
    const text = config.messages.paired;
    if (typeof text !== 'string' || text === '') return;
    try {
      await part('delivery').replyOnce({ event, text });
    } catch (err) {
      ctx.log.diag('warn', 'paired_reply_failed', { reason: reasonOf(err) });
    }
  }

  async function decideDirect(event, source) {
    const userId = source.userId;
    if (!isValidId('user', userId)) return drop('not_allowed', { type: 'user', id: null });
    const conversation = { type: 'user', id: userId };
    const acc = await readAccess();
    if (isAllowedUser(acc, userId)) {
      const paired = pairedEventOf(acc, event);
      if (paired !== null && paired.userId === userId) {
        await finishPairedAgain(paired);
        return drop('duplicate_event', conversation);
      }
      return { verdict: 'question', outcome: null, conversation, registeredNow: false };
    }
    const attempt = await tryPair(userId, event?.message?.text, event?.webhookEventId ?? null);
    if (attempt.outcome === null) return drop('not_allowed', conversation);
    if (attempt.outcome === 'pairing_ok') await sendPaired(event);
    return { verdict: 'pairing', outcome: attempt.outcome, conversation, registeredNow: attempt.outcome === 'pairing_ok' };
  }

  // isSelf の欄が無い古い形の時だけ、bot の ID を LINE から取る(取れなければ呼ばれていないとみなす)。
  function hasLegacyUserMention(message) {
    const list = message?.mention?.mentionees;
    if (!Array.isArray(list)) return false;
    const items = list.filter((m) => m !== null && typeof m === 'object');
    return items.some((m) => m.type === 'user') && !items.some((m) => Object.hasOwn(m, 'isSelf'));
  }

  async function fetchBotUserId() {
    try {
      const info = await part('lineClient').botInfo();
      const id = info?.userId;
      if (typeof id === 'string' && id !== '') {
        botUserIdCache = id;
        return id;
      }
    } catch {
      // 取れない時は null のまま。呼び名と isSelf だけで判定する。
    }
    return null;
  }

  async function addressed(message) {
    const mention = part('mention');
    const callNames = config.access.callNames;
    if (mention.isAddressed(message, botUserIdCache, callNames)) return true;
    if (botUserIdCache === null && hasLegacyUserMention(message)) {
      const botId = await fetchBotUserId();
      if (botId !== null) return mention.isAddressed(message, botId, callNames);
    }
    return false;
  }

  async function decideGroup(event, source) {
    const type = source.type;
    const id = type === 'group' ? source.groupId : source.roomId;
    if (!isValidId(type, id)) return drop('not_allowed', { type, id: null });
    const conversation = { type, id };
    const speaker = isValidId('user', source.userId) ? source.userId : null;
    const acc = await readAccess();

    if (acc[LIST_KEY[type]].includes(id)) {
      if (speaker !== null) await part('people').observe(conversation, speaker);
      if (config.access.groupReplyMode === 'allowed-users') {
        const ok = speaker !== null && isAllowedUser(acc, speaker);
        return ok ? { verdict: 'question', outcome: null, conversation, registeredNow: false } : drop('not_allowed', conversation);
      }
      return (await addressed(event?.message))
        ? { verdict: 'question', outcome: null, conversation, registeredNow: false }
        : drop('not_addressed', conversation);
    }

    const isCandidateConversation = acc.candidates.some((c) => c.kind === type && c.id === id);
    if (isCandidateConversation && speaker !== null && acc.owner === speaker && (await addressed(event?.message))) {
      const result = await registerConversation(type, id, 'owner-mention');
      const name = await fetchGroupName(type, id);
      if (name !== null) await upsertConversation(type, id, (c) => ({ ...c, name }));
      await part('people').observe(conversation, speaker);
      return { verdict: 'question', outcome: null, conversation, registeredNow: result.added };
    }
    return drop('not_allowed', conversation);
  }

  async function decide(event) {
    const source = event?.source;
    if (source?.type === 'user') return decideDirect(event, source);
    if (source?.type === 'group' || source?.type === 'room') return decideGroup(event, source);
    return drop('not_allowed', { type: null, id: null });
  }

  // ---- 一覧と足し引き(aafc allow) ----
  async function isOwner(userId) {
    const acc = await readAccess();
    return typeof userId === 'string' && acc.owner === userId;
  }

  async function list() {
    return readAccess();
  }

  function checkKindAndId(kind, id) {
    if (!KINDS.includes(kind)) reasons.fail('usage_invalid', 'kind');
    if (!isValidId(kind, id)) reasons.fail('usage_invalid', 'id_shape');
  }

  async function add(kind, id) {
    checkKindAndId(kind, id);
    const key = LIST_KEY[kind];
    const result = await mutateAccess((acc) => {
      let changed = dropCandidate(acc, kind, id);
      let added = false;
      if (!acc[key].includes(id)) {
        acc[key].push(id);
        changed = true;
        added = true;
      }
      return { changed, added };
    });
    if (result.added) {
      const at = clock.iso();
      await upsertConversation(kind, id, (c) => ({ ...c, status: 'active', registeredAt: at, registeredBy: 'allow-command' }));
    }
    return { changed: result.changed, rev: result.rev };
  }

  // 持ち主の利用者を外す時は、持ち主の欄も空にする(持ち主を決め直せるように)。
  async function remove(kind, id) {
    checkKindAndId(kind, id);
    const key = LIST_KEY[kind];
    const result = await mutateAccess((acc) => {
      const before = acc[key].length;
      acc[key] = acc[key].filter((x) => x !== id);
      const removed = acc[key].length !== before;
      if (removed && kind === 'user' && acc.owner === id) acc.owner = null;
      return { changed: removed, removed };
    });
    if (result.removed) await upsertConversation(kind, id, (c) => ({ ...c, status: 'left' }));
    return { changed: result.changed, rev: result.rev };
  }

  return Object.freeze({
    decide,
    onFollow,
    onJoin,
    onLeave,
    startPairing,
    tryPair,
    isOwner,
    list,
    add,
    remove,
  });
}

// 命令(pair・allow)が、常駐なしで同じ部品を使うための入口。外の相手は呼ばない。
export async function openAccess(cmd) {
  cmd.requireHome();
  const { core, home, env } = cmd;
  const store = core.createStore(home);
  const clock = core.createClock({ home, env });
  const schema = core.createSchema();
  // pair と allow は設定の値を使わない。設定の誤りで止まらないよう、既定の設定で開く。
  const config = core.defaultConfig();
  const log = core.createLog({ store, clock, schema, home, stderr: cmd.stdio.stderr });
  return createAccess({
    home,
    config,
    store,
    clock,
    log,
    reasons: core.reasons,
    schema,
    hmac: core.hmac,
    ports: {},
    parts: {},
    secrets: {},
  });
}
