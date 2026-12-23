// 模擬の LINE: Webhook の送り手・Messaging API・管理の画面の代わりを、1 つの process で務める。
// Node.js の標準だけ(依存 0)。本物の LINE には何も送らない。口の一覧は README.md。
//
// 3 つの顔:
//   1. API の口      本物と同じ経路と形(token の発行・返信・Push・グループ・bot の情報・上限・Webhook の設定)
//   2. 世界を動かす口  利用者とグループを作る・友だち追加・招待・入退出・発話・再送・時刻を進める
//   3. 管理の画面の代わり チャネルを作る・公開鍵を登録する・Webhook の利用と参加の許可を切り替える
// 経路の文字列は、区切りごとに分けた配列で持つ(絶対 path の形をファイルに並べない)。

import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const LOOPBACK = ['127', '0', '0', '1'].join('.');
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const REPLY_WINDOW_MS = 60 * 1000;
const REPLY_REDELIVERY_LIMIT_MS = 20 * 60 * 1000;
const RETRY_KEY_KEEP_MS = 24 * 60 * 60 * 1000;
const JWT_LIFETIME_MAX_S = 30 * 60;
const TOKEN_LIFETIME_MAX_S = 30 * 24 * 60 * 60;
const TOKENS_PER_CHANNEL_MAX = 30;
const TEXT_MAX = 5000;
const MESSAGES_MAX = 5;
const MENTIONS_MAX = 20;
const SUBSTITUTION_MAX = 100;
const BODY_MAX_BYTES = 2 * 1024 * 1024;
const OFFICIAL_AUDIENCE = 'https://api.line.me/';
const ASSERTION_TYPE = 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer';
const UUID_FORM = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ID_FORM = { U: /^U[0-9a-f]{32}$/, C: /^C[0-9a-f]{32}$/, R: /^R[0-9a-f]{32}$/ };
const API_NAMES = ['groupSummary', 'groupMemberCount', 'groupMemberProfile'];

/** 模擬が断る時の誤り。reason は理由の語(英小文字と _)。 */
export class SimError extends Error {
  constructor(reason, detail = '', status = 400) {
    super(reason + (detail ? ': ' + detail : ''));
    this.name = 'SimError';
    this.reason = reason;
    this.detail = detail;
    this.status = status;
  }
}

/** API の口が返す HTTP の誤り(本物の形の本文を持つ)。 */
class HttpError extends Error {
  constructor(status, body, headers = {}) {
    super('http ' + status);
    this.status = status;
    this.body = body;
    this.headers = headers;
  }
}

// ------------------------------------------------------------------ ID と乱数(種を渡せば同じ並びになる)

function createIds(seed) {
  const base = seed == null ? crypto.randomBytes(16).toString('hex') : String(seed);
  const counters = new Map();
  const digest = (kind) => {
    const n = (counters.get(kind) || 0) + 1;
    counters.set(kind, n);
    return crypto.createHash('sha256').update(base + ':' + kind + ':' + n).digest();
  };
  const hex32 = (kind) => digest(kind).subarray(0, 16).toString('hex');
  const bigOf = (kind) => BigInt('0x' + digest(kind).subarray(0, 8).toString('hex'));
  return {
    seeded: seed != null,
    user: () => 'U' + hex32('user'),
    bot: () => 'U' + hex32('bot'),
    group: () => 'C' + hex32('group'),
    room: () => 'R' + hex32('room'),
    channelId: () => String(10n ** 9n + (bigOf('channel') % (9n * 10n ** 9n))),
    messageId: () => String(10n ** 17n + (bigOf('message') % (9n * 10n ** 17n))),
    secret: () => hex32('secret'),
    kid: () => hex32('kid'),
    replyToken: () => hex32('reply'),
    requestId: () => {
      const h = hex32('request');
      return [h.slice(0, 8), h.slice(8, 12), h.slice(12, 16), h.slice(16, 20), h.slice(20, 32)].join('-');
    },
    quoteToken: () => digest('quote').toString('base64url').slice(0, 40),
    accessToken: () => digest('access').toString('base64url'),
    basicId: () => '@' + digest('basic').toString('hex').slice(0, 3) + 'x' + digest('basic2').toString('hex').slice(0, 4),
    eventId: (ms) => {
      let t = Math.floor(ms);
      let head = '';
      for (let i = 0; i < 10; i += 1) {
        head = CROCKFORD[t % 32] + head;
        t = Math.floor(t / 32);
      }
      const bytes = digest('event');
      let tail = '';
      for (let i = 0; i < 16; i += 1) tail += CROCKFORD[bytes[i] % 32];
      return head + tail;
    },
  };
}

function b64url(buf) {
  return Buffer.from(buf).toString('base64url');
}

function fromB64url(text) {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]*$/.test(text)) return null;
  return Buffer.from(text, 'base64url');
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function charCount(text) {
  return Array.from(text).length;
}

// ------------------------------------------------------------------ メッセージの検査(テキストとテキスト v2)

function parseBraces(text) {
  const keys = [];
  const errors = [];
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '{') {
      if (text[i + 1] === '{') {
        i += 2;
        continue;
      }
      const j = text.indexOf('}', i + 1);
      if (j < 0) {
        errors.push('the braces are not paired');
        break;
      }
      const key = text.slice(i + 1, j);
      if (!/^[A-Za-z0-9_]{1,20}$/.test(key)) errors.push('the name between braces is invalid');
      keys.push(key);
      i = j + 1;
    } else if (c === '}') {
      if (text[i + 1] === '}') {
        i += 2;
        continue;
      }
      errors.push('the braces are not paired');
      i += 1;
    } else {
      i += 1;
    }
  }
  return { keys, errors };
}

// ------------------------------------------------------------------ 本体

// 「Webhook の再送」が入のチャネルの、2xx でなかった出来事の送り直し(模擬の中の決め。実機の回数と間隔は公開されていない)。
export const REDELIVERY_INTERVAL_MS = 60000;
export const REDELIVERY_MAX = 3;

export class LineSim {
  constructor(options = {}) {
    this.options = options;
    this.ids = createIds(options.seed);
    this.baseClock = options.clock || (() => Date.now());
    this.offsetMs = 0;
    this.fetchImpl = options.fetchImpl || ((...args) => globalThis.fetch(...args));
    this.webhookTimeoutMs = options.webhookTimeoutMs || 10000;
    this.allowHttpEndpoint = options.allowHttpEndpoint !== false;
    this.monthUtcOffsetMinutes = options.monthUtcOffsetMinutes == null ? 540 : options.monthUtcOffsetMinutes;
    this.audience = options.audience || OFFICIAL_AUDIENCE;
    this.workDir = options.workDir || null;
    this.ownsWorkDir = false;
    this.channels = new Map();
    this.users = new Map();
    this.chats = new Map();
    this.keys = new Map();
    this.accessTokens = new Map();
    this.replyTokens = new Map();
    this.events = new Map();
    this.eventOrder = [];
    this.sentLog = [];
    this.requestLog = [];
    this.retryKeys = new Map();
    this.failures = [];
    this.pendingRedeliveries = new Map();
    this.server = null;
    this.host = null;
    this.port = null;
    this.seq = 0;
  }

  // ---------------------------------------------------------------- 時刻

  now() {
    return this.baseClock() + this.offsetMs;
  }

  /** 時刻を進める(ミリ秒)。返信のトークンの窓・token の期限・月の区切りが、この時刻で動く。 */
  advance(ms) {
    if (!Number.isFinite(ms) || ms < 0) throw new SimError('bad_argument', 'ms must be a number of zero or more');
    this.offsetMs += ms;
    return { nowMs: this.now() };
  }

  monthKey(ms = this.now()) {
    const shifted = new Date(ms + this.monthUtcOffsetMinutes * 60000);
    return shifted.toISOString().slice(0, 7);
  }

  // ---------------------------------------------------------------- 管理の画面の代わり

  channel(channelId) {
    const ch = this.channels.get(String(channelId));
    if (!ch) throw new SimError('unknown_channel', 'channel not found', 404);
    return ch;
  }

