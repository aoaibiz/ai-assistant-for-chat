// グループと複数人トークの API(概要・人数・1 人のプロフィール)・bot の情報・上限の API。
import test from 'node:test';
import assert from 'node:assert/strict';
import { startEnv, makeWorld, fakeUser, fakeGroup, fakeRoom } from './support.mjs';

test('グループの概要: 名前を返す。pictureUrl は設定が無ければ付けない', async () => {
  const env = await startEnv({ receiver: false });
  try {
    const w = makeWorld(env);
    await env.sim.inviteBot(w.channelId, w.group);
    const r = await env.api('GET', ['v2', 'bot', 'group', w.group, 'summary']);
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { groupId: w.group, groupName: '週末の予定' });
  } finally {
    await env.stop();
  }
});

test('グループの人数は bot を除いて数え、入退出で変わる', async () => {
  const env = await startEnv({ receiver: false });
  try {
    const w = makeWorld(env);
    await env.sim.inviteBot(w.channelId, w.group);
    const count = async () => (await env.api('GET', ['v2', 'bot', 'group', w.group, 'members', 'count'])).body;
    assert.deepEqual(await count(), { count: 2 });
    await env.sim.joinChat(w.group, w.sato);
    assert.deepEqual(await count(), { count: 3 });
    await env.sim.leaveChat(w.group, w.midori);
    assert.deepEqual(await count(), { count: 2 });
  } finally {
    await env.stop();
  }
});

test('1 人のプロフィール: 居る人は表示名つき・居ない人は 404・形の違う ID は 400', async () => {
  const env = await startEnv({ receiver: false });
  try {
    const w = makeWorld(env);
    await env.sim.inviteBot(w.channelId, w.group);
    const ok = await env.api('GET', ['v2', 'bot', 'group', w.group, 'member', w.midori]);
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.body, { displayName: 'みどり', userId: w.midori });
    const absent = await env.api('GET', ['v2', 'bot', 'group', w.group, 'member', w.sato]);
    assert.equal(absent.status, 404, 'グループに居ない人(世界には居る)');
    assert.equal(absent.body.message, 'Not found');
    assert.equal((await env.api('GET', ['v2', 'bot', 'group', w.group, 'member', fakeUser('9')])).status, 404, '世界に居ない人');
    const bad = await env.api('GET', ['v2', 'bot', 'group', w.group, 'member', 'abc']);
    assert.equal(bad.status, 400);
    assert.equal(bad.body.message, "The value for the 'userId' parameter is invalid");
    await env.sim.leaveChat(w.group, w.midori);
    assert.equal((await env.api('GET', ['v2', 'bot', 'group', w.group, 'member', w.midori])).status, 404, '出た後');
  } finally {
    await env.stop();
  }
});

test('bot が入っていない・居ない・形の違うグループは 404 か 400。部屋の ID をグループの口へ渡すと 400', async () => {
  const env = await startEnv({ receiver: false });
  try {
    const w = makeWorld(env);
    for (const leaf of [['summary'], ['members', 'count'], ['member', w.owner]]) {
      assert.equal((await env.api('GET', ['v2', 'bot', 'group', w.group, ...leaf])).status, 404, 'bot が入る前 ' + leaf.join('/'));
      assert.equal((await env.api('GET', ['v2', 'bot', 'group', fakeGroup('9'), ...leaf])).status, 404, '居ないグループ');
      const bad = await env.api('GET', ['v2', 'bot', 'group', 'abc', ...leaf]);
      assert.equal(bad.status, 400);
      assert.equal(bad.body.message, "The value for the 'groupId' parameter is invalid");
      assert.equal((await env.api('GET', ['v2', 'bot', 'group', fakeRoom('9'), ...leaf])).status, 400, '部屋の ID');
    }
    await env.sim.inviteBot(w.channelId, w.group);
    assert.equal((await env.api('GET', ['v2', 'bot', 'group', w.group, 'summary'])).status, 200);
    await env.sim.removeBot(w.channelId, w.group);
    assert.equal((await env.api('GET', ['v2', 'bot', 'group', w.group, 'summary'])).status, 404, '外された後');
  } finally {
    await env.stop();
  }
});

