// 質問と答えの受け渡し(spec/handoff.md)。
// 質問をファイルに書き、本体の AI が書いた答えを検査して届け方へ渡し、待ちの上限で閉じる。手番も同じ並びで扱う。
// 部品は芯の口(ctx)と、ほかの部品(ctx.parts の context・people・delivery)だけを通して動く。
import { spawn as nodeSpawn } from 'node:child_process';

// spec/platform-facts.md の「テキストの字数」と「1 回の通数」と同じ値。
export const MESSAGE_CHARS = 5000;
export const MESSAGES_PER_CALL = 5;
const ANSWER_CHARS_MAX = MESSAGE_CHARS * MESSAGES_PER_CALL;
const QUESTION_TEXT_MAX = 20000;
const CONTEXT_EXCERPT_MAX = 100000;
const ANSWER_FILE_CHARS_MAX = 1000000;
const HISTORY_ITEMS_MAX = 50;
const NAME_MAX = 200;
const CONSUMED_DIR = 'state/answers/consumed';

export const QUESTION_ID = /^q-[0-9]{8}-[0-9]{6}-[0-9a-f]{6}$/;
export const TASK_ID = /^t-[0-9]{8}-[0-9]{6}-[0-9a-f]{6}$/;
const QUESTION_FILE = /^(q-[0-9]{8}-[0-9]{6}-[0-9a-f]{6})\.json$/;
const TASK_FILE = /^(t-[0-9]{8}-[0-9]{6}-[0-9a-f]{6})\.json$/;
const USER_ID = /^U[0-9a-f]{32}$/;
const CONVERSATION_ID = /^[UCR][0-9a-f]{32}$/;

// 答えの検査で断る語。取り込みの時は、この語の落ちだけを rejections に書く(置き場の失敗などは次の見回りでやり直す)。
export const ANSWER_REFUSALS = Object.freeze([
  'item_not_found',
  'question_closed',
  'answer_exists',
  'answer_invalid',
  'answer_too_long',
  'mention_slot_mismatch',
  'mention_target_unknown',
  'mention_target_left',
  'mention_limit',
  'mention_not_in_direct',
  'mention_all_disabled',
  'mention_out_of_scope',
]);
const REFUSAL_SET = new Set(ANSWER_REFUSALS);
const TERMINAL_DELIVERY = new Set(['delivered', 'ready', 'failed', 'refused']);
// 配達の記録の、結果ではない行(送る前の試し・届け直し)。
const ATTEMPT_STATUSES = new Set(['sending', 'retrying']);
// 届け方の部品が内部の誤りで投げた答えは、回数によらず閉じずに届け直す(spec/handoff.md の「届け方の内部の誤り」)。
// 届け直しの間隔は、n 回目の誤りの後は min(基の間隔 × 2^(n-1), 上限)。
export const RETRY_BASE_MS = 30000;
export const RETRY_MAX_MS = 900000;
// 送り直しの上限を使った答えの理由の語(spec/delivery.md の「上限を使った後」)。同じ理由が続く間は記録を足さない。
export const RETRY_EXHAUSTED = 'delivery_unconfirmed';
export function retryDelayMs(failures) {
  return Number.isInteger(failures) && failures >= 1 ? Math.min(RETRY_BASE_MS * 2 ** (failures - 1), RETRY_MAX_MS) : 0;
}

// 起こす命令に渡す OS の変数(名前の大文字小文字は区別しない)。ここに無い物は、親の環境に在っても渡さない。
// 文脈プロバイダの起こし方(context の providerEnv)と同じ名前の一覧。
export const OS_ENV_NAMES = new Set([
  'path', 'home', 'user', 'logname', 'shell', 'lang', 'language', 'lc_all', 'lc_ctype', 'lc_messages', 'lc_collate',
  'tz', 'tmpdir', 'term', 'xdg_config_home', 'xdg_data_home', 'xdg_cache_home', 'xdg_state_home', 'xdg_runtime_dir',
  'systemroot', 'systemdrive', 'comspec', 'pathext', 'windir', 'userprofile', 'username', 'userdomain',
  'homedrive', 'homepath', 'appdata', 'localappdata', 'programdata', 'programfiles', 'programfiles(x86)',
  'programw6432', 'allusersprofile', 'public', 'temp', 'tmp', 'os', 'processor_architecture',
  'number_of_processors', 'computername',
]);

const qRel = (id) => `state/questions/${id}.json`;
const tRel = (id) => `state/tasks/${id}.json`;
const aRel = (id) => `state/answers/${id}.json`;
const cRel = (id) => `${CONSUMED_DIR}/${id}.json`;
// 使い切った答えの最後の届け直しの時刻(上書きの状態・記録の行ではない)。
const retryRel = (id) => `state/retries/${id}.json`;
const rRel = (id) => `state/rejections/${id}.json`;
const raRel = (id) => `state/rejections/${id}.answer.json`;