  createChannel({ displayName = 'アシスタント', useWebhook = false, allowJoinGroups = false, secret = null } = {}) {
    // 置いた受け取り役と合わせる時だけ、チャネルシークレットを外から渡す(32 字の 16 進)。
    if (secret !== null && secret !== undefined && (typeof secret !== 'string' || !/^[0-9a-f]{32}$/.test(secret))) {
      throw new SimError('bad_argument', 'secret must be 32 lowercase hex characters');
    }
    const ch = {
      id: this.ids.channelId(),
      secret: typeof secret === 'string' ? secret : this.ids.secret(),
      botUserId: this.ids.bot(),
      basicId: this.ids.basicId(),
      displayName,
      useWebhook: Boolean(useWebhook),
      webhookRedelivery: false,
      allowJoinGroups: Boolean(allowJoinGroups),
      endpoint: null,
      friends: new Map(),
      quota: { type: 'limited', value: 200 },
      usage: new Map(),
      unavailable: new Set(),
      kids: [],
    };
    this.channels.set(ch.id, ch);
    return { channelId: ch.id, botUserId: ch.botUserId, basicId: ch.basicId, displayName: ch.displayName };
  }

  /** 試験だけが読む(画面には出さない)。人の役は writeChannelSecretFile でファイルへ受け取る。 */
  channelSecret(channelId) {
    return this.channel(channelId).secret;
  }

  describeChannel(channelId) {
    const ch = this.channel(channelId);
    return {
      channelId: ch.id,
      botUserId: ch.botUserId,
      basicId: ch.basicId,
      displayName: ch.displayName,
      useWebhook: ch.useWebhook,
      webhookRedelivery: ch.webhookRedelivery,
      allowJoinGroups: ch.allowJoinGroups,
      webhookEndpoint: ch.endpoint,
      kids: [...ch.kids],
      quota: { ...ch.quota },
      unavailableApis: [...ch.unavailable].sort(),
    };
  }

  /** 公開鍵(JWK)を登録して kid を返す。kid 入り・RSA でない・2048 でない・秘密の部分を含む鍵は断る。 */
  registerPublicKey(channelId, jwk) {
    const ch = this.channel(channelId);
    if (!isPlainObject(jwk)) throw new SimError('jwk_invalid', 'the key must be a JSON object');
    if (Object.prototype.hasOwnProperty.call(jwk, 'kid')) {
      throw new SimError('jwk_has_kid', 'the key must not include kid; it is issued when the key is registered');
    }
    if (jwk.kty !== 'RSA') throw new SimError('jwk_not_rsa', 'kty must be RSA');
    for (const secretPart of ['d', 'p', 'q', 'dp', 'dq', 'qi', 'oth']) {
      if (Object.prototype.hasOwnProperty.call(jwk, secretPart)) {
        throw new SimError('jwk_has_private_part', 'the key includes a private part; register the public key only');
      }
    }
    if (typeof jwk.e !== 'string' || typeof jwk.n !== 'string') throw new SimError('jwk_incomplete', 'e and n are required');
    if (jwk.alg !== undefined && jwk.alg !== 'RS256') throw new SimError('jwk_alg_invalid', 'alg must be RS256');
    const hasUse = jwk.use !== undefined;
    const hasOps = jwk.key_ops !== undefined;
    if (hasUse && hasOps) throw new SimError('jwk_use_invalid', 'specify use or key_ops, not both');
    if (hasUse && jwk.use !== 'sig') throw new SimError('jwk_use_invalid', 'use must be sig');
    if (hasOps && !(Array.isArray(jwk.key_ops) && jwk.key_ops.length === 1 && jwk.key_ops[0] === 'verify')) {
      throw new SimError('jwk_use_invalid', 'key_ops must be verify only');
    }
    const modulus = fromB64url(jwk.n);
    if (!modulus || modulus.length !== 256) throw new SimError('jwk_size_invalid', 'the key must be 2048 bits');
    let keyObject;
    try {
      keyObject = crypto.createPublicKey({ key: { kty: 'RSA', n: jwk.n, e: jwk.e }, format: 'jwk' });
    } catch {
      throw new SimError('jwk_invalid', 'the key could not be read');
    }
    const kid = this.ids.kid();
    this.keys.set(kid, { channelId: ch.id, keyObject });
    ch.kids.push(kid);
    return { kid };
  }

  setWebhookUse(channelId, on) {
    this.channel(channelId).useWebhook = Boolean(on);
    return { useWebhook: Boolean(on) };
  }

  /** 管理の画面の「Webhook の再送」(Webhook redelivery)の代わり。既定は切。 */
  setWebhookRedelivery(channelId, on) {
    this.channel(channelId).webhookRedelivery = Boolean(on);
    // 切にした時は、そのチャネルの送り直しの待ちを消す(後で入にしても、切の前の失敗は送り直さない)。
    if (!on) {
      for (const eventId of [...this.pendingRedeliveries.keys()]) {
        if (this.events.get(eventId)?.channelId === channelId) this.pendingRedeliveries.delete(eventId);
      }
    }
    return { webhookRedelivery: Boolean(on) };
  }

  /** 管理の画面の「Webhook URL」欄の代わり。API の PUT と同じ検査をして、同じ値を持つ。 */
  setWebhookEndpoint(channelId, endpoint) {
    const ch = this.channel(channelId);
    if (!this.validEndpoint(endpoint)) throw new SimError('invalid_endpoint', 'the webhook endpoint URL is not accepted');
    ch.endpoint = endpoint;
    return { webhookEndpoint: endpoint };
  }

  setAllowJoinGroups(channelId, on) {
    this.channel(channelId).allowJoinGroups = Boolean(on);
    return { allowJoinGroups: Boolean(on) };
  }

  setQuota(channelId, { type, value } = {}) {
    const ch = this.channel(channelId);
    if (type === 'none') {
      ch.quota = { type: 'none' };
    } else if (type === 'limited' && Number.isInteger(value) && value >= 0) {
      ch.quota = { type: 'limited', value };
    } else {
      throw new SimError('bad_argument', 'type must be none or limited (with an integer value)');
    }
    return { ...ch.quota };
  }

  /** 公式の API が、そのアカウントで使えない状態を作る(403 を返す)。name は API_NAMES の中から。 */
  setApiAvailability(channelId, name, available) {
    const ch = this.channel(channelId);
    if (!API_NAMES.includes(name)) throw new SimError('bad_argument', 'name must be one of ' + API_NAMES.join(' '));
    if (available) ch.unavailable.delete(name);
    else ch.unavailable.add(name);
    return { name, available: Boolean(available) };
  }

  /** チャネルシークレットを、模擬の置き場の中のファイルへ書き出す(持ち主だけが読める権限)。画面には出さない。 */
  writeChannelSecretFile(channelId, file) {
    const ch = this.channel(channelId);
    if (typeof file !== 'string' || file === '') throw new SimError('bad_argument', 'file is required');
    const dir = this.ensureWorkDir();
    const target = path.resolve(dir, file);
    const rel = path.relative(dir, target);
    if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new SimError('path_outside_workdir', 'the file must be inside the sim work dir');
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const tmp = target + '.tmp-' + process.pid;
    fs.writeFileSync(tmp, ch.secret, { mode: 0o600 });
    fs.renameSync(tmp, target);
    return { file: rel.split(path.sep).join('/') };
  }

