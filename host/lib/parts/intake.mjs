// 受け口(spec/access-control.md §1・spec/bridge-protocol.md): 封筒の署名 → 重複 → 出来事ごとの振り分け → 出来事の記録。
// 重複の控えは「済み」の印。出来事の行き先(質問か束ねた行・許可リストや名簿の変更・反応しない決め)を書いた後にだけ足す。
// 途中で常駐が止まった出来事は控えに無いので、再送を普通に扱う(質問を 2 つ書かない事は handoff が出来事の番号で守る)。
// ack を返してよいのは、控えと出来事の記録を書いた後。質問の答えは待たない。
// 封筒 1 つの待ちの上限(橋の ack の待ち 10 秒より短く)を越えたら nack し、再送を待つ。
export const SUBMIT_WAIT_MS = 8000;

const SEEN_DIR = 'state/seen-events';
const SEEN_DAYS = 3;
const EVENT_ID_PATTERN = /^[\x21-\x7e]{1,200}$/;
const EVENT_TYPE_PATTERN = /^[A-Za-z]{1,40}$/;
const USER_ID_PATTERN = /^U[0-9a-f]{32}$/;
const CONVERSATION_ID_PATTERN = {
  user: /^U[0-9a-f]{32}$/,
  group: /^C[0-9a-f]{32}$/,
  room: /^R[0-9a-f]{32}$/,
};
const DAY_MS = 24 * 60 * 60 * 1000;

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function reasonOf(err, reasons) {
  return err && typeof err.reason === 'string' && reasons.isReason(err.reason) ? err.reason : 'internal_error';
}

// 失敗の詳しさは、理由の語に添えた短い文か、例外の種類の名前だけ(値を含めない)。
function detailOf(err) {
  if (err && typeof err.reason === 'string') return typeof err.detail === 'string' ? err.detail : null;
  return typeof err?.name === 'string' ? err.name : null;
}

// 同じ鍵の仕事を、来た順に 1 つずつ流す(同じ会話の発話の順と、同じ出来事の同時の再送を守る)。
function createKeyedSerial() {
  const tails = new Map();
  return (key, task) => {
    const previous = tails.get(key) ?? Promise.resolve();
    const run = previous.then(() => task());
    const tail = run.then(
      () => {},
      () => {},
    );
    tails.set(key, tail);
    tail.then(() => {
      if (tails.get(key) === tail) tails.delete(key);
    });
    return run;
  };
}