function positive(value, fallback) {
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function clampInt(value, min, max, fallback) {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(Math.max(Math.trunc(value), min), max);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// UTF-16 の単位で切る。サロゲートの組の前半だけが残る切り方をしない。
export function capUnits(text, max) {
  if (typeof text !== 'string') return '';
  if (text.length <= max) return text;
  let end = max;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

function timeOf(iso) {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

function byTimeThenId(a, b) {
  return timeOf(a.at) - timeOf(b.at) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

export function spawnEnv(parentEnv, extra) {
  const env = {};
  for (const [name, value] of Object.entries(parentEnv ?? {})) {
    if (typeof value === 'string' && OS_ENV_NAMES.has(name.toLowerCase())) env[name] = value;
  }
  return Object.assign(env, extra);
}

export function createHandoff(ctx) {
  for (const key of ['home', 'config', 'store', 'clock', 'log', 'reasons', 'schema']) {
    if (!ctx || ctx[key] === undefined || ctx[key] === null) throw new TypeError(`ctx.${key} が要ります`);
  }
  const { home, config, store, clock, log, reasons, schema } = ctx;
  const settings = Object.freeze({
    waitLimitMs: positive(config.handoff?.waitLimitMs, 1800000),
    pollMs: positive(config.handoff?.pollMs, 500),
    historyExchanges: clampInt(config.handoff?.historyExchanges, 0, HISTORY_ITEMS_MAX, 10),
    historyTextCap: positive(config.handoff?.historyTextCap, 2000),
  });

  const refuse = (reason, detail = null) => new reasons.ReasonError(reason, detail);
  const reasonOf = (err) => (typeof err?.reason === 'string' && reasons.isReason(err.reason) ? err.reason : null);
  const part = (name) => {
    const found = ctx.parts?.[name];
    if (!found) throw refuse('internal_error', `part_missing ${name}`);
    return found;
  };
  const withConversation = (conversationId, fn) => store.withLock(`conversation-${conversationId}`, fn);

  // 閉じた質問と手番の控え(閉じた物は二度と開かない)。本文は持たず、会話の ID と時刻と出来事の番号だけ。
  const questionIndex = new Map();
  const taskIndex = new Map();
  const waiters = new Map();
  const inFlight = new Map();
  const warned = new Set();
  const parseStrikes = new Map();
  // 届け方が内部の誤りで投げた回数(質問の番号 → 回数)。同じ常駐の中だけで数える。
  // 届け直しの状態を配達の記録へ書けなかった時だけ使う、常駐の中の控え(書けた行の数より多い時に使う)。
  const retryMemo = new Map();
  let running = false;
  let stopped = false;
  let timer = null;
  let cycleRunning = null;

  function warnOnce(key, message, fields) {
    if (warned.has(key)) return;
    warned.add(key);
    log.diag('warn', message, fields);
  }

  async function readOnce(rel) {
    const text = await store.readText(rel);
    if (text === null) return null;
    try {
      return JSON.parse(text);
    } catch {
      return undefined;
    }
  }

  async function recordEvent(fields) {
    try {
      await log.event({ at: clock.iso(), userId: null, webhookEventId: null, isRedelivery: null, ...fields });
    } catch (err) {
      log.diag('warn', '出来事の記録を書けませんでした', { reason: reasonOf(err) ?? 'internal_error' });
    }
  }

  async function appendDelivery(row) {
    await store.appendJsonl('state/deliveries.jsonl', {
      id: row.id,
      kind: 'answer',
      conversationId: row.conversationId,
      status: row.status,
      via: row.via ?? null,
      at: row.at ?? clock.iso(),
      reason: row.reason ?? null,
      mergedInto: row.mergedInto ?? null,
      recipients: row.recipients ?? null,
      usedPeople: row.usedPeople ?? [],
      mentionCount: row.mentionCount ?? 0,
      retryKey: null,
    });
  }

  // 配達の結果の最後の状態(送る前の試しの行 sending と、届け直しの行 retrying は結果に数えない)。
  async function latestDeliveryStatus(id) {
    const { rows } = await store.readJsonl('state/deliveries.jsonl');
    let status = null;
    for (const row of rows) if (row.id === id && !ATTEMPT_STATUSES.has(row.status)) status = row.status;
    return status;
  }

  // 届け直しの状態: 回数(retrying の行の数)・最後の時刻・最後の理由の語。常駐を起こし直しても数え直さない。
  async function retryStateOf(id) {
    const { rows } = await store.readJsonl('state/deliveries.jsonl');
    let count = 0;
    let lastAt = null;
    let reason = null;
    for (const row of rows) {
      if (row.id !== id || row.status !== 'retrying') continue;
      count += 1;
      lastAt = row.at;
      reason = row.reason;
    }
    // 使い切った答えの静かな届け直し(行を足さない)は、最後に試した時刻を上書きの状態(state/retries/<番号>.json)に残す。
    // 常駐を起こし直した後も、その時刻から間隔を数える。回数と理由が配達の記録と同じ時だけ使う。
    let quiet = null;
    try {
      quiet = await store.readJson(retryRel(id));
    } catch {
      quiet = null;
    }
    if (quiet && quiet.count === count && quiet.reason === reason && timeOf(quiet.lastAt) > timeOf(lastAt)) lastAt = quiet.lastAt;
    const memo = retryMemo.get(id);
    if (memo && memo.count > count) return { ...memo };
    // 状態に書けなかった間は、この process の中の控えを使う。
    if (memo && memo.count === count && memo.reason === reason && timeOf(memo.lastAt) > timeOf(lastAt)) return { ...memo };
    return { count, lastAt, reason };
  }

  // 閉じた答えの届け直しの時刻を消す(無ければ何もしない。残っても、閉じた質問には使わない)。
  async function forgetRetry(id) {
    try {
      await store.remove(retryRel(id));
    } catch {
      // 消せなくても閉じる
    }
  }

  // ---- 質問と手番の控え ----
  // 質問のファイルに書いた出来事の番号(質問の元の発話と、束ねた追い打ち)。同じ出来事を 2 回 書かないために見る。
  function eventIdsOf(doc) {
    const ids = [];
    if (typeof doc?.webhookEventId === 'string') ids.push(doc.webhookEventId);
    for (const f of Array.isArray(doc?.followUps) ? doc.followUps : []) {
      if (typeof f?.webhookEventId === 'string') ids.push(f.webhookEventId);
    }
    return ids;
  }

  async function refreshIndex(index, dir, filePattern, relOf, timeKey) {
    const names = await store.list(dir);
    const present = new Set();
    for (const name of names) {
      const m = filePattern.exec(name);
      if (!m) continue;
      const id = m[1];
      present.add(id);
      if (index.get(id)?.closed) continue;
      let doc;
      try {
        doc = await readOnce(relOf(id));
      } catch {
        doc = undefined;
      }
      const conversationId = doc?.conversation?.id;
      if (!isPlainObject(doc) || typeof conversationId !== 'string') {
        warnOnce(`unreadable:${id}`, '読めない質問か手番のファイルが在ります', { file: relOf(id) });
        continue;
      }
      index.set(id, { id, conversationId, at: String(doc[timeKey]), closed: Boolean(doc.closedAt), events: eventIdsOf(doc) });
    }
    for (const id of [...index.keys()]) if (!present.has(id)) index.delete(id);
  }

  const refreshQuestions = () => refreshIndex(questionIndex, 'state/questions', QUESTION_FILE, qRel, 'receivedAt');
  const refreshTasks = () => refreshIndex(taskIndex, 'state/tasks', TASK_FILE, tRel, 'createdAt');

  const answerPresent = (id) => store.exists(aRel(id)) || store.exists(cRel(id));
  const expired = (question) => clock.nowMs() - timeOf(question.receivedAt) > settings.waitLimitMs;

  function markClosed(index, doc, timeKey) {
    index.set(doc.id, { id: doc.id, conversationId: doc.conversation.id, at: String(doc[timeKey]), closed: true, events: eventIdsOf(doc) });
  }

  // 錠の中で、控えを新しくした後に呼ぶ。この会話の質問(閉じた物を含む)に同じ出来事の番号が在れば、その質問の番号。
  function landedIn(conversationId, eventId) {
    if (typeof eventId !== 'string') return null;
    for (const entry of questionIndex.values()) {
      if (entry.conversationId === conversationId && entry.events?.includes(eventId)) return entry.id;
    }
    return null;
  }

  // 錠の中で呼ぶ。閉じた質問を返す(もう閉じていれば null)。
  async function closeQuestionLocked(id, reason) {
    const current = await store.readJson(qRel(id));
    if (!current || current.closedAt) return null;
    const closed = { ...current, closedAt: clock.iso(), closeReason: reason };
    await store.writeJson(qRel(id), closed);
    markClosed(questionIndex, closed, 'receivedAt');
    return closed;
  }

  async function recordTimeout(question) {
    await appendDelivery({
      id: question.id,
      conversationId: question.conversation.id,
      status: 'failed',
      reason: 'answer_timeout',
    });
    await recordEvent({
      type: 'question',
      sourceType: question.conversation.type,
      conversationId: question.conversation.id,
      outcome: 'answer_timeout',
    });
    settle(question.id, { questionId: question.id, outcome: 'answer_timeout' });
  }

  function settle(id, result) {
    const waiter = waiters.get(id);
    if (!waiter) return;
    waiters.delete(id);
    waiter.resolve(result);
  }

  // 錠の中で呼ぶ。この会話の開いている質問(待ちの上限の内)を返す。上限を過ぎた物はここで閉じる。
  async function openQuestionLocked(conversationId, { refreshed = false } = {}) {
    if (!refreshed) await refreshQuestions();
    const candidates = [...questionIndex.values()]
      .filter((e) => !e.closed && e.conversationId === conversationId)
      .sort(byTimeThenId)
      .reverse();
    for (const entry of candidates) {
      const question = await store.readJson(qRel(entry.id));
      if (!question || question.closedAt || answerPresent(entry.id)) continue;
      if (expired(question)) {
        const closed = await closeQuestionLocked(entry.id, 'answer_timeout');
        if (closed) await recordTimeout(closed);
        continue;
      }
      return question;
    }
    return null;
  }

  // ---- 質問を書く ----
  function conversationOf(event, extras) {
    const given = extras?.conversation;
    const source = event?.source ?? {};
    const derivedType = source.type === 'group' || source.type === 'room' ? source.type : 'user';
    const derivedId = derivedType === 'group' ? source.groupId : derivedType === 'room' ? source.roomId : source.userId;
    const id = typeof given?.id === 'string' ? given.id : derivedId;
    const type = ['user', 'group', 'room'].includes(given?.type) ? given.type : derivedType;
    const name = typeof given?.name === 'string' ? capUnits(given.name, NAME_MAX) : null;
    if (typeof id !== 'string' || !CONVERSATION_ID.test(id)) throw refuse('internal_error', 'conversation_id_form');
    return { type, id, name };
  }

  const userIdOf = (event) => (typeof event?.source?.userId === 'string' && USER_ID.test(event.source.userId) ? event.source.userId : null);
  const eventIdOf = (event) => (typeof event?.webhookEventId === 'string' ? capUnits(event.webhookEventId, NAME_MAX) : null);
  const textOf = (event) => capUnits(typeof event?.message?.text === 'string' ? event.message.text : '', QUESTION_TEXT_MAX);

  function styleOf(extras, conversation) {
    if (extras?.speechStyle === 'formal' || extras?.speechStyle === 'casual') return extras.speechStyle;
    const fallback = conversation.type === 'user' ? config.style?.direct : config.style?.group;
    return fallback === 'formal' ? 'formal' : fallback === 'casual' ? 'casual' : conversation.type === 'user' ? 'casual' : 'formal';
  }

  const EMPTY_PEOPLE = Object.freeze({ requester: null, mentioned: [], roster: [] });

  function normalizePeople(block) {
    const b = isPlainObject(block) ? block : {};
    return {
      requester: b.requester ?? null,
      mentioned: Array.isArray(b.mentioned) ? b.mentioned : [],
      roster: Array.isArray(b.roster) ? b.roster : [],
    };
  }

  // 書く前の下ごしらえ(錠の外。文脈の取り直しは時間が掛かる)。失敗しても質問は進む。
  // 取り直せなかった時は、最後に取れた文脈の抜粋を使い、contextStale を true にする(古い事が分かる印)。
  async function prepare(event, conversation) {
    const context = part('context');
    const people = part('people');
    try {
      if (await context.isStale(conversation.id)) await context.fetchFor(conversation, 'question');
    } catch (err) {
      log.diag('warn', '文脈を取り直せませんでした', { reason: reasonOf(err) ?? 'internal_error' });
    }
    let contextExcerpt = null;
    try {
      const excerpt = await context.excerptFor(conversation.id);
      if (typeof excerpt === 'string' && excerpt.length > 0) contextExcerpt = capUnits(excerpt, CONTEXT_EXCERPT_MAX);
    } catch (err) {
      log.diag('warn', '文脈の抜粋を読めませんでした', { reason: reasonOf(err) ?? 'internal_error' });
    }
    let contextStale = false;
    if (contextExcerpt !== null) {
      try {
        contextStale = (await context.isStale(conversation.id)) === true;
      } catch (err) {
        contextStale = true;
        log.diag('warn', '文脈の古さを読めませんでした', { reason: reasonOf(err) ?? 'internal_error' });
      }
    }
    let block = normalizePeople(EMPTY_PEOPLE);
    try {
      block = normalizePeople(await people.blockFor(event));
    } catch (err) {
      log.diag('warn', '人の欄を作れませんでした', { reason: reasonOf(err) ?? 'internal_error' });
    }
    return { contextExcerpt, contextStale, people: block };
  }

  // その会話の前の質疑の直近 historyExchanges 往復。ほかの会話の物は入れない。
  async function buildThreadHistory(conversationId) {
    await refreshQuestions();
    const limit = settings.historyExchanges;
    if (limit === 0) return [];
    const cap = settings.historyTextCap;
    const ids = [...questionIndex.values()]
      .filter((e) => e.conversationId === conversationId)
      .sort(byTimeThenId)
      .slice(-limit)
      .map((e) => e.id);
    const history = [];
    for (const id of ids) {
      const question = await store.readJson(qRel(id));
      if (!question || question.conversation?.id !== conversationId) continue;
      const answer = await store.readJson(cRel(id));
      history.push({
        id,
        receivedAt: question.receivedAt,
        text: capUnits(question.text, cap),
        followUps: (question.followUps ?? []).map((f) => ({ at: f.at, text: capUnits(f.text, cap) })),
        answerText: typeof answer?.text === 'string' ? capUnits(answer.text, cap) : null,
        closeReason: question.closeReason ?? null,
      });
    }
    return history;
  }

  async function mergeFollowUp(open, event, conversation) {
    const at = clock.iso();
    const next = {
      ...open,
      followUps: [...open.followUps, { at, text: textOf(event), requesterUserId: userIdOf(event), webhookEventId: eventIdOf(event) }],
      lastActivityAt: at,
    };
    await store.writeJson(qRel(open.id), next);
    const entry = questionIndex.get(open.id);
    if (entry) entry.events = eventIdsOf(next);
    await appendDelivery({
      id: clock.newId('q'),
      conversationId: conversation.id,
      status: 'merged',
      reason: 'merged',
      mergedInto: open.id,
      at,
    });
    await recordEvent({
      type: event?.type ?? 'message',
      sourceType: conversation.type,
      conversationId: conversation.id,
      userId: userIdOf(event),
      webhookEventId: event?.webhookEventId ?? null,
      isRedelivery: typeof event?.deliveryContext?.isRedelivery === 'boolean' ? event.deliveryContext.isRedelivery : null,
      outcome: 'merged',
    });
  }

  async function createQuestionLocked(event, extras, conversation, prep) {
    const id = clock.newId('q');
    const receivedAt = clock.iso();
    const stamp = Number.isFinite(event?.timestamp) ? new Date(event.timestamp) : null;
    const question = {
      schema: 'aafc-question/1',
      id,
      kind: 'question',
      receivedAt,
      eventTimestamp: stamp && Number.isFinite(stamp.getTime()) ? stamp.toISOString() : receivedAt,
      conversation,
      requesterUserId: userIdOf(event),
      text: textOf(event),
      webhookEventId: eventIdOf(event),
      followUps: [],
      lastActivityAt: receivedAt,
      speechStyle: styleOf(extras, conversation),
      threadHistory: await buildThreadHistory(conversation.id),
      contextExcerpt: prep.contextExcerpt,
      contextStale: prep.contextStale === true,
      people: prep.people,
      closedAt: null,
      closeReason: null,
    };
    let checked = schema.validate('question', question);
    if (!checked.ok && prep.people !== EMPTY_PEOPLE) {
      log.diag('warn', '人の欄が形に合いません。空の欄で進めます', { at: checked.errors[0]?.path ?? '' });
      question.people = normalizePeople(EMPTY_PEOPLE);
      checked = schema.validate('question', question);
    }
    if (!checked.ok) {
      const first = checked.errors[0];
      throw refuse('internal_error', `question_shape ${first.path || '(根)'} ${first.rule}`);
    }
    await store.writeJson(qRel(id), question);
    questionIndex.set(id, { id, conversationId: conversation.id, at: receivedAt, closed: false, events: eventIdsOf(question) });
    await appendDelivery({ id, conversationId: conversation.id, status: 'waiting', at: receivedAt });
    await recordEvent({
      type: event?.type ?? 'message',
      sourceType: conversation.type,
      conversationId: conversation.id,
      userId: question.requesterUserId,
      webhookEventId: question.webhookEventId,
      isRedelivery: typeof event?.deliveryContext?.isRedelivery === 'boolean' ? event.deliveryContext.isRedelivery : null,
      outcome: 'question_opened',
    });
    let resolve;
    const settled = new Promise((r) => {
      resolve = r;
    });
    waiters.set(id, { event: event ?? null, resolve });
    // 止めた後に書いた質問は、待たずに waiting で解く。
    if (stopped) settle(id, { questionId: id, outcome: 'waiting' });
    return { id, settled };
  }

  // ---- 本体の AI を起こす ----
  function wake(kind, id) {
    const argv = config.answerer?.onItem;
    if (!Array.isArray(argv) || argv.length === 0 || !argv.every((a) => typeof a === 'string' && a.length > 0)) return false;
    const spawnImpl = ctx.ports?.spawnImpl ?? nodeSpawn;
    const env = spawnEnv(ctx.env ?? process.env, {
      AAFC_ITEM_FILE: kind === 'task' ? tRel(id) : qRel(id),
      AAFC_ITEM_KIND: kind,
      AAFC_HOME: home,
    });
    try {
      const child = spawnImpl(argv[0], argv.slice(1), { cwd: home, env, stdio: 'ignore', windowsHide: true, shell: false });
      child?.on?.('error', (err) => log.diag('warn', '答え手の命令を起こせませんでした', { code: err?.code ?? 'ERR' }));
      child?.unref?.();
      return true;
    } catch (err) {
      log.diag('warn', '答え手の命令を起こせませんでした', { code: err?.code ?? 'ERR' });
      return false;
    }
  }

  async function ensureBuildTask(conversation) {
    try {
      await part('people').ensureBuildTask(conversation);
    } catch (err) {
      log.diag('warn', '手番を立てられませんでした', { reason: reasonOf(err) ?? 'internal_error' });
    }
  }

  // 質問(か束ねた行)を書いた直後に hooks.onOpened({ questionId, outcome }) を呼ぶ。受け口はそれを見て ack する。
  function notifyOpened(hooks, value) {
    if (typeof hooks?.onOpened !== 'function') return;
    try {
      hooks.onOpened(value);
    } catch (err) {
      log.diag('warn', '書いた知らせを渡せませんでした', { reason: reasonOf(err) ?? 'internal_error' });
    }
  }

  async function submitFor(event, extras, conversation, hooks) {
    let prep = null;
    const eventId = eventIdOf(event);
    for (let pass = 0; pass < 3; pass += 1) {
      const step = await withConversation(conversation.id, async () => {
        await refreshQuestions();
        // 同じ出来事が既に質問か束ねた行に在れば、書かない(受け口が済みの印を足す前に常駐が止まった再送)。
        const landed = landedIn(conversation.id, eventId);
        if (landed !== null) return { kind: 'landed', id: landed };
        const open = await openQuestionLocked(conversation.id, { refreshed: true });
        if (open) {
          await mergeFollowUp(open, event, conversation);
          return { kind: 'merged', id: open.id };
        }
        if (!prep) return { kind: 'prepare' };
        return { kind: 'created', ...(await createQuestionLocked(event, extras, conversation, prep)) };
      });
      if (step.kind === 'landed') {
        notifyOpened(hooks, { questionId: step.id, outcome: 'duplicate_event' });
        return { questionId: step.id, outcome: 'duplicate_event' };
      }
      if (step.kind === 'merged') {
        notifyOpened(hooks, { questionId: step.id, outcome: 'merged' });
        return { questionId: step.id, outcome: 'merged' };
      }
      if (step.kind === 'prepare') {
        prep = await prepare(event, conversation);
        continue;
      }
      notifyOpened(hooks, { questionId: step.id, outcome: 'question_opened' });
      wake('question', step.id);
      await ensureBuildTask(conversation);
      return step.settled;
    }
    throw refuse('internal_error', 'submit_retry');
  }

  async function submit(event, extras = {}, hooks = {}) {
    try {
      return await submitFor(event, extras, conversationOf(event, extras), hooks);
    } catch (err) {
      const reason = reasonOf(err) ?? 'internal_error';
      log.diag('warn', '質問を書けませんでした', { reason });
      await recordEvent({
        type: event?.type ?? 'message',
        sourceType: extras?.conversation?.type ?? null,
        webhookEventId: event?.webhookEventId ?? null,
        outcome: null,
        error: reason,
        detail: typeof err?.detail === 'string' ? err.detail : null,
      });
      return { questionId: null, outcome: reason };
    }
  }

  // ---- 答えの検査(aafc answer と常駐で同じ) ----
  // 上から順に見て、最初に落ちた所の語で断る(spec/handoff.md §4)。command は aafc answer の時だけ true。
  async function checkAnswer(id, doc, { command }) {
    if (typeof id !== 'string' || !QUESTION_ID.test(id)) throw refuse('item_not_found', 'id_form');
    const question = await store.readJson(qRel(id));
    if (!question) throw refuse('item_not_found');
    if (question.closedAt) throw refuse('question_closed');
    if (store.exists(cRel(id)) || (command && store.exists(aRel(id)))) throw refuse('answer_exists');
    if (!isPlainObject(doc)) throw refuse('answer_invalid', 'not_object');
    if (doc.id !== id) throw refuse('answer_invalid', 'id_mismatch');
    const shape = schema.validate('answer', doc);
    // 本文の長さの上限は answer_too_long、空の本文(根の anyOf)は下の text_empty で断る。
    const errors = shape.errors.filter((e) => !(e.path === 'text' && e.rule === 'maxLength')
      && !(e.path === '' && e.rule === 'anyOf' && typeof doc.text === 'string'));
    if (errors.length > 0) throw refuse('answer_invalid', `${errors[0].path || '(根)'} ${errors[0].rule}`);
    if (doc.text.trim() === '') throw refuse('answer_invalid', 'text_empty');
    if (doc.text.length > ANSWER_CHARS_MAX) throw refuse('answer_too_long', `chars=${doc.text.length} max=${ANSWER_CHARS_MAX}`);
    const delivery = part('delivery');
    const messages = await delivery.splitText(doc.text);
    if (!Array.isArray(messages)) throw refuse('internal_error', 'split_shape');
    if (messages.length > MESSAGES_PER_CALL) throw refuse('answer_too_long', `messages=${messages.length} max=${MESSAGES_PER_CALL}`);
    let mentionCount = 0;
    if (isPlainObject(doc.mentions) && Object.keys(doc.mentions).length > 0) {
      const checked = await part('people').validateMentions({
        conversation: question.conversation,
        text: doc.text,
        mentions: doc.mentions,
        scope: 'reply',
        requesterUserId: question.requesterUserId,
      });
      mentionCount = Number.isInteger(checked?.count) ? checked.count : Object.keys(doc.mentions).length;
    }
    return { question, doc, messages: messages.length, mentionCount };
  }

  function composeAnswer(id, answer) {
    const doc = { schema: 'aafc-answer/1', id, text: answer?.text, answeredAt: clock.iso() };
    const mentions = answer?.mentions;
    if (mentions !== undefined && mentions !== null && !(isPlainObject(mentions) && Object.keys(mentions).length === 0)) doc.mentions = mentions;
    const used = answer?.usedPeople;
    if (used !== undefined && used !== null && !(Array.isArray(used) && used.length === 0)) doc.usedPeople = used;
    return doc;
  }

  async function writeAnswer(id, answer) {
    if (typeof id !== 'string' || !QUESTION_ID.test(id)) throw refuse('item_not_found', 'id_form');
    return store.withLock(`answer-${id}`, async () => {
      const checked = await checkAnswer(id, composeAnswer(id, answer), { command: true });
      await store.writeJson(aRel(id), checked.doc);
      return { file: aRel(id), messages: checked.messages, mentionCount: checked.mentionCount };
    });
  }

  // ---- 答えの取り込み ----
  async function reject(id, err) {
    const reason = reasonOf(err);
    const detail = typeof err?.detail === 'string' ? capUnits(log.redact(err.detail), 200) : null;
    await store.writeJson(rRel(id), { schema: 'aafc-rejection/1', id, kind: 'answer', reason, detail, at: clock.iso() });
    await store.move(aRel(id), raRel(id));
    let question = null;
    try {
      question = await store.readJson(qRel(id));
    } catch {
      question = null;
    }
    await recordEvent({
      type: 'answer',
      sourceType: question?.conversation?.type ?? null,
      conversationId: question?.conversation?.id ?? null,
      outcome: reason,
      detail,
    });
  }

  // 届けて、配達が確定した(Reply・Push・相乗りの待ちへの保存・送れない答えの failed)後にだけ閉じる。
  // 届け方の部品が内部の誤りで投げた時は、回数によらず閉じない。答えは consumed に残り、届け直しの行(retrying)を
  // 配達の記録に書いて、間隔(retryDelayMs)を置いた見回り(常駐を起こした後も)で届け直す。
  // 配達の記録に確定の行が在る答えは、届け方の部品が送らずに返す(2 回 送らない)。
  async function deliverAndClose(id, question, answer) {
    const waiter = waiters.get(id);
    let result;
    try {
      result = await part('delivery').deliverAnswer({ event: waiter?.event ?? null, question, answer });
    } catch (err) {
      const reason = reasonOf(err) ?? 'internal_error';
      let prev;
      try {
        prev = await retryStateOf(id);
      } catch {
        prev = retryMemo.get(id) ?? { count: 0 };
      }
      const at = clock.iso();
      // 送り直しの上限を使った答えは、使い切った事を配達の記録と出来事の記録に 1 回だけ残す。同じ理由が続く間は、
      // 行も出来事も足さず、閉じず、捨てない(status と doctor の黄は出たまま)。結果が変わった時だけ書く。
      if (reason === RETRY_EXHAUSTED && prev.count > 0 && prev.reason === RETRY_EXHAUSTED) {
        retryMemo.set(id, { count: prev.count, lastAt: at, reason });
        try {
          await store.writeJson(retryRel(id), { id, count: prev.count, lastAt: at, reason });
        } catch (writeErr) {
          log.diag('warn', '届け直しの時刻を状態に書けませんでした', { reason: reasonOf(writeErr) ?? 'internal_error' });
        }
        return;
      }
      const count = prev.count + 1;
      retryMemo.set(id, { count, lastAt: at, reason });
      try {
        await appendDelivery({ id, conversationId: question.conversation.id, status: 'retrying', reason, at });
      } catch (writeErr) {
        log.diag('warn', '届け直しの状態を配達の記録に書けませんでした', { reason: reasonOf(writeErr) ?? 'internal_error' });
      }
      log.diag('warn', '答えを届けられませんでした。間隔を置いて届け直します', { reason, attempt: count, nextInMs: retryDelayMs(count) });
      await recordEvent({
        type: 'answer',
        sourceType: question.conversation.type,
        conversationId: question.conversation.id,
        outcome: 'delivery_retrying',
        detail: reason,
      });
      return;
    }
    retryMemo.delete(id);
    await forgetRetry(id);
    try {
      await withConversation(question.conversation.id, () => closeQuestionLocked(id, 'answered'));
    } catch (err) {
      log.diag('warn', '質問を閉じられませんでした', { reason: reasonOf(err) ?? 'internal_error' });
    }
    settle(id, { questionId: id, outcome: typeof result?.status === 'string' ? result.status : 'failed' });
  }

  function startDelivery(id, question, answer) {
    const promise = deliverAndClose(id, question, answer).finally(() => inFlight.delete(id));
    inFlight.set(id, promise);
    return promise;
  }

  // 1 件の答えのファイルを読み、検査して、通れば consumed へ寄せて届け方へ渡す。
  async function importAnswer(id) {
    let accepted = null;
    let rejected = false;
    await store.withLock(`answer-${id}`, async () => {
      const text = await store.readText(aRel(id));
      if (text === null) return;
      if (text.length > ANSWER_FILE_CHARS_MAX) {
        await reject(id, refuse('answer_too_long', 'file_size'));
        rejected = true;
        return;
      }
      let doc;
      try {
        doc = JSON.parse(text);
      } catch {
        // 書きかけを読んだ時のために、1 回は見送る。次の見回りでも読めなければ形の違いとして断る。
        const strikes = (parseStrikes.get(id) ?? 0) + 1;
        if (strikes < 2) {
          parseStrikes.set(id, strikes);
          return;
        }
        parseStrikes.delete(id);
        await reject(id, refuse('answer_invalid', 'json'));
        rejected = true;
        return;
      }
      parseStrikes.delete(id);
      let checked;
      try {
        checked = await checkAnswer(id, doc, { command: false });
      } catch (err) {
        if (!REFUSAL_SET.has(reasonOf(err))) throw err;
        await reject(id, err);
        rejected = true;
        return;
      }
      await store.move(aRel(id), cRel(id));
      accepted = { question: checked.question, doc };
    });
    if (rejected) return { kind: 'rejected' };
    if (!accepted) return { kind: 'none' };
    return { kind: 'accepted', promise: startDelivery(id, accepted.question, accepted.doc) };
  }

  // 取り込みの途中で止まった質問(答えは consumed に在るが、まだ閉じていない)を続ける。
  async function recoverConsumed(id) {
    const question = await store.readJson(qRel(id));
    if (!question || question.closedAt) return null;
    const answer = await store.readJson(cRel(id));
    if (!answer) return null;
    const status = await latestDeliveryStatus(id);
    if (TERMINAL_DELIVERY.has(status)) {
      // 配達は確定済み(送った後に止まった・届け方が確定の後に投げた)。送らずに閉じる。
      await withConversation(question.conversation.id, () => closeQuestionLocked(id, 'answered'));
      retryMemo.delete(id);
      await forgetRetry(id);
      settle(id, { questionId: id, outcome: status });
      return { promise: Promise.resolve() };
    }
    // 届け直しの間隔の前は叩かない。
    const retry = await retryStateOf(id);
    const delay = retry.reason === RETRY_EXHAUSTED ? RETRY_MAX_MS : retryDelayMs(retry.count);
    if (retry.count > 0 && clock.nowMs() < timeOf(retry.lastAt) + delay) return null;
    return { promise: startDelivery(id, question, answer) };
  }

  async function expireQuestions() {
    let closedCount = 0;
    for (const entry of [...questionIndex.values()]) {
      if (entry.closed || inFlight.has(entry.id) || answerPresent(entry.id)) continue;
      if (clock.nowMs() - timeOf(entry.at) <= settings.waitLimitMs) continue;
      const closed = await withConversation(entry.conversationId, async () => {
        const current = await store.readJson(qRel(entry.id));
        if (!current || current.closedAt || answerPresent(entry.id) || !expired(current)) return null;
        return closeQuestionLocked(entry.id, 'answer_timeout');
      });
      if (closed) {
        await recordTimeout(closed);
        closedCount += 1;
      }
    }
    return closedCount;
  }

  async function runCycle() {
    const stats = { imported: 0, rejected: 0, recovered: 0, timedOut: 0 };
    const pending = [];
    await refreshQuestions();
    for (const name of await store.list('state/answers')) {
      const m = QUESTION_FILE.exec(name);
      if (!m || inFlight.has(m[1])) continue;
      try {
        const result = await importAnswer(m[1]);
        if (result.kind === 'accepted') {
          stats.imported += 1;
          pending.push(result.promise);
        } else if (result.kind === 'rejected') {
          stats.rejected += 1;
        }
      } catch (err) {
        warnOnce(`import:${m[1]}:${reasonOf(err) ?? 'internal_error'}`, '答えを取り込めませんでした。次の見回りでやり直します', {
          reason: reasonOf(err) ?? 'internal_error',
        });
      }
    }
    for (const entry of [...questionIndex.values()]) {
      if (entry.closed || inFlight.has(entry.id) || !store.exists(cRel(entry.id))) continue;
      try {
        const recovered = await recoverConsumed(entry.id);
        if (recovered) {
          stats.recovered += 1;
          pending.push(recovered.promise);
        }
      } catch (err) {
        warnOnce(`recover:${entry.id}`, '取り込みの途中の質問を続けられませんでした', { reason: reasonOf(err) ?? 'internal_error' });
      }
    }
    stats.timedOut = await expireQuestions();
    return { stats, pending };
  }

  async function poll() {
    const { stats, pending } = await runCycle();
    await Promise.allSettled(pending);
    return stats;
  }

  async function runCycleSafe() {
    try {
      await runCycle();
    } catch (err) {
      warnOnce(`cycle:${reasonOf(err) ?? 'internal_error'}`, '見回りが止まりました。次の見回りでやり直します', {
        reason: reasonOf(err) ?? 'internal_error',
      });
    }
  }

  function schedule() {
    if (!running) return;
    timer = setTimeout(() => {
      cycleRunning = runCycleSafe().finally(() => {
        cycleRunning = null;
        schedule();
      });
    }, settings.pollMs);
    timer.unref?.();
  }

  async function start() {
    if (running) return;
    running = true;
    stopped = false;
    cycleRunning = runCycleSafe().finally(() => {
      cycleRunning = null;
    });
    await cycleRunning;
    schedule();
  }

  async function stop() {
    running = false;
    stopped = true;
    if (timer) clearTimeout(timer);
    timer = null;
    await (cycleRunning ?? Promise.resolve());
    await Promise.allSettled([...inFlight.values()]);
    for (const id of [...waiters.keys()]) settle(id, { questionId: id, outcome: 'waiting' });
  }

  // ---- 読む口 ----
  async function nextOpenItem({ kind = 'any' } = {}) {
    if (!['question', 'task', 'any'].includes(kind)) throw refuse('usage_invalid', 'kind');
    const found = [];
    if (kind !== 'task') {
      await refreshQuestions();
      for (const entry of questionIndex.values()) {
        if (entry.closed || answerPresent(entry.id)) continue;
        const item = await store.readJson(qRel(entry.id));
        if (!item || item.closedAt) continue;
        found.push({ kind: 'question', id: entry.id, file: qRel(entry.id), item, at: item.receivedAt });
      }
    }
    if (kind !== 'question') {
      await refreshTasks();
      for (const entry of taskIndex.values()) {
        if (entry.closed) continue;
        const item = await store.readJson(tRel(entry.id));
        if (!item || item.closedAt) continue;
        found.push({ kind: 'task', id: entry.id, file: tRel(entry.id), item, at: item.createdAt });
      }
    }
    if (found.length === 0) return null;
    found.sort(byTimeThenId);
    const first = found[0];
    return { kind: first.kind, id: first.id, file: first.file, item: first.item };
  }

  async function getItem(id) {
    if (typeof id !== 'string') return null;
    if (QUESTION_ID.test(id)) {
      const item = await store.readJson(qRel(id));
      if (!item) return null;
      const answer = (await store.readJson(aRel(id))) ?? (await store.readJson(cRel(id)));
      const rejection = await store.readJson(rRel(id));
      let state = 'open';
      if (item.closedAt) state = item.closeReason === 'answered' ? 'answered' : 'closed';
      else if (answer) state = 'answered';
      return { kind: 'question', id, file: qRel(id), state, item, answer: answer ?? null, rejection: rejection ?? null };
    }
    if (TASK_ID.test(id)) {
      const item = await store.readJson(tRel(id));
      if (!item) return null;
      return { kind: 'task', id, file: tRel(id), state: item.closedAt ? 'closed' : 'open', item, answer: null, rejection: null };
    }
    return null;
  }

  // ---- 手番 ----
  async function createTask(conversation, payload = {}) {
    const conv = {
      type: ['user', 'group', 'room'].includes(conversation?.type) ? conversation.type : 'user',
      id: conversation?.id,
      name: typeof conversation?.name === 'string' ? capUnits(conversation.name, NAME_MAX) : null,
    };
    if (typeof conv.id !== 'string' || !CONVERSATION_ID.test(conv.id)) throw refuse('store_error', 'task_conversation_form');
    const result = await withConversation(conv.id, async () => {
      await refreshTasks();
      for (const entry of taskIndex.values()) {
        if (entry.closed || entry.conversationId !== conv.id) continue;
        const open = await store.readJson(tRel(entry.id));
        if (open && !open.closedAt) return { id: entry.id, created: false };
      }
      const id = clock.newId('t');
      const context = isPlainObject(payload.context) ? payload.context : {};
      const doc = {
        schema: 'aafc-task/1',
        id,
        kind: 'task',
        task: 'people-build',
        createdAt: clock.iso(),
        conversation: conv,
        context: { ...context, text: typeof context.text === 'string' ? context.text : '' },
        roster: Array.isArray(payload.roster) ? payload.roster : [],
        people: Array.isArray(payload.people) ? payload.people : [],
        closedAt: null,
      };
      const checked = schema.validate('task', doc);
      if (!checked.ok) throw refuse('store_error', `task_shape ${checked.errors[0].path || '(根)'} ${checked.errors[0].rule}`);
      await store.writeJson(tRel(id), doc);
      taskIndex.set(id, { id, conversationId: conv.id, at: doc.createdAt, closed: false });
      return { id, created: true };
    });
    if (result.created) wake('task', result.id);
    return result;
  }

  async function closeTask(id) {
    if (typeof id !== 'string' || !TASK_ID.test(id)) throw refuse('item_not_found', 'id_form');
    const first = await store.readJson(tRel(id));
    if (!first || typeof first.conversation?.id !== 'string') throw refuse('item_not_found');
    return withConversation(first.conversation.id, async () => {
      const current = await store.readJson(tRel(id));
      if (!current) throw refuse('item_not_found');
      if (current.closedAt) return { changed: false, closedAt: current.closedAt };
      const closedAt = clock.iso();
      await store.writeJson(tRel(id), { ...current, closedAt });
      markClosed(taskIndex, current, 'createdAt');
      return { changed: true, closedAt };
    });
  }

  return Object.freeze({
    start,
    stop,
    submit,
    nextOpenItem,
    getItem,
    writeAnswer,
    createTask,
    closeTask,
    poll,
    settings,
  });
}

// 命令(wait・show・task)が、置き場だけを使って部品を組み立てる口。ほかの部品は渡さない。
// config を渡せば、それを使う(命令は parts/app.mjs の loadCommandConfig で読んで渡す)。
export async function openHandoff(cmd, { parts = {}, ports = {}, config: given = null } = {}) {
  const { core } = cmd;
  const store = core.createStore(cmd.home);
  const clock = core.createClock({ home: cmd.home, env: cmd.env });
  const schema = core.createSchema();
  const log = core.createLog({ store, clock, schema, stderr: cmd.stdio.stderr, home: cmd.home });
  let config = given;
  if (config === null) {
    try {
      config = await core.loadConfig(cmd.home, { store, schema });
    } catch (err) {
      if (err?.reason !== 'config_invalid') throw err;
      config = core.defaultConfig();
    }
  }
  const ctx = { home: cmd.home, config, store, clock, log, reasons: core.reasons, schema, hmac: core.hmac, ports, parts, secrets: {}, env: cmd.env };
  return { handoff: createHandoff(ctx), ctx };
}