  ensureWorkDir() {
    if (!this.workDir) {
      this.workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'line-sim-'));
      this.ownsWorkDir = true;
    }
    fs.mkdirSync(this.workDir, { recursive: true });
    return path.resolve(this.workDir);
  }

  // ---------------------------------------------------------------- 世界を動かす口

  createUser({ displayName = 'ユーザー', pictureUrl } = {}) {
    const id = this.ids.user();
    this.users.set(id, { id, displayName, pictureUrl: pictureUrl || null });
    return { userId: id, displayName };
  }

  user(userId) {
    const u = this.users.get(String(userId));
    if (!u) throw new SimError('unknown_user', 'user not found', 404);
    return u;
  }

  createGroup({ name = 'グループ', type = 'group', members = [] } = {}) {
    if (type !== 'group' && type !== 'room') throw new SimError('bad_argument', 'type must be group or room');
    for (const m of members) this.user(m);
    const id = type === 'group' ? this.ids.group() : this.ids.room();
    this.chats.set(id, { id, type, name, members: new Set(members), botChannelId: null, pictureUrl: null });
    return { chatId: id, type, name };
  }

  chat(chatId) {
    const c = this.chats.get(String(chatId));
    if (!c) throw new SimError('unknown_chat', 'chat not found', 404);
    return c;
  }

  describeChat(chatId) {
    const c = this.chat(chatId);
    return { chatId: c.id, type: c.type, name: c.name, members: [...c.members], botChannelId: c.botChannelId };
  }

  /** 利用者が公式アカウントを友だち追加する(follow の出来事)。 */
  async befriend(channelId, userId) {
    const ch = this.channel(channelId);
    this.user(userId);
    ch.friends.set(userId, 'friend');
    const ev = this.makeEvent(ch, 'follow', { type: 'user', userId }, { withReplyToken: true, chat: { type: 'user', id: userId } });
    return this.dispatch(ch, ev);
  }

  /** 利用者がブロックする(unfollow の出来事)。 */
  async block(channelId, userId) {
    const ch = this.channel(channelId);
    this.user(userId);
    if (ch.friends.get(userId) !== 'friend') throw new SimError('not_a_friend', 'the user is not a friend of the channel', 409);
    ch.friends.set(userId, 'blocked');
    const ev = this.makeEvent(ch, 'unfollow', { type: 'user', userId }, { withReplyToken: false });
    return this.dispatch(ch, ev);
  }

  /** 公式アカウントをグループへ招待する(join の出来事)。参加の許可が切ならば断る。招待した人の ID は付かない。 */
  async inviteBot(channelId, chatId, byUserId) {
    const ch = this.channel(channelId);
    const c = this.chat(chatId);
    if (!ch.allowJoinGroups) throw new SimError('join_not_allowed', 'the channel does not allow joining group chats', 409);
    if (c.botChannelId) throw new SimError('bot_already_in_chat', 'an official account is already in the chat', 409);
    if (byUserId !== undefined && byUserId !== null && !c.members.has(byUserId)) {
      throw new SimError('not_a_member', 'the inviter is not a member of the chat', 409);
    }
    c.botChannelId = ch.id;
    const source = this.chatSource(c);
    const ev = this.makeEvent(ch, 'join', source, { withReplyToken: true, chat: { type: c.type, id: c.id } });
    return this.dispatch(ch, ev);
  }

  /** 公式アカウントをグループから外す(leave の出来事・返信のトークンは付かない)。 */
  async removeBot(channelId, chatId) {
    const ch = this.channel(channelId);
    const c = this.chat(chatId);
    if (c.botChannelId !== ch.id) throw new SimError('bot_not_in_chat', 'the official account is not in the chat', 409);
    c.botChannelId = null;
    const ev = this.makeEvent(ch, 'leave', this.chatSource(c), { withReplyToken: false });
    return this.dispatch(ch, ev);
  }

  /** 人がグループへ入る(memberJoined の出来事)。公式アカウントが居ない会話では出来事は出ない。 */
  async joinChat(chatId, userId) {
    const c = this.chat(chatId);
    this.user(userId);
    if (c.members.has(userId)) throw new SimError('already_a_member', 'the user is already a member', 409);
    c.members.add(userId);
    if (!c.botChannelId) return { eventId: null, delivery: { sent: false, reason: 'bot_not_in_chat' } };
    const ch = this.channel(c.botChannelId);
    const ev = this.makeEvent(ch, 'memberJoined', this.chatSource(c), {
      withReplyToken: true,
      chat: { type: c.type, id: c.id },
      extra: { joined: { members: [{ type: 'user', userId }] } },
    });
    return this.dispatch(ch, ev);
  }

  /** 人がグループから出る(memberLeft の出来事・返信のトークンは付かない)。 */
  async leaveChat(chatId, userId) {
    const c = this.chat(chatId);
    if (!c.members.has(userId)) throw new SimError('not_a_member', 'the user is not a member', 409);
    c.members.delete(userId);
    if (!c.botChannelId) return { eventId: null, delivery: { sent: false, reason: 'bot_not_in_chat' } };
    const ch = this.channel(c.botChannelId);
    const ev = this.makeEvent(ch, 'memberLeft', this.chatSource(c), {
      withReplyToken: false,
      extra: { left: { members: [{ type: 'user', userId }] } },
    });
    return this.dispatch(ch, ev);
  }

  /**
   * 発話。1 対 1 は channelId と userId、グループは chatId と userId。
   * 本文は text か parts(文字列・{ text }・{ mention: 'bot' | 'all' | <利用者の ID>, label? } の並び)。
   * omitSpeaker: 話した人の ID を付けない(グループ)。legacyMention: メンションに isSelf を付けない。
   * hideMentionedUserIds: 人へのメンションに利用者の ID を付けない。kind: text・image・sticker。
   */
  async say(opts = {}) {
    const { channelId, chatId, userId, text, parts, omitSpeaker = false, legacyMention = false, hideMentionedUserIds = false, kind = 'text' } = opts;
    let ch;
    let source;
    let chat;
    let members = null;
    if (chatId !== undefined && chatId !== null) {
      const c = this.chat(chatId);
      this.user(userId);
      if (!c.members.has(userId)) throw new SimError('not_a_member', 'the speaker is not a member of the chat', 409);
      if (!c.botChannelId) throw new SimError('bot_not_in_chat', 'the official account is not in the chat', 409);
      ch = this.channel(c.botChannelId);
      source = this.chatSource(c);
      if (!omitSpeaker) source.userId = userId;
      chat = { type: c.type, id: c.id };
      members = c.members;
    } else {
      ch = this.channel(channelId);
      this.user(userId);
      if (ch.friends.get(userId) !== 'friend') throw new SimError('not_a_friend', 'the user is not a friend of the channel', 409);
      source = { type: 'user', userId };
      chat = { type: 'user', id: userId };
    }
    let message;
    if (kind === 'text') {
      const built = this.buildText(ch, { text, parts, members, direct: chat.type === 'user', legacyMention, hideMentionedUserIds });
      message = { id: this.ids.messageId(), type: 'text', quoteToken: this.ids.quoteToken(), text: built.text };
      if (built.mentionees.length > 0) message.mention = { mentionees: built.mentionees };
    } else if (kind === 'image') {
      message = { id: this.ids.messageId(), type: 'image', quoteToken: this.ids.quoteToken(), contentProvider: { type: 'line' } };
    } else if (kind === 'sticker') {
      message = { id: this.ids.messageId(), type: 'sticker', quoteToken: this.ids.quoteToken(), packageId: '1', stickerId: '1', stickerResourceType: 'STATIC' };
    } else {
      throw new SimError('bad_argument', 'kind must be text, image or sticker');
    }
    const ev = this.makeEvent(ch, 'message', source, { withReplyToken: true, chat, extra: { message } });
    return this.dispatch(ch, ev);
  }

  buildText(ch, { text, parts, members, direct, legacyMention, hideMentionedUserIds }) {
    const list = parts !== undefined ? parts : [String(text === undefined ? '' : text)];
    if (!Array.isArray(list)) throw new SimError('bad_argument', 'parts must be an array');
    let out = '';
    const mentionees = [];
    for (const p of list) {
      if (typeof p === 'string') {
        out += p;
      } else if (isPlainObject(p) && p.text !== undefined) {
        out += String(p.text);
      } else if (isPlainObject(p) && p.mention !== undefined) {
        if (direct) throw new SimError('mention_not_available_in_direct', 'mentions exist only in group chats and multi-person chats');
        let label;
        let item;
        if (p.mention === 'bot') {
          label = p.label || '@' + ch.displayName;
          item = { index: 0, length: 0, type: 'user', userId: ch.botUserId };
          if (!legacyMention) item.isSelf = true;
        } else if (p.mention === 'all') {
          label = p.label || '@All';
          item = { index: 0, length: 0, type: 'all' };
        } else {
          const u = this.user(p.mention);
          if (!members.has(u.id)) throw new SimError('not_a_member', 'the mentioned user is not a member of the chat', 409);
          label = p.label || '@' + u.displayName;
          item = { index: 0, length: 0, type: 'user' };
          if (!hideMentionedUserIds) item.userId = u.id;
          if (!legacyMention) item.isSelf = false;
        }
        item.index = out.length;
        item.length = label.length;
        out += label;
        mentionees.push(item);
      } else {
        throw new SimError('bad_argument', 'each part must be a string, { text } or { mention }');
      }
    }
    if (charCount(out) === 0) throw new SimError('bad_argument', 'the text is empty');
    if (mentionees.length > MENTIONS_MAX) throw new SimError('bad_argument', 'a message can hold up to ' + MENTIONS_MAX + ' mentions');
    return { text: out, mentionees };
  }

  /** 同じ出来事をもう一度送る(isRedelivery が true・出来事の番号と返信のトークンは同じ)。 */
  async redeliver(eventId) {
    const rec = this.events.get(String(eventId));
    if (!rec) throw new SimError('unknown_event', 'event not found', 404);
    const ch = this.channel(rec.channelId);
    const ev = JSON.parse(JSON.stringify(rec.event));
    ev.deliveryContext = { isRedelivery: true };
    const token = rec.replyTokenKey ? this.replyTokens.get(rec.replyTokenKey) : null;
    if (token) token.windowStart = this.now();
    return this.sendEvent(ch, rec, ev);
  }

  chatSource(c) {
    return c.type === 'group' ? { type: 'group', groupId: c.id } : { type: 'room', roomId: c.id };
  }

  makeEvent(ch, type, source, { withReplyToken, chat, extra = {} }) {
    const at = this.now();
    const event = { type, mode: 'active', timestamp: at, source, webhookEventId: this.ids.eventId(at), deliveryContext: { isRedelivery: false } };
    let replyTokenKey = null;
    if (withReplyToken) {
      replyTokenKey = this.ids.replyToken();
      event.replyToken = replyTokenKey;
      this.replyTokens.set(replyTokenKey, { channelId: ch.id, chat, eventAt: at, windowStart: at, used: false, eventId: event.webhookEventId });
    }
    Object.assign(event, extra);
    const rec = { channelId: ch.id, event, replyTokenKey, deliveries: [] };
    this.events.set(event.webhookEventId, rec);
    this.eventOrder.push(event.webhookEventId);
    return rec;
  }

  async dispatch(ch, rec) {
    return this.sendEvent(ch, rec, JSON.parse(JSON.stringify(rec.event)));
  }

  async sendEvent(ch, rec, event) {
    let delivery;
    if (!ch.useWebhook) delivery = { sent: false, reason: 'webhook_disabled' };
    else if (!ch.endpoint) delivery = { sent: false, reason: 'webhook_endpoint_unset' };
    else delivery = await this.postWebhook(ch, [event]);
    rec.deliveries.push({ at: this.now(), isRedelivery: event.deliveryContext.isRedelivery, ...delivery });
    // 再送が入で、送った出来事が 2xx を受けなかった時は、送り直しの待ちに入れる(時刻を進めた時に送り直す)。
    const failed = delivery.sent ? !delivery.ok : delivery.reason === 'timeout' || delivery.reason === 'connect_failed';
    if (failed && ch.webhookRedelivery && !event.deliveryContext.isRedelivery && !this.pendingRedeliveries.has(event.webhookEventId)) {
      this.pendingRedeliveries.set(event.webhookEventId, { attempts: 0, nextAt: this.now() + REDELIVERY_INTERVAL_MS });
    }
    return { eventId: event.webhookEventId, delivery };
  }

  /** 時刻が来た送り直しを、来た順に送る(isRedelivery が true・出来事の番号と返信のトークンは同じ)。2xx で待ちから外す。 */
  async redeliverDue() {
    const due = [...this.pendingRedeliveries.entries()].filter(([, p]) => p.nextAt <= this.now()).sort((a, b) => a[1].nextAt - b[1].nextAt);
    const sent = [];
    for (const [eventId, p] of due) {
      const rec = this.events.get(eventId);
      const ch = rec ? this.channels.get(rec.channelId) : null;
      if (!rec || !ch || !ch.webhookRedelivery) {
        this.pendingRedeliveries.delete(eventId);
        continue;
      }
      const ev = JSON.parse(JSON.stringify(rec.event));
      ev.deliveryContext = { isRedelivery: true };
      const token = rec.replyTokenKey ? this.replyTokens.get(rec.replyTokenKey) : null;
      if (token) token.windowStart = this.now();
      const r = await this.sendEvent(ch, rec, ev);
      p.attempts += 1;
      sent.push({ eventId, ok: r.delivery.sent === true && r.delivery.ok === true });
      if ((r.delivery.sent && r.delivery.ok) || p.attempts >= REDELIVERY_MAX) this.pendingRedeliveries.delete(eventId);
      else p.nextAt = this.now() + REDELIVERY_INTERVAL_MS;
    }
    return sent;
  }

  /** 時刻を進めてから、時刻が来た送り直しを送る(管理の口の advance)。 */
  async advanceAndRedeliver(ms) {
    const r = this.advance(ms);
    const redelivered = await this.redeliverDue();
    return { ...r, redelivered: redelivered.length };
  }

  async postWebhook(ch, events) {
    const body = JSON.stringify({ destination: ch.botUserId, events });
    const signature = crypto.createHmac('sha256', ch.secret).update(body).digest('base64');
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.webhookTimeoutMs);
    try {
      const res = await this.fetchImpl(ch.endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json; charset=utf-8', 'x-line-signature': signature, 'user-agent': 'LineBotWebhook/2.0' },
        body,
        signal: ctrl.signal,
      });
      await res.arrayBuffer().catch(() => null);
      return { sent: true, status: res.status, ok: res.status >= 200 && res.status < 300 };
    } catch (err) {
      return { sent: false, reason: err && err.name === 'AbortError' ? 'timeout' : 'connect_failed' };
    } finally {
      clearTimeout(timer);
    }
  }

  // ---------------------------------------------------------------- 記録(試験が読む)

  /** bot が送った物の一覧(返信か Push か・宛先・中身・数えた通数)。 */
  sent(channelId) {
    return this.sentLog.filter((r) => channelId === undefined || r.channelId === String(channelId)).map((r) => JSON.parse(JSON.stringify(r)));
  }

  eventLog(channelId) {
    return this.eventOrder
      .map((id) => this.events.get(id))
      .filter((r) => channelId === undefined || r.channelId === String(channelId))
      .map((r) => JSON.parse(JSON.stringify({ event: r.event, deliveries: r.deliveries })));
  }

  /** API の口が受けた全部の呼び出し(許す一覧に無い経路も、known: false で残る)。 */
  requests(channelId) {
    return this.requestLog.filter((r) => channelId === undefined || r.channelId === String(channelId)).map((r) => ({ ...r }));
  }

  usage(channelId) {
    const ch = this.channel(channelId);
    return { month: this.monthKey(), totalUsage: ch.usage.get(this.monthKey()) || 0, quota: { ...ch.quota } };
  }

  /** 次の呼び出しを失敗させる。after が true なら、受け付けた後で失敗を返す(返事が届かない形)。 */
  failNext({ route, status = 500, times = 1, after = false, hangMs = 0 } = {}) {
    if (typeof route !== 'string' || route === '') throw new SimError('bad_argument', 'route is required');
    this.failures.push({ route, status, times, after, hangMs });
    return { pending: this.failures.length };
  }

  clearFailures() {
    this.failures = [];
    return { pending: 0 };
  }

  // ---------------------------------------------------------------- HTTP

  get origin() {
    if (!this.server) return null;
    return `${'http'}:${'//'}${this.host}:${this.port}`;
  }

  async start({ port = 0, host = LOOPBACK } = {}) {
    if (this.server) throw new SimError('already_started', 'the sim is already listening');
    this.server = http.createServer((req, res) => {
      this.onRequest(req, res).catch(() => {
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ message: 'sim internal error' }));
      });
    });
    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(port, host, resolve);
    });
    const addr = this.server.address();
    this.host = host;
    this.port = addr.port;
    return { origin: this.origin, port: this.port, host };
  }

  async stop({ removeWorkDir = true } = {}) {
    const server = this.server;
    this.server = null;
    if (server) {
      if (server.closeAllConnections) server.closeAllConnections();
      await new Promise((resolve) => server.close(() => resolve()));
    }
    if (removeWorkDir && this.ownsWorkDir && this.workDir) {
      fs.rmSync(this.workDir, { recursive: true, force: true });
      this.workDir = null;
      this.ownsWorkDir = false;
    }
  }

  describeSim() {
    return { origin: this.origin, workDir: this.workDir ? path.resolve(this.workDir) : null, nowMs: this.now(), seeded: this.ids.seeded };
  }

  async readBody(req) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > BODY_MAX_BYTES) throw new HttpError(413, { message: 'Request exceeds the max size of 2MB.' });
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }

  async onRequest(req, res) {
    const rawUrl = req.url || '';
    const cut = rawUrl.indexOf('?');
    const pathname = cut < 0 ? rawUrl : rawUrl.slice(0, cut);
    const queryText = cut < 0 ? '' : rawUrl.slice(cut + 1);
    const segs = pathname.split('/').filter((s) => s !== '').map((s) => {
      try {
        return decodeURIComponent(s);
      } catch {
        return s;
      }
    });
    const method = req.method || 'GET';
    let status;
    let body;
    let headers = {};
    let routeName = null;
    let ctx = null;
    try {
      const raw = await this.readBody(req);
      if (segs[0] === '_sim') {
        routeName = '_sim';
        const out = await this.handleControl(method, segs.slice(1), raw);
        status = out.status;
        body = out.body;
      } else {
        const found = this.findRoute(method, segs);
        if (!found) {
          ctx = { ch: this.softAuthenticate(req.headers), hint: undefined };
          throw new HttpError(404, { message: 'Not found' });
        }
        routeName = found.route.name;
        ctx = { method, params: found.params, query: new URLSearchParams(queryText), headers: req.headers, raw, ch: null, json: null, form: null, hint: undefined };
        ctx.ch = this.softAuthenticate(ctx.headers);
        const fail = this.takeFailure(routeName);
        if (fail && !fail.after) {
          if (fail.hangMs > 0) await new Promise((r) => setTimeout(r, fail.hangMs));
          throw new HttpError(fail.status, { message: 'injected failure' });
        }
        if (found.route.auth !== false) ctx.ch = this.authenticate(ctx.headers);
        this.parseBody(ctx, found.route);
        const out = await found.route.handler.call(this, ctx);
        status = out.status;
        body = out.body;
        headers = out.headers || {};
        if (fail && fail.after) {
          if (fail.hangMs > 0) await new Promise((r) => setTimeout(r, fail.hangMs));
          throw new HttpError(fail.status, { message: 'injected failure after the request was accepted' });
        }
      }
    } catch (err) {
      if (err instanceof HttpError) {
        status = err.status;
        body = err.body;
        headers = err.headers;
      } else if (err instanceof SimError) {
        status = err.status;
        body = { error: err.reason, detail: err.detail };
      } else {
        status = 500;
        body = { message: 'sim internal error' };
      }
    }
    this.seq += 1;
    const channelId = ctx ? (ctx.ch ? ctx.ch.id : ctx.hint) : undefined;
    if (routeName !== '_sim') {
      this.requestLog.push({ seq: this.seq, at: this.now(), method, route: routeName, known: routeName !== null, path: '/' + segs.join('/'), status, channelId });
    }
    const text = JSON.stringify(body === undefined ? {} : body);
    // Date の見出しは模擬の時計で返す(本物の LINE の Date はその時の時刻。診断の時刻の確かめが模擬の時計と照らす)。
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', date: new Date(this.now()).toUTCString(), 'x-line-request-id': this.ids.requestId(), ...headers });
    res.end(text);
  }

  takeFailure(routeName) {
    const idx = this.failures.findIndex((f) => f.route === routeName && f.times > 0);
    if (idx < 0) return null;
    const f = this.failures[idx];
    f.times -= 1;
    if (f.times === 0) this.failures.splice(idx, 1);
    return f;
  }

  findRoute(method, segs) {
    for (const route of ROUTES) {
      if (route.method !== method || route.segs.length !== segs.length) continue;
      const params = {};
      let ok = true;
      for (let i = 0; i < segs.length; i += 1) {
        const want = route.segs[i];
        if (want[0] === ':') params[want.slice(1)] = segs[i];
        else if (want !== segs[i]) {
          ok = false;
          break;
        }
      }
      if (ok) return { route, params };
    }
    return null;
  }

  /** token が有効ならチャネルを返し、無効なら null(記録に宛先を付けるためだけに使う)。 */
  softAuthenticate(headers) {
    const m = /^Bearer\s+(\S+)$/i.exec(headers.authorization || '');
    const rec = m ? this.accessTokens.get(m[1]) : null;
    return rec && this.now() < rec.expiresAt ? this.channels.get(rec.channelId) || null : null;
  }

  authenticate(headers) {
    const h = headers.authorization || '';
    const m = /^Bearer\s+(\S+)$/i.exec(h);
    const rec = m ? this.accessTokens.get(m[1]) : null;
    if (!rec || this.now() >= rec.expiresAt) {
      throw new HttpError(401, { message: 'Authentication failed due to the following reason: invalid token. Confirm that the access token in the authorization header is valid.' });
    }
    return this.channel(rec.channelId);
  }

  parseBody(ctx, route) {
    if (ctx.raw.length === 0) return;
    const type = String(ctx.headers['content-type'] || '').toLowerCase();
    if (route.body === 'form') {
      ctx.form = new URLSearchParams(ctx.raw.toString('utf8'));
    } else if (route.body === 'json') {
      if (!type.includes('json')) throw new HttpError(400, { message: 'The content-type must be application/json' });
      try {
        ctx.json = JSON.parse(ctx.raw.toString('utf8'));
      } catch {
        throw new HttpError(400, { message: 'The request body could not be parsed as JSON' });
      }
    }
  }

  // ---------------------------------------------------------------- API: token の発行

  apiIssueToken(ctx) {
    const f = ctx.form || new URLSearchParams('');
    const bad = (error, description, status = 400) => new HttpError(status, { error, error_description: description });
    if (f.get('grant_type') !== 'client_credentials') throw bad('unsupported_grant_type', 'grant_type must be client_credentials');
    if (f.get('client_assertion_type') !== ASSERTION_TYPE) throw bad('invalid_request', 'client_assertion_type is invalid');
    const jwt = f.get('client_assertion');
    if (!jwt) throw bad('invalid_request', 'client_assertion is required');
    const parts = jwt.split('.');
    if (parts.length !== 3) throw bad('invalid_request', 'the assertion is not a JWT');
    let header;
    let payload;
    try {
      header = JSON.parse(fromB64url(parts[0]).toString('utf8'));
      payload = JSON.parse(fromB64url(parts[1]).toString('utf8'));
    } catch {
      throw bad('invalid_request', 'the assertion could not be decoded');
    }
    const sig = fromB64url(parts[2]);
    if (!isPlainObject(header) || !isPlainObject(payload) || !sig) throw bad('invalid_request', 'the assertion could not be decoded');
    if (header.alg !== 'RS256') throw bad('invalid_request', 'alg must be RS256');
    if (header.typ !== 'JWT') throw bad('invalid_request', 'typ must be JWT');
    if (typeof header.kid !== 'string' || header.kid === '') throw bad('invalid_request', 'kid is required');
    const keyRec = this.keys.get(header.kid);
    if (!keyRec) throw new HttpError(404, { message: 'Cannot find channel key that satisfies the conditions' });
    ctx.hint = keyRec.channelId;
    const verified = crypto.verify('RSA-SHA256', Buffer.from(parts[0] + '.' + parts[1]), keyRec.keyObject, sig);
    if (!verified) throw bad('invalid_client', 'the signature of the assertion could not be verified');
    if (payload.iss !== keyRec.channelId) throw bad('invalid_client', 'iss and clientId of key do not match');
    if (payload.sub !== payload.iss) throw bad('invalid_client', 'sub and iss do not match');
    if (payload.aud !== this.audience) throw bad('invalid_request', 'aud is invalid');
    const nowS = Math.floor(this.now() / 1000);
    if (!Number.isInteger(payload.exp)) throw bad('invalid_request', 'exp is required');
    if (payload.exp <= nowS) throw bad('invalid_request', 'the assertion is expired');
    const start = Number.isInteger(payload.iat) ? payload.iat : nowS;
    if (payload.exp - start > JWT_LIFETIME_MAX_S) throw bad('invalid_request', 'the lifetime of the assertion must be within 30 minutes');
    let lifetime = TOKEN_LIFETIME_MAX_S;
    if (payload.token_exp !== undefined) {
      if (!Number.isInteger(payload.token_exp) || payload.token_exp < 1 || payload.token_exp > TOKEN_LIFETIME_MAX_S) {
        throw bad('invalid_request', 'token_exp must be within 30 days');
      }
      lifetime = payload.token_exp;
    }
    const ch = this.channel(keyRec.channelId);
    const alive = [...this.accessTokens.values()].filter((t) => t.channelId === ch.id && this.now() < t.expiresAt).length;
    if (alive >= TOKENS_PER_CHANNEL_MAX) {
      throw new HttpError(400, { message: 'The maximum number of access tokens has already been issued' });
    }
    const token = this.ids.accessToken();
    this.accessTokens.set(token, { channelId: ch.id, expiresAt: this.now() + lifetime * 1000, kid: header.kid });
    return { status: 200, body: { access_token: token, expires_in: lifetime, token_type: 'Bearer', key_id: header.kid } };
  }

  // ---------------------------------------------------------------- API: 送信

  /** messages を検査して、{ items, mentions } を返す。破れば 400(details つき)。 */
  checkMessages(messages, dest, ch) {
    const details = [];
    const items = [];
    const mentions = [];
    const add = (message, property) => details.push({ message, property });
    if (!Array.isArray(messages) || messages.length < 1 || messages.length > MESSAGES_MAX) {
      add('Must be an array with 1 to ' + MESSAGES_MAX + ' items', 'messages');
    } else {
      messages.forEach((m, i) => {
        const at = 'messages[' + i + ']';
        if (!isPlainObject(m) || (m.type !== 'text' && m.type !== 'textV2')) {
          add('Must be a text or textV2 message in this sim', at + '.type');
          return;
        }
        if (typeof m.text !== 'string' || charCount(m.text) < 1 || charCount(m.text) > TEXT_MAX) {
          add('Length must be between 1 and ' + TEXT_MAX, at + '.text');
          return;
        }
        if (m.type === 'text') {
          items.push({ type: 'text', text: m.text });
          return;
        }
        const braces = parseBraces(m.text);
        for (const e of braces.errors) add(e, at + '.text');
        const subst = m.substitution === undefined ? {} : m.substitution;
        if (!isPlainObject(subst)) {
          add('Must be an object', at + '.substitution');
          return;
        }
        const names = Object.keys(subst);
        if (names.length > SUBSTITUTION_MAX) add('Must have up to ' + SUBSTITUTION_MAX + ' entries', at + '.substitution');
        for (const k of braces.keys) {
          if (!names.includes(k)) add('The name in the text has no substitution entry', at + '.substitution.' + k);
        }
        let mentionCount = 0;
        let emojiCount = 0;
        for (const k of names) {
          const v = subst[k];
          const here = at + '.substitution.' + k;
          if (!/^[A-Za-z0-9_]{1,20}$/.test(k)) add('The name is invalid', here);
          else if (!braces.keys.includes(k)) add('The substitution entry is not used in the text', here);
          if (!isPlainObject(v)) {
            add('Must be a mention or emoji object', here);
          } else if (v.type === 'emoji') {
            emojiCount += 1;
            if (typeof v.productId !== 'string' || typeof v.emojiId !== 'string') add('productId and emojiId are required', here);
          } else if (v.type === 'mention') {
            mentionCount += 1;
            const t = v.mentionee;
            if (!isPlainObject(t) || (t.type !== 'user' && t.type !== 'all')) {
              add('mentionee must be a user or all object', here + '.mentionee');
              continue;
            }
            if (dest.type === 'user') {
              add('Mentions are available only in group chats and multi-person chats', here);
              continue;
            }
            if (t.type === 'user') {
              if (typeof t.userId !== 'string' || !ID_FORM.U.test(t.userId)) add('userId is invalid', here + '.mentionee.userId');
              else if (this.isBotUserId(t.userId)) add('A LINE Official Account cannot be mentioned', here + '.mentionee.userId');
              else if (!dest.chat.members.has(t.userId)) add('The mentioned user is not a member of the chat', here + '.mentionee.userId');
              else mentions.push({ messageIndex: i, key: k, type: 'user', userId: t.userId });
            } else {
              mentions.push({ messageIndex: i, key: k, type: 'all' });
            }
          } else {
            add('type must be mention or emoji', here + '.type');
          }
        }
        if (mentionCount > MENTIONS_MAX) add('Up to ' + MENTIONS_MAX + ' mentions can be substituted in a single message', at + '.substitution');
        if (emojiCount > MENTIONS_MAX) add('Up to ' + MENTIONS_MAX + ' emoji can be substituted in a single message', at + '.substitution');
        items.push({ type: 'textV2', text: m.text, substitution: JSON.parse(JSON.stringify(subst)) });
      });
    }
    if (details.length > 0) {
      throw new HttpError(400, { message: 'The request body has ' + details.length + ' error(s)', details });
    }
    return { items, mentions };
  }

  isBotUserId(userId) {
    for (const ch of this.channels.values()) if (ch.botUserId === userId) return true;
    return false;
  }

  sentMessagesBody(items) {
    return items.map(() => ({ id: this.ids.messageId(), quoteToken: this.ids.quoteToken() }));
  }

  replyTokenAlive(rec) {
    const now = this.now();
    return !rec.used && now - rec.windowStart <= REPLY_WINDOW_MS && now - rec.eventAt <= REPLY_REDELIVERY_LIMIT_MS;
  }

  apiReply(ctx) {
    const b = ctx.json;
    if (!isPlainObject(b) || typeof b.replyToken !== 'string' || b.replyToken === '') {
      throw new HttpError(400, { message: 'The request body has 1 error(s)', details: [{ message: 'May not be empty', property: 'replyToken' }] });
    }
    const rec = this.replyTokens.get(b.replyToken);
    if (!rec || rec.channelId !== ctx.ch.id || !this.replyTokenAlive(rec)) throw new HttpError(400, { message: 'Invalid reply token' });
    const dest = this.destOf(rec.chat);
    const checked = this.checkMessages(b.messages, dest, ctx.ch);
    rec.used = true;
    const sentMessages = this.sentMessagesBody(checked.items);
    this.sentLog.push({
      seq: this.sentLog.length + 1,
      at: this.now(),
      kind: 'reply',
      channelId: ctx.ch.id,
      to: { type: rec.chat.type, id: rec.chat.id },
      messages: checked.items,
      mentions: checked.mentions,
      recipients: 0,
      counted: 0,
      delivered: true,
      eventId: rec.eventId,
    });
    return { status: 200, body: { sentMessages } };
  }

  destOf(chat) {
    if (chat.type === 'user') return { type: 'user', id: chat.id, chat: null };
    return { type: chat.type, id: chat.id, chat: this.chats.get(chat.id) };
  }

  apiPush(ctx) {
    const b = ctx.json;
    const ch = ctx.ch;
    const keyHeader = ctx.headers['x-line-retry-key'];
    if (keyHeader !== undefined && !UUID_FORM.test(String(keyHeader))) {
      throw new HttpError(400, { message: 'The retry key is invalid' });
    }
    if (keyHeader !== undefined) {
      const mapKey = ch.id + ':' + String(keyHeader).toLowerCase();
      const prior = this.retryKeys.get(mapKey);
      if (prior && this.now() - prior.at <= RETRY_KEY_KEEP_MS) {
        throw new HttpError(409, { message: 'The retry key is already accepted.', sentMessages: prior.sentMessages }, { 'x-line-accepted-request-id': prior.requestId });
      }
    }
    if (!isPlainObject(b) || typeof b.to !== 'string') {
      throw new HttpError(400, { message: 'The request body has 1 error(s)', details: [{ message: 'May not be empty', property: 'to' }] });
    }
    const kind = b.to[0];
    if (!ID_FORM[kind] || !ID_FORM[kind].test(b.to)) throw new HttpError(400, { message: 'Failed to send messages' });
    let dest;
    let recipients;
    let delivered = true;
    if (kind === 'U') {
      if (!this.users.has(b.to)) throw new HttpError(400, { message: 'Failed to send messages' });
      dest = { type: 'user', id: b.to, chat: null };
      recipients = 1;
      delivered = ch.friends.get(b.to) === 'friend';
    } else {
      const c = this.chats.get(b.to);
      if (!c || c.botChannelId !== ch.id) throw new HttpError(400, { message: 'Failed to send messages' });
      dest = { type: c.type, id: c.id, chat: c };
      recipients = c.members.size;
    }
    const checked = this.checkMessages(b.messages, dest, ch);
    const counted = delivered ? recipients : 0;
    const month = this.monthKey();
    const used = ch.usage.get(month) || 0;
    if (ch.quota.type === 'limited' && used + counted > ch.quota.value) {
      throw new HttpError(429, { message: 'You have reached your monthly limit.' });
    }
    ch.usage.set(month, used + counted);
    const sentMessages = this.sentMessagesBody(checked.items);
    const requestId = this.ids.requestId();
    if (keyHeader !== undefined) {
      this.retryKeys.set(ch.id + ':' + String(keyHeader).toLowerCase(), { at: this.now(), requestId, sentMessages });
    }
    this.sentLog.push({
      seq: this.sentLog.length + 1,
      at: this.now(),
      kind: 'push',
      channelId: ch.id,
      to: { type: dest.type, id: dest.id },
      messages: checked.items,
      mentions: checked.mentions,
      recipients,
      counted,
      delivered,
      retryKey: keyHeader === undefined ? null : String(keyHeader),
    });
    return { status: 200, body: { sentMessages }, headers: { 'x-line-request-id': requestId } };
  }

  // ---------------------------------------------------------------- API: 上限・bot の情報

  apiQuota(ctx) {
    const q = ctx.ch.quota;
    return { status: 200, body: q.type === 'none' ? { type: 'none' } : { type: 'limited', value: q.value } };
  }

  apiConsumption(ctx) {
    return { status: 200, body: { totalUsage: ctx.ch.usage.get(this.monthKey()) || 0 } };
  }

  apiBotInfo(ctx) {
    const ch = ctx.ch;
    return { status: 200, body: { userId: ch.botUserId, basicId: ch.basicId, displayName: ch.displayName, chatMode: 'bot', markAsReadMode: 'manual' } };
  }

  // ---------------------------------------------------------------- API: グループと複数人トーク

  chatFromParams(ctx, kind, apiName) {
    const idName = kind === 'group' ? 'groupId' : 'roomId';
    const raw = ctx.params.id;
    const form = kind === 'group' ? ID_FORM.C : ID_FORM.R;
    if (!form.test(raw)) throw new HttpError(400, { message: "The value for the '" + idName + "' parameter is invalid" });
    if (ctx.ch.unavailable.has(apiName)) throw new HttpError(403, { message: 'Access to this API is not available for your account' });
    const c = this.chats.get(raw);
    if (!c || c.type !== kind || c.botChannelId !== ctx.ch.id) throw new HttpError(404, { message: 'Not found' });
    return c;
  }

  apiGroupSummary(ctx) {
    const c = this.chatFromParams(ctx, 'group', 'groupSummary');
    const body = { groupId: c.id, groupName: c.name };
    if (c.pictureUrl) body.pictureUrl = c.pictureUrl;
    return { status: 200, body };
  }

  apiMemberCount(kind) {
    return function memberCount(ctx) {
      const c = this.chatFromParams(ctx, kind, 'groupMemberCount');
      return { status: 200, body: { count: c.members.size } };
    };
  }

  apiMemberProfile(kind) {
    return function memberProfile(ctx) {
      const c = this.chatFromParams(ctx, kind, 'groupMemberProfile');
      const uid = ctx.params.uid;
      if (!ID_FORM.U.test(uid)) throw new HttpError(400, { message: "The value for the 'userId' parameter is invalid" });
      const u = this.users.get(uid);
      if (!u || !c.members.has(uid)) throw new HttpError(404, { message: 'Not found' });
      const body = { displayName: u.displayName, userId: u.id };
      if (u.pictureUrl) body.pictureUrl = u.pictureUrl;
      return { status: 200, body };
    };
  }

  // ---------------------------------------------------------------- API: Webhook の設定

  validEndpoint(endpoint) {
    if (typeof endpoint !== 'string' || endpoint.length === 0 || endpoint.length > 500) return false;
    let u;
    try {
      u = new URL(endpoint);
    } catch {
      return false;
    }
    if (u.protocol === 'https:') return true;
    return u.protocol === 'http:' && this.allowHttpEndpoint;
  }

  apiWebhookSet(ctx) {
    const b = ctx.json;
    if (!isPlainObject(b) || !this.validEndpoint(b.endpoint)) throw new HttpError(400, { message: 'Invalid webhook endpoint URL' });
    ctx.ch.endpoint = b.endpoint;
    return { status: 200, body: {} };
  }

  apiWebhookGet(ctx) {
    if (!ctx.ch.endpoint) throw new HttpError(404, { message: 'Webhook endpoint not found' });
    return { status: 200, body: { endpoint: ctx.ch.endpoint, active: ctx.ch.useWebhook } };
  }

  /** 検証の API だけは、非同期(模擬が Webhook の URL へ検証用の空の出来事を送る)。 */
  async apiWebhookTest(ctx) {
    const b = isPlainObject(ctx.json) ? ctx.json : {};
    const endpoint = b.endpoint === undefined ? ctx.ch.endpoint : b.endpoint;
    if (b.endpoint !== undefined && !this.validEndpoint(b.endpoint)) throw new HttpError(400, { message: 'Invalid webhook endpoint URL' });
    if (!endpoint) throw new HttpError(404, { message: 'Webhook endpoint not found' });
    const stamp = new Date(this.now()).toISOString();
    const probe = { ...ctx.ch, endpoint };
    const r = await this.postWebhook(probe, []);
    if (!r.sent) {
      const reason = r.reason === 'timeout' ? 'REQUEST_TIMEOUT' : 'COULD_NOT_CONNECT';
      return { status: 200, body: { success: false, timestamp: stamp, statusCode: 0, reason, detail: reason === 'REQUEST_TIMEOUT' ? 'The request timed out' : 'Could not connect to the endpoint' } };
    }
    if (!r.ok) {
      return { status: 200, body: { success: false, timestamp: stamp, statusCode: r.status, reason: 'ERROR_STATUS_CODE', detail: 'The endpoint returned a status code other than 200: ' + r.status } };
    }
    return { status: 200, body: { success: true, timestamp: stamp, statusCode: r.status, reason: 'OK', detail: String(r.status) } };
  }

  // ---------------------------------------------------------------- 制御の口(HTTP・世界を動かす口と管理の画面の代わり)

  async handleControl(method, segs, raw) {
    let input = {};
    if (raw.length > 0) {
      try {
        input = JSON.parse(raw.toString('utf8'));
      } catch {
        throw new SimError('bad_argument', 'the body must be JSON');
      }
    }
    if (!isPlainObject(input)) throw new SimError('bad_argument', 'the body must be a JSON object');
    const route = CONTROL.find((c) => c.method === method && c.match(segs));
    if (!route) throw new SimError('unknown_route', method + ' ' + segs.join('/'), 404);
    const out = await route.run.call(this, segs, input);
    return { status: 200, body: { ok: true, ...out } };
  }
}

