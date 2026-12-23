// LINE の口(spec/delivery.md §8・spec/cli.md 付録 A.2 line-client)。
// 呼んでよい API だけを持つ薄い口。宛先の頭は設定 line.apiBase。外とのやり取りは ctx.ports.fetchImpl だけを通す。
// 失敗を返す時は、状態コードと口の名前だけを detail に書く(認証のヘッダーと本文を書かない)。

export const REQUEST_TIMEOUT_MS = 10000;
const BODY_READ_MAX = 65536;
const ID_FORM = Object.freeze({
  user: /^U[0-9a-f]{32}$/,
  group: /^C[0-9a-f]{32}$/,
  room: /^R[0-9a-f]{32}$/,
});
const ASSERTION_TYPE = ['urn', 'ietf', 'params', 'oauth', 'client-assertion-type', 'jwt-bearer'].join(':');

// 口の名前の一覧(これ以外の口は持たない)。
export const LINE_CLIENT_METHODS = Object.freeze([
  'reply',
  'push',
  'groupSummary',
  'memberCount',
  'memberProfile',
  'botInfo',
  'quota',
  'consumption',
  'setWebhookEndpoint',
  'getWebhookEndpoint',
  'testWebhookEndpoint',
  'issueToken',
  'textMessage',
  'textV2Message',
]);

// textV2 の本文から置き場の名前を拾う。`{{` と `}}` は文字の波かっこ。
export function slotNamesOf(text) {
  const names = [];
  const s = String(text);
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === '{') {
      if (s[i + 1] === '{') {
        i += 2;
        continue;
      }
      const j = s.indexOf('}', i + 1);
      if (j < 0) break;
      const name = s.slice(i + 1, j);
      if (/^[A-Za-z0-9_]{1,20}$/.test(name) && !names.includes(name)) names.push(name);
      i = j + 1;
      continue;
    }
    if (c === '}' && s[i + 1] === '}') {
      i += 2;
      continue;
    }
    i += 1;
  }
  return names;
}

function mentionSubstitution(target) {
  if (target && target.all === true) return { type: 'mention', mentionee: { type: 'all' } };
  return { type: 'mention', mentionee: { type: 'user', userId: String(target?.userId ?? '') } };
}