test('複数人トーク(room)の人数と 1 人のプロフィール', async () => {
  const env = await startEnv({ receiver: false });
  try {
    const w = makeWorld(env);
    const room = env.sim.createGroup({ type: 'room', name: '複数人', members: [w.owner, w.sato] }).chatId;
    await env.sim.inviteBot(w.channelId, room);
    assert.deepEqual((await env.api('GET', ['v2', 'bot', 'room', room, 'members', 'count'])).body, { count: 2 });
    assert.deepEqual((await env.api('GET', ['v2', 'bot', 'room', room, 'member', w.sato])).body, { displayName: '佐藤', userId: w.sato });
    assert.equal((await env.api('GET', ['v2', 'bot', 'room', room, 'member', w.midori])).status, 404);
    const bad = await env.api('GET', ['v2', 'bot', 'room', w.group, 'members', 'count']);
    assert.equal(bad.status, 400, 'グループの ID を部屋の口へ');
    assert.equal(bad.body.message, "The value for the 'roomId' parameter is invalid");
    assert.equal((await env.api('GET', ['v2', 'bot', 'group', room, 'summary'])).status, 400, '部屋の ID をグループの口へ');
  } finally {
    await env.stop();
  }
});

test('そのアカウントで使えない口(setApiAvailability)は 403・戻せば通る', async () => {
  const env = await startEnv({ receiver: false });
  try {
    const w = makeWorld(env);
    await env.sim.inviteBot(w.channelId, w.group);
    for (const [name, segs] of [['groupSummary', ['summary']], ['groupMemberCount', ['members', 'count']], ['groupMemberProfile', ['member', w.owner]]]) {
      env.sim.setApiAvailability(w.channelId, name, false);
      const r = await env.api('GET', ['v2', 'bot', 'group', w.group, ...segs]);
      assert.equal(r.status, 403, name);
      assert.ok(r.body.message);
      env.sim.setApiAvailability(w.channelId, name, true);
      assert.equal((await env.api('GET', ['v2', 'bot', 'group', w.group, ...segs])).status, 200, name);
    }
    assert.throws(() => env.sim.setApiAvailability(w.channelId, 'nothing', false), (e) => e.reason === 'bad_argument');
    assert.deepEqual(env.sim.describeChannel(w.channelId).unavailableApis, []);
  } finally {
    await env.stop();
  }
});

test('bot の情報: 持ち主の ID・表示名・基本 ID(書式は @ から始まる)を返す', async () => {
  const env = await startEnv({ receiver: false });
  try {
    const r = await env.api('GET', ['v2', 'bot', 'info']);
    assert.equal(r.status, 200);
    assert.equal(r.body.userId, env.channel.botUserId);
    assert.match(r.body.userId, /^U[0-9a-f]{32}$/);
    assert.match(r.body.basicId, /^@[0-9a-z]{8}$/);
    assert.equal(r.body.displayName, 'アシスタント');
    assert.ok(['chat', 'bot'].includes(r.body.chatMode));
    assert.ok(['auto', 'manual'].includes(r.body.markAsReadMode));
    assert.equal('premiumId' in r.body, false);
    assert.equal('pictureUrl' in r.body, false);
  } finally {
    await env.stop();
  }
});

test('二つのチャネルは互いの bot・上限・送信数を見ない', async () => {
  const env = await startEnv({ receiver: false });
  try {
    const w = makeWorld(env);
    await env.sim.inviteBot(w.channelId, w.group);
    await env.push(w.group, [{ type: 'text', text: 'a' }]);
    const other = env.sim.createChannel({ displayName: '別のアシスタント' });
    assert.notEqual(other.botUserId, env.channel.botUserId);
    assert.equal(env.sim.usage(other.channelId).totalUsage, 0);
    assert.equal(env.sim.usage(w.channelId).totalUsage, 2);
    await assert.rejects(env.sim.inviteBot(other.channelId, w.group), (e) => e.reason === 'join_not_allowed' || e.reason === 'bot_already_in_chat');
    env.sim.setAllowJoinGroups(other.channelId, true);
    await assert.rejects(env.sim.inviteBot(other.channelId, w.group), (e) => e.reason === 'bot_already_in_chat', '1 つのグループに公式アカウントは 1 つだけ');
  } finally {
    await env.stop();
  }
});