// ------------------------------------------------------------------ 経路の表(区切りごとに分けて持つ)

const ROUTES = [
  { name: 'token', method: 'POST', segs: ['oauth2', 'v2.1', 'token'], auth: false, body: 'form', handler: LineSim.prototype.apiIssueToken },
  { name: 'reply', method: 'POST', segs: ['v2', 'bot', 'message', 'reply'], body: 'json', handler: LineSim.prototype.apiReply },
  { name: 'push', method: 'POST', segs: ['v2', 'bot', 'message', 'push'], body: 'json', handler: LineSim.prototype.apiPush },
  { name: 'quota', method: 'GET', segs: ['v2', 'bot', 'message', 'quota'], handler: LineSim.prototype.apiQuota },
  { name: 'consumption', method: 'GET', segs: ['v2', 'bot', 'message', 'quota', 'consumption'], handler: LineSim.prototype.apiConsumption },
  { name: 'botInfo', method: 'GET', segs: ['v2', 'bot', 'info'], handler: LineSim.prototype.apiBotInfo },
  { name: 'groupSummary', method: 'GET', segs: ['v2', 'bot', 'group', ':id', 'summary'], handler: LineSim.prototype.apiGroupSummary },
  { name: 'groupMemberCount', method: 'GET', segs: ['v2', 'bot', 'group', ':id', 'members', 'count'], handler: LineSim.prototype.apiMemberCount('group') },
  { name: 'groupMemberProfile', method: 'GET', segs: ['v2', 'bot', 'group', ':id', 'member', ':uid'], handler: LineSim.prototype.apiMemberProfile('group') },
  { name: 'roomMemberCount', method: 'GET', segs: ['v2', 'bot', 'room', ':id', 'members', 'count'], handler: LineSim.prototype.apiMemberCount('room') },
  { name: 'roomMemberProfile', method: 'GET', segs: ['v2', 'bot', 'room', ':id', 'member', ':uid'], handler: LineSim.prototype.apiMemberProfile('room') },
  { name: 'webhookSet', method: 'PUT', segs: ['v2', 'bot', 'channel', 'webhook', 'endpoint'], body: 'json', handler: LineSim.prototype.apiWebhookSet },
  { name: 'webhookGet', method: 'GET', segs: ['v2', 'bot', 'channel', 'webhook', 'endpoint'], handler: LineSim.prototype.apiWebhookGet },
  { name: 'webhookTest', method: 'POST', segs: ['v2', 'bot', 'channel', 'webhook', 'test'], body: 'json', handler: LineSim.prototype.apiWebhookTest },
];