export function createLineClient(ctx) {
  const fetchImpl = ctx.ports?.fetchImpl ?? ((...args) => globalThis.fetch(...args));
  const timeoutMs = Number.isInteger(ctx.limits?.lineRequestTimeoutMs) ? ctx.limits.lineRequestTimeoutMs : REQUEST_TIMEOUT_MS;
  const R = ctx.reasons;

  function apiBase() {
    const base = String(ctx.config?.line?.apiBase ?? '');
    return base.replace(/\/+$/, '');
  }

  function failWith(reason, detail, status = null, extra = {}) {
    const err = new R.ReasonError(reason, detail);
    return Object.assign(err, { status }, extra);
  }

  async function readBody(res) {
    let text = '';
    try {
      text = await res.text();
    } catch {
      return null;
    }
    if (text.length === 0 || text.length > BODY_READ_MAX) return null;
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  }

  // 1 回の呼び出し。網の失敗と時間切れは status null・transient true の line_api_error。
  async function call(route, { method, path, json, form, headers = {}, auth = true }) {
    const init = { method, headers: { ...headers } };
    if (auth) {
      const token = await ctx.parts.token.getAccessToken();
      init.headers.authorization = `Bearer ${token}`;
    }
    if (json !== undefined) {
      init.headers['content-type'] = 'application/json';
      init.body = JSON.stringify(json);
    } else if (form !== undefined) {
      init.headers['content-type'] = 'application/x-www-form-urlencoded';
      init.body = new URLSearchParams(form).toString();
    }
    init.signal = AbortSignal.timeout(timeoutMs);
    let res;
    try {
      res = await fetchImpl(`${apiBase()}/${path}`, init);
    } catch (err) {
      const kind = err && (err.name === 'TimeoutError' || err.name === 'AbortError') ? 'timeout' : 'network';
      throw failWith('line_api_error', `${route} ${kind}`, null, { transient: true });
    }
    const body = await readBody(res);
    return { status: res.status, body };
  }

  function apiError(route, status) {
    return failWith('line_api_error', `${route} ${status}`, status, { transient: status >= 500 });
  }

  function checkId(kind, id) {
    if (!ID_FORM[kind] || !ID_FORM[kind].test(String(id))) {
      throw failWith('line_api_error', `${kind} id form`, null);
    }
  }

  async function reply(replyToken, messages) {
    const r = await call('reply', { method: 'POST', path: 'v2/bot/message/reply', json: { replyToken: String(replyToken), messages } });
    if (r.status === 200) return { status: 200 };
    if (r.status === 400) throw failWith('reply_rejected', `reply ${r.status}`, r.status);
    throw apiError('reply', r.status);
  }

  async function push(to, messages, retryKey) {
    const headers = retryKey ? { 'x-line-retry-key': String(retryKey) } : {};
    const r = await call('push', { method: 'POST', path: 'v2/bot/message/push', json: { to: String(to), messages }, headers });
    if (r.status === 200) return { status: 200, accepted: false };
    if (r.status === 409) return { status: 409, accepted: true };
    throw apiError('push', r.status);
  }

  async function groupSummary(groupId) {
    checkId('group', groupId);
    const r = await call('groupSummary', { method: 'GET', path: `v2/bot/group/${groupId}/summary` });
    if (r.status === 200 && r.body && typeof r.body.groupName === 'string') return { groupName: r.body.groupName };
    throw apiError('groupSummary', r.status);
  }

  async function memberCount(type, id) {
    if (type !== 'group' && type !== 'room') throw failWith('push_recipients_unknown', 'memberCount type', null);
    try {
      checkId(type, id);
      const r = await call('memberCount', { method: 'GET', path: `v2/bot/${type}/${id}/members/count` });
      const count = r.body?.count;
      if (r.status === 200 && Number.isInteger(count) && count >= 0) return count;
      throw failWith('push_recipients_unknown', `memberCount ${r.status}`, r.status);
    } catch (err) {
      if (err?.reason === 'push_recipients_unknown') throw err;
      throw failWith('push_recipients_unknown', `memberCount ${err?.reason ?? 'error'}`, err?.status ?? null);
    }
  }

  async function memberProfile(type, conversationId, userId) {
    if (type !== 'group' && type !== 'room') throw failWith('line_api_error', 'memberProfile type', null);
    checkId(type, conversationId);
    checkId('user', userId);
    const r = await call('memberProfile', { method: 'GET', path: `v2/bot/${type}/${conversationId}/member/${userId}` });
    if (r.status === 200) return { displayName: typeof r.body?.displayName === 'string' ? r.body.displayName : null };
    if (r.status === 404) return null;
    throw apiError('memberProfile', r.status);
  }

  async function botInfo() {
    const r = await call('botInfo', { method: 'GET', path: 'v2/bot/info' });
    if (r.status === 200 && r.body && typeof r.body.userId === 'string') {
      return { userId: r.body.userId, displayName: typeof r.body.displayName === 'string' ? r.body.displayName : null };
    }
    throw apiError('botInfo', r.status);
  }

  async function quota() {
    const r = await call('quota', { method: 'GET', path: 'v2/bot/message/quota' });
    if (r.status === 200 && r.body && (r.body.type === 'none' || r.body.type === 'limited')) {
      if (r.body.type === 'none') return { type: 'none', value: null };
      if (Number.isInteger(r.body.value) && r.body.value >= 0) return { type: 'limited', value: r.body.value };
    }
    throw apiError('quota', r.status);
  }

  async function consumption() {
    const r = await call('consumption', { method: 'GET', path: 'v2/bot/message/quota/consumption' });
    if (r.status === 200 && Number.isInteger(r.body?.totalUsage) && r.body.totalUsage >= 0) return { totalUsage: r.body.totalUsage };
    throw apiError('consumption', r.status);
  }

  async function setWebhookEndpoint(url) {
    const r = await call('webhookSet', { method: 'PUT', path: 'v2/bot/channel/webhook/endpoint', json: { endpoint: String(url) } });
    if (r.status === 200) return {};
    throw apiError('webhookSet', r.status);
  }

  async function getWebhookEndpoint() {
    const r = await call('webhookGet', { method: 'GET', path: 'v2/bot/channel/webhook/endpoint' });
    if (r.status === 200 && r.body) {
      return { endpoint: typeof r.body.endpoint === 'string' ? r.body.endpoint : null, active: r.body.active === true };
    }
    if (r.status === 404) return { endpoint: null, active: false };
    throw apiError('webhookGet', r.status);
  }

  async function testWebhookEndpoint() {
    const r = await call('webhookTest', { method: 'POST', path: 'v2/bot/channel/webhook/test', json: {} });
    if (r.status === 200 && r.body && typeof r.body.success === 'boolean') {
      return {
        success: r.body.success,
        statusCode: Number.isInteger(r.body.statusCode) ? r.body.statusCode : null,
        reason: typeof r.body.reason === 'string' && /^[A-Z_]{1,40}$/.test(r.body.reason) ? r.body.reason : null,
      };
    }
    throw apiError('webhookTest', r.status);
  }

  // 発行の失敗は、返りの本文を出さずに token_issue_failed。
  async function issueToken(assertion) {
    let r;
    try {
      r = await call('token', {
        method: 'POST',
        path: 'oauth2/v2.1/token',
        auth: false,
        form: { grant_type: 'client_credentials', client_assertion_type: ASSERTION_TYPE, client_assertion: String(assertion) },
      });
    } catch (err) {
      throw failWith('token_issue_failed', `token ${err?.status ?? 'network'}`, err?.status ?? null);
    }
    const b = r.body;
    if (r.status === 200 && b && typeof b.access_token === 'string' && b.access_token.length > 0 && Number.isInteger(b.expires_in) && b.expires_in > 0) {
      ctx.log?.addSecret?.(b.access_token);
      return { accessToken: b.access_token, expiresIn: b.expires_in, keyId: typeof b.key_id === 'string' ? b.key_id : null };
    }
    throw failWith('token_issue_failed', `token ${r.status}`, r.status);
  }

  function textMessage(text) {
    return { type: 'text', text: String(text) };
  }

  // mentions は { <置き場>: { userId } | { all: true } }。その本文に在る置き場だけを substitution に入れる。
  function textV2Message(text, mentions = {}) {
    const substitution = {};
    for (const name of slotNamesOf(text)) {
      if (mentions && Object.hasOwn(mentions, name)) substitution[name] = mentionSubstitution(mentions[name]);
    }
    return { type: 'textV2', text: String(text), substitution };
  }

  return Object.freeze({
    reply,
    push,
    groupSummary,
    memberCount,
    memberProfile,
    botInfo,
    quota,
    consumption,
    setWebhookEndpoint,
    getWebhookEndpoint,
    testWebhookEndpoint,
    issueToken,
    textMessage,
    textV2Message,
  });
}