export function createIntake(ctx) {
  const { store, clock, log, hmac, reasons, config } = ctx;
  const waitMs = Number.isInteger(ctx.submitWaitMs) && ctx.submitWaitMs >= 0 ? ctx.submitWaitMs : SUBMIT_WAIT_MS;
  const serial = createKeyedSerial();
  const seenSerial = createKeyedSerial();
  // 質問を書いている途中の出来事(番号 → 印)。nack の後の再送は、同じ印の続きを待つ(質問を 2 つ書かない)。
  const inFlight = new Map();

  function part(name) {
    const found = ctx.parts?.[name];
    if (!found) throw new TypeError(`部品 ${name} が渡されていません`);
    return found;
  }

  // ---- 重複の控え(1 行に出来事の番号 1 つ・今日と前の 2 日) ----
  function dayOf(offsetDays) {
    return new Date(clock.nowMs() - offsetDays * DAY_MS).toISOString().slice(0, 10);
  }

  async function hasSeen(id) {
    for (let back = 0; back < SEEN_DAYS; back += 1) {
      const text = await store.readText(`${SEEN_DIR}/${dayOf(back)}.txt`);
      if (text !== null && text.split('\n').includes(id)) return true;
    }
    return false;
  }

  // 控えに足すのは 1 つずつ・在れば足さない(同じ出来事の済みの印を 2 行 書かない)。
  async function commitSeen(id) {
    await seenSerial('seen', async () => {
      if (await hasSeen(id)) return;
      await store.appendLine(`${SEEN_DIR}/${dayOf(0)}.txt`, id);
    });
  }

  // ---- 出来事の記録 ----
  async function record(fields) {
    await log.event({ at: clock.iso(), ...fields });
  }

  function describe(raw) {
    const event = isObject(raw) ? raw : {};
    const source = isObject(event.source) ? event.source : {};
    const sourceType = ['user', 'group', 'room'].includes(source.type) ? source.type : null;
    const rawConversation = sourceType === 'group' ? source.groupId : sourceType === 'room' ? source.roomId : source.userId;
    const conversationId =
      sourceType !== null && typeof rawConversation === 'string' && CONVERSATION_ID_PATTERN[sourceType].test(rawConversation)
        ? rawConversation
        : null;
    return {
      event,
      type: typeof event.type === 'string' && EVENT_TYPE_PATTERN.test(event.type) ? event.type : 'unknown',
      sourceType,
      conversationId,
      userId: typeof source.userId === 'string' && USER_ID_PATTERN.test(source.userId) ? source.userId : null,
      webhookEventId: typeof event.webhookEventId === 'string' && EVENT_ID_PATTERN.test(event.webhookEventId) ? event.webhookEventId : null,
      isRedelivery: typeof event.deliveryContext?.isRedelivery === 'boolean' ? event.deliveryContext.isRedelivery : null,
    };
  }

  function row(d, fields) {
    return {
      type: d.type,
      sourceType: d.sourceType,
      conversationId: d.conversationId,
      userId: d.userId,
      webhookEventId: d.webhookEventId,
      isRedelivery: d.isRedelivery,
      ...fields,
    };
  }

  // ---- 質問へ進める ----
  async function extrasFor(conversation) {
    let saved = null;
    try {
      saved = conversation.id === null ? null : await store.readJson(`state/conversations/${conversation.id}.json`);
    } catch {
      saved = null;
    }
    const style = saved?.speechStyle === 'formal' || saved?.speechStyle === 'casual'
      ? saved.speechStyle
      : conversation.type === 'user'
        ? config.style.direct
        : config.style.group;
    let name = null;
    const fetchedMs = Date.parse(saved?.name?.fetchedAt ?? '');
    const lifeMs = config.retention.lineProfileHours * 60 * 60 * 1000;
    if (typeof saved?.name?.value === 'string' && Number.isFinite(fetchedMs) && clock.nowMs() - fetchedMs <= lifeMs) {
      name = saved.name.value;
    }
    return { conversation: { type: conversation.type, id: conversation.id, name }, speechStyle: style };
  }

  // handoff.submit は、新しい質問では答えを届けるまで解けない。質問(か束ねた行)を書いた時に onOpened で知らせる。
  // 返りの questionId が null の時だけ、書けなかった印。
  function written(res) {
    return res?.state === 'done' && res.value !== null && typeof res.value === 'object' && res.value.questionId !== null;
  }

  // 質問を書く仕事を 1 つ始める。書けたら(待ちの上限を越えた後でも)控えに足す。
  // first は書いた知らせか submit の返りで解ける。settled は控えに足した後に { res, commitError } で解ける
  // (控えに足せなかった時は commitError に例外)。
  function startOpen(id, raw, extras) {
    const entry = { result: null };
    let opened;
    const signal = new Promise((resolve) => {
      opened = resolve;
    });
    const returned = Promise.resolve()
      .then(() => part('handoff').submit(raw, extras, { onOpened: (value) => opened(value) }))
      .then(
        (value) => ({ state: 'done', value }),
        (error) => ({ state: 'failed', error }),
      );
    const first = Promise.race([signal.then((value) => ({ state: 'done', value })), returned]);
    entry.first = first;
    // 書いた知らせの後に投げた時は、行は handoff の側が書く。受け口は診断の行だけ残す。
    returned.then((res) => {
      if (res.state === 'failed' && entry.result !== null && entry.result.state === 'done') {
        log.diag('warn', 'submit_failed', { reason: reasonOf(res.error, reasons) });
      }
    });
    entry.settled = first.then(async (res) => {
      entry.result = res;
      if (!written(res)) return { res, commitError: null };
      try {
        await commitSeen(id);
        return { res, commitError: null };
      } catch (err) {
        log.diag('warn', 'seen_mark_failed', { reason: reasonOf(err, reasons) });
        return { res, commitError: err };
      }
    });
    entry.settled.finally(() => {
      if (inFlight.get(id) === entry) inFlight.delete(id);
    });
    inFlight.set(id, entry);
    return entry;
  }

  async function openQuestion(raw, conversation, d) {
    const id = d.webhookEventId;
    d.question = true;
    // 書いている途中の同じ出来事(nack の後の再送)は、同じ書き込みの続きを待つ(質問を 2 つ書かない・済みと答えて捨てない)。
    const entry = inFlight.get(id) ?? startOpen(id, raw, await extrasFor(conversation));
    let timer;
    const waited = new Promise((resolve) => {
      timer = setTimeout(() => resolve(null), Math.max(0, d.deadline - performance.now()));
    });
    // 待ちの上限で区切るのは、質問を書き終えるまで。控えへの 1 行の追記は、書けた後に区切らずに待つ。
    const res = await Promise.race([entry.first, waited]);
    clearTimeout(timer);
    // 質問の出来事の行(question_opened・merged・書けなかった時の error)は handoff が書く。受け口は行を足さない。
    // 書いた知らせの前に submit が投げた時だけ、受け口が error の行を書く。
    if (res === null) {
      d.recordedByHandoff = true;
      log.diag('warn', 'question_write_timeout', { waitMs });
      throw Object.assign(new Error('question_write_timeout'), { reason: 'question_write_timeout', detail: 'submit_wait' });
    }
    if (res.state === 'failed') throw res.error;
    d.recordedByHandoff = true;
    if (!written(res)) {
      const word = typeof res.value?.outcome === 'string' && reasons.isReason(res.value.outcome) ? res.value.outcome : 'internal_error';
      throw Object.assign(new Error(word), { reason: word, detail: 'submit' });
    }
    // 書けたが控えに足せなかった: nack して再送を待つ(再送は handoff が出来事の番号で見分け、質問を 2 つ書かない)。
    const { commitError } = await entry.settled;
    if (commitError !== null) throw commitError;
    // 同じ出来事が既に質問か束ねた行に在った(前の常駐が控えに足す前に止まった)。この受け取りの行は受け口が書く。
    if (res.value.outcome === 'duplicate_event') {
      d.recordedByHandoff = false;
      return 'duplicate_event';
    }
    return res.value.outcome === 'merged' ? 'merged' : 'question_opened';
  }

  // 名簿に人が足された後の手番(spec/people.md §3 の 2)。ack を遅らせないよう、待たずに流す。
  function scheduleBuildTask(d, conversation) {
    if ((d.sourceType !== 'group' && d.sourceType !== 'room') || d.conversationId === null) return;
    const people = ctx.parts?.people;
    if (typeof people?.ensureBuildTask !== 'function') return;
    Promise.resolve()
      .then(async () => {
        const extras = await extrasFor(conversation ?? { type: d.sourceType, id: d.conversationId });
        await people.ensureBuildTask(extras.conversation);
      })
      .catch((err) => log.diag('warn', 'build_task_failed', { reason: reasonOf(err, reasons) }));
  }

  async function message(d) {
    const raw = d.event;
    if (raw.message?.type !== 'text' || typeof raw.message.text !== 'string') return 'unsupported_message_type';
    if (d.sourceType === null) return 'unsupported_event_type';
    const decision = await part('access').decide(raw);
    scheduleBuildTask(d, decision.conversation);
    if (decision.verdict === 'question') return openQuestion(raw, decision.conversation, d);
    const word = decision.outcome;
    return typeof word === 'string' && reasons.isReason(word) ? word : 'not_allowed';
  }

  async function members(d) {
    const raw = d.event;
    if ((d.sourceType !== 'group' && d.sourceType !== 'room') || d.conversationId === null) return 'unsupported_event_type';
    const listed = d.type === 'memberJoined' ? raw.joined?.members : raw.left?.members;
    const ids = (Array.isArray(listed) ? listed : [])
      .filter((m) => isObject(m) && m.type === 'user' && typeof m.userId === 'string' && USER_ID_PATTERN.test(m.userId))
      .map((m) => m.userId);
    const acc = await part('access').list();
    const allowed = (d.sourceType === 'group' ? acc.groups : acc.rooms).includes(d.conversationId);
    if (!allowed) return 'not_allowed';
    if (ids.length > 0) {
      const conversation = { type: d.sourceType, id: d.conversationId };
      const order = {
        at: Number.isFinite(raw.timestamp) ? raw.timestamp : null,
        eventId: typeof raw.webhookEventId === 'string' ? raw.webhookEventId : null,
      };
      if (d.type === 'memberJoined') {
        await part('people').memberJoined(conversation, ids, order);
        scheduleBuildTask(d, conversation);
      } else await part('people').memberLeft(conversation, ids, order);
    }
    return 'roster_updated';
  }

  // 出来事 1 つの振り分け(重複と standby を見た後)。返りは出来事の記録の outcome。
  async function dispatch(d) {
    const raw = d.event;
    switch (d.type) {
      case 'follow': {
        if (d.sourceType !== 'user' || d.userId === null) return 'unsupported_event_type';
        return (await part('access').onFollow(raw)).outcome;
      }
      case 'unfollow':
        return 'unfollowed';
      case 'join': {
        if ((d.sourceType !== 'group' && d.sourceType !== 'room') || d.conversationId === null) return 'unsupported_event_type';
        return (await part('access').onJoin(raw)).outcome;
      }
      case 'leave': {
        if ((d.sourceType !== 'group' && d.sourceType !== 'room') || d.conversationId === null) return 'unsupported_event_type';
        return (await part('access').onLeave(raw)).outcome;
      }
      case 'memberJoined':
      case 'memberLeft':
        return members(d);
      case 'message':
        return message(d);
      default:
        return 'unsupported_event_type';
    }
  }

  async function recordSafely(d, fields) {
    try {
      await record(row(d, fields));
      return null;
    } catch (err) {
      const error = reasonOf(err, reasons);
      log.diag('warn', 'event_record_failed', { reason: error });
      return error;
    }
  }

  // 出来事 1 つ。失敗(error が在る)の時は ack を false にする。
  // 控えに足すのは、振り分けが行き先を書き終えた後(質問の出来事は startOpen の中)。途中で失敗したら控えに足さず、再送を待つ。
  // 控えに足した後に記録だけ書けなかった時は nack する(再送は duplicate_event で、同じ出来事に 2 回 答えない)。
  async function handleOne(raw, deadline) {
    const d = describe(raw);
    d.deadline = deadline;
    d.question = false;
    if (d.webhookEventId === null) {
      const error = await recordSafely(d, { outcome: 'unsupported_event_type', detail: 'webhookEventId' });
      return { d, outcome: 'unsupported_event_type', error };
    }
    let outcome;
    try {
      if (await hasSeen(d.webhookEventId)) {
        outcome = 'duplicate_event';
      } else {
        outcome = d.event.mode === 'standby' ? 'standby_ignored' : await dispatch(d);
        if (!d.question) await commitSeen(d.webhookEventId);
      }
    } catch (err) {
      const error = reasonOf(err, reasons);
      if (!d.recordedByHandoff) await recordSafely(d, { outcome: null, error, detail: detailOf(err) });
      return { d, outcome: null, error };
    }
    if (d.recordedByHandoff) return { d, outcome, error: null };
    const error = await recordSafely(d, { outcome });
    return { d, outcome, error };
  }

  async function handleEnvelope(received) {
    const { body, signature } = isObject(received) ? received : {};
    const secret = ctx.secrets?.bridge;
    const verified =
      typeof secret === 'string' && secret.length > 0 && typeof body === 'string' && hmac.verifySignature(secret, body, signature);
    const envelope = { type: 'envelope', sourceType: null, conversationId: null, userId: null, webhookEventId: null, isRedelivery: null };
    if (!verified) {
      try {
        await record({ ...envelope, outcome: 'envelope_signature_invalid' });
      } catch {
        log.diag('warn', 'event_record_failed', { reason: 'envelope_signature_invalid' });
      }
      return { ack: false, reason: 'envelope_signature_invalid', results: [] };
    }

    let parsed = null;
    try {
      parsed = JSON.parse(body);
    } catch {
      parsed = null;
    }
    if (!isObject(parsed) || !Array.isArray(parsed.events)) {
      try {
        await record({ ...envelope, outcome: 'unsupported_event_type' });
      } catch {
        return { ack: false, reason: 'store_error', results: [] };
      }
      return { ack: true, reason: null, results: [] };
    }

    const results = [];
    let failure = null;
    // 封筒 1 つの待ちの上限(質問を書き終えるのを待つ時間の合計)。経った時間で数える。
    const deadline = performance.now() + waitMs;
    for (const raw of parsed.events) {
      const key = describe(raw).conversationId ?? 'none';
      const done = await serial(key, () => handleOne(raw, deadline));
      const item = { webhookEventId: done.d.webhookEventId, type: done.d.type, outcome: done.outcome };
      if (done.error !== null) {
        item.error = done.error;
        failure = failure ?? done.error;
      }
      results.push(item);
    }
    return { ack: failure === null, reason: failure, results };
  }

  return Object.freeze({ handleEnvelope });
}