/** 制御の口の表。match は経路の区切りの並びを見て、run が本体の方法を呼ぶ。 */
const CONTROL = [];

function control(method, shape, run) {
  const parts = shape.split('/');
  CONTROL.push({
    method,
    match: (segs) => segs.length === parts.length && parts.every((p, i) => p[0] === ':' || p === segs[i]),
    run(segs, input) {
      const params = {};
      parts.forEach((p, i) => {
        if (p[0] === ':') params[p.slice(1)] = segs[i];
      });
      return run.call(this, params, input);
    },
  });
}

control('GET', 'health', function () {
  return { alive: true };
});
control('GET', 'info', function () {
  return this.describeSim();
});
control('POST', 'advance', async function (_p, i) {
  return this.advanceAndRedeliver(i.ms);
});
control('POST', 'channels', function (_p, i) {
  return this.createChannel(i);
});
control('GET', 'channels/:id', function (p) {
  return this.describeChannel(p.id);
});
control('POST', 'channels/:id/secret-file', function (p, i) {
  return this.writeChannelSecretFile(p.id, i.file);
});
control('POST', 'channels/:id/keys', function (p, i) {
  return this.registerPublicKey(p.id, i.jwk);
});
control('PUT', 'channels/:id/webhook-use', function (p, i) {
  return this.setWebhookUse(p.id, i.on);
});
control('PUT', 'channels/:id/webhook-redelivery', function (p, i) {
  return this.setWebhookRedelivery(p.id, i.on);
});
control('PUT', 'channels/:id/webhook-endpoint', function (p, i) {
  return this.setWebhookEndpoint(p.id, i.endpoint);
});
control('PUT', 'channels/:id/allow-join-groups', function (p, i) {
  return this.setAllowJoinGroups(p.id, i.on);
});
control('PUT', 'channels/:id/quota', function (p, i) {
  return this.setQuota(p.id, i);
});
control('PUT', 'channels/:id/api-availability', function (p, i) {
  return this.setApiAvailability(p.id, i.name, i.available);
});
control('POST', 'users', function (_p, i) {
  return this.createUser(i);
});
control('POST', 'groups', function (_p, i) {
  return this.createGroup(i);
});
control('GET', 'chats/:id', function (p) {
  return this.describeChat(p.id);
});
control('POST', 'channels/:id/friends', async function (p, i) {
  return this.befriend(p.id, i.userId);
});
control('POST', 'channels/:id/blocks', async function (p, i) {
  return this.block(p.id, i.userId);
});
control('POST', 'channels/:id/invite-bot', async function (p, i) {
  return this.inviteBot(p.id, i.chatId, i.byUserId);
});
control('POST', 'channels/:id/remove-bot', async function (p, i) {
  return this.removeBot(p.id, i.chatId);
});
control('POST', 'chats/:id/join', async function (p, i) {
  return this.joinChat(p.id, i.userId);
});
control('POST', 'chats/:id/leave', async function (p, i) {
  return this.leaveChat(p.id, i.userId);
});
control('POST', 'say', async function (_p, i) {
  return this.say(i);
});
control('POST', 'events/:id/redeliver', async function (p) {
  return this.redeliver(p.id);
});
control('GET', 'channels/:id/sent', function (p) {
  return { sent: this.sent(p.id) };
});
control('GET', 'channels/:id/events', function (p) {
  return { events: this.eventLog(p.id) };
});
control('GET', 'channels/:id/requests', function (p) {
  return { requests: this.requests(p.id) };
});
control('GET', 'channels/:id/usage', function (p) {
  return this.usage(p.id);
});
control('POST', 'fail-next', function (_p, i) {
  return this.failNext(i);
});
control('POST', 'clear-failures', function () {
  return this.clearFailures();
});
control('POST', 'shutdown', function () {
  setTimeout(() => {
    this.stop().catch(() => null);
  }, 20);
  return { stopping: true };
});

/** 模擬を作る。使い終わったら stop() を呼ぶ。 */
export function createLineSim(options = {}) {
  return new LineSim(options);
}

export const LOOPBACK_HOST = LOOPBACK;
export const LIMITS = Object.freeze({
  replyWindowMs: REPLY_WINDOW_MS,
  retryKeyKeepMs: RETRY_KEY_KEEP_MS,
  jwtLifetimeMaxS: JWT_LIFETIME_MAX_S,
  tokenLifetimeMaxS: TOKEN_LIFETIME_MAX_S,
  tokensPerChannelMax: TOKENS_PER_CHANNEL_MAX,
  textMax: TEXT_MAX,
  messagesMax: MESSAGES_MAX,
  mentionsMax: MENTIONS_MAX,
});
