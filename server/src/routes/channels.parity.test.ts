import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { makeTestApp } from '../testing.ts';
import { comment, mention, newThread, world } from './threads.testkit.ts';

let t: ReturnType<typeof makeTestApp>;
beforeEach(() => (t = makeTestApp()));
afterEach(() => t.cleanup());

const count = (sql: string, ...p: (string | number)[]) => (t.db.prepare(sql).get(...p) as { n: number }).n;

test('delete channel is admin only and removes everything inside it', async () => {
  const w = await world(t);
  const th = await newThread(w.bob, w.pub, { title: 'Doomed thread', content: `hi ${mention('cara', w.ids.cara)}` });
  const c = await comment(w.cara, th.id, { content: 'doomed comment' });
  await w.bob.post(`/threads/${th.id}/star`);
  await w.cara.post(`/reactions`, { targetType: 'comment', targetId: c.id, emoji: '👍' });
  const keep = await newThread(w.bob, w.priv, { title: 'Survivor' });

  assert.equal((await w.bob.del(`/channels/${w.pub}`)).status, 403, 'a member who is not an admin');
  assert.equal((await w.dan.del(`/channels/${w.priv}`)).status, 404, 'a non-member cannot even see it');
  assert.equal((await w.guest.del(`/channels/${w.pub}`)).status, 404);
  assert.equal((await t.client().del(`/channels/${w.pub}`)).status, 401);
  assert.equal((await w.cara.get(`/threads/${th.id}`)).status, 200, 'still there after the refusals');

  const events = [] as string[];
  const hub = t.deps.hub;
  const publish = hub.publish.bind(hub);
  hub.publish = (ids, ev) => { events.push(ev.type); publish(ids, ev); };
  assert.equal((await w.admin.del(`/channels/${w.pub}`)).status, 200);
  assert.ok(events.includes('channel.deleted'));
  assert.equal((await w.cara.get(`/channels/${w.pub}`)).status, 404);
  assert.equal((await w.cara.get(`/threads/${th.id}`)).status, 404);
  assert.equal(count('SELECT count(*) AS n FROM threads WHERE channel_id = ?', w.pub), 0);
  assert.equal(count('SELECT count(*) AS n FROM comments WHERE thread_id = ?', th.id), 0);
  assert.equal(count("SELECT count(*) AS n FROM search WHERE (kind = 'thread' AND ref_id = ?) OR (kind = 'comment' AND ref_id = ?)", th.id, c.id), 0);
  assert.equal(count("SELECT count(*) AS n FROM reactions WHERE target_type = 'comment' AND target_id = ?", c.id), 0);
  assert.equal(count("SELECT count(*) AS n FROM mentions WHERE target_type = 'thread' AND target_id = ?", th.id), 0);
  assert.equal(count('SELECT count(*) AS n FROM thread_user_state WHERE thread_id = ?', th.id), 0);
  assert.equal((await w.bob.get(`/threads/${keep.id}`)).status, 200, 'other channels are untouched');
  assert.equal((await w.admin.del(`/channels/${w.pub}`)).status, 404);
});

test('leaving a private channel as its last non-guest member is a 409', async () => {
  const w = await world(t);
  const room = (await w.admin.post(`/workspaces/${w.ws}/channels`, { name: 'Pair', public: false, userIds: [w.ids.bob, w.ids.guest] })).json.channel.id;
  await w.admin.put(`/channels/${room}/members`, { userIds: [w.ids.bob, w.ids.guest] });
  const res = await w.bob.post(`/channels/${room}/leave`);
  assert.equal(res.status, 409);
  assert.equal(res.json.error?.code ?? res.json.code, 'last_member');
  assert.equal((await w.bob.get(`/channels/${room}`)).json.channel.isMember, true);
  assert.equal((await w.guest.post(`/channels/${room}/leave`)).status, 200, 'a guest can always leave');

  const pair = (await w.admin.post(`/workspaces/${w.ws}/channels`, { name: 'Duo', public: false, userIds: [w.ids.bob, w.ids.cara] })).json.channel.id;
  await w.admin.put(`/channels/${pair}/members`, { userIds: [w.ids.bob, w.ids.cara] });
  assert.equal((await w.bob.post(`/channels/${pair}/leave`)).status, 200, 'someone else is still in');
  assert.equal((await w.cara.post(`/channels/${pair}/leave`)).status, 409);
  assert.equal((await w.dan.post(`/channels/${pair}/leave`)).status, 404, 'a non-member cannot see it');
  assert.equal((await w.cara.post(`/channels/${w.pub}/leave`)).status, 200, 'public channels are not restricted');
});

test('joining a channel you are already in leaves your unread threads unread', async () => {
  const w = await world(t);
  const th = await newThread(w.cara, w.pub, { title: 'Unread for Bob' });
  const unread = () => count('SELECT count(*) AS n FROM threads x LEFT JOIN thread_user_state s ON s.thread_id = x.id AND s.user_id = ? WHERE x.id = ? AND coalesce(s.last_read_obj_index, -1) < x.last_obj_index', w.ids.bob, th.id);
  assert.equal(unread(), 1, 'control: the new thread starts unread for Bob');
  assert.equal((await w.bob.post(`/channels/${w.pub}/join`)).status, 200);
  assert.equal(unread(), 1, 'a join that adds no membership marks nothing read');

  await w.bob.post(`/channels/${w.pub}/leave`);
  const later = await newThread(w.cara, w.pub, { title: 'Posted while Bob was out' });
  assert.equal((await w.bob.post(`/channels/${w.pub}/join`)).status, 200);
  assert.equal(count('SELECT count(*) AS n FROM threads x LEFT JOIN thread_user_state s ON s.thread_id = x.id AND s.user_id = ? WHERE x.id = ? AND coalesce(s.last_read_obj_index, -1) < x.last_obj_index', w.ids.bob, later.id), 0,
    'a real join still starts the newcomer with everything read');
});
