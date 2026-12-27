import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { makeTestApp } from '../testing.ts';
import { capture, comment, newThread, world } from './threads.testkit.ts';

let t: ReturnType<typeof makeTestApp>;
beforeEach(() => (t = makeTestApp()));
afterEach(() => t.cleanup());

test('reactions on threads, comments and messages, with visibility', async () => {
  const w = await world(t);
  const events = capture(t);
  const th = await newThread(w.admin, w.pub);
  const c = await comment(w.admin, th.id);

  let res = await w.bob.post('/reactions', { targetType: 'thread', targetId: th.id, emoji: '👍' });
  assert.deepEqual(res.json.reactions, { '👍': [w.ids.bob] });
  await w.cara.post('/reactions', { targetType: 'thread', targetId: th.id, emoji: '👍' });
  res = await w.bob.post('/reactions', { targetType: 'thread', targetId: th.id, emoji: '👍' });
  assert.deepEqual(res.json.reactions, { '👍': [w.ids.bob, w.ids.cara] }, 'idempotent');
  assert.deepEqual((await w.admin.get(`/threads/${th.id}`)).json.thread.reactions, { '👍': [w.ids.bob, w.ids.cara] });
  assert.ok((await w.admin.get(`/threads/${th.id}`)).json.thread.participants.includes(w.ids.bob), 'reacting makes you a participant');
  res = await w.bob.del('/reactions', { targetType: 'thread', targetId: th.id, emoji: '👍' });
  assert.deepEqual(res.json.reactions, { '👍': [w.ids.cara] });

  await w.bob.post('/reactions', { targetType: 'comment', targetId: c.id, emoji: '❤️' });
  assert.deepEqual((await w.admin.get(`/threads/${th.id}/comments`)).json.comments[0].reactions, { '❤️': [w.ids.bob] });

  const secret = await newThread(w.admin, w.priv);
  const sc = await comment(w.admin, secret.id);
  for (const [who, type, id] of [['cara', 'thread', secret.id], ['cara', 'comment', sc.id], ['guest', 'thread', th.id], ['guest', 'comment', c.id]] as const) {
    assert.equal((await w[who].post('/reactions', { targetType: type, targetId: id, emoji: '👀' })).status, 404, `${who} ${type}`);
    assert.equal((await w[who].del('/reactions', { targetType: type, targetId: id, emoji: '👀' })).status, 404);
  }
  assert.equal((await w.bob.post('/reactions', { targetType: 'thread', targetId: th.id, emoji: '' })).status, 400);
  await w.admin.del(`/comments/${c.id}`);
  assert.equal((await w.bob.post('/reactions', { targetType: 'comment', targetId: c.id, emoji: '👍' })).status, 404);

  for (const emoji of ['constructor', '__proto__', 'toString', 'a b', 'x'.repeat(65)]) {
    assert.equal((await w.bob.post('/reactions', { targetType: 'thread', targetId: th.id, emoji })).status, 400, emoji);
  }
  assert.equal((await w.bob.post('/reactions', { targetType: 'thread', targetId: th.id, emoji: ':shipit:' })).status, 200);
  t.db.prepare("INSERT INTO reactions (target_type, target_id, user_id, emoji, created_at) VALUES ('thread', ?, ?, 'constructor', 0)").run(th.id, w.ids.dan);
  const reread = await w.admin.get(`/threads/${th.id}`);
  assert.equal(reread.status, 200, 'a stored odd key does not break serialization');
  assert.deepEqual(reread.json.thread.reactions.constructor, [w.ids.dan]);

  const now = Math.floor(Date.now() / 1000);
  t.db.prepare('INSERT INTO conversations (id, workspace_id, creator, created_at, last_active_at, last_obj_index) VALUES (?, ?, ?, ?, ?, 0)')
    .run(40, w.ws, w.ids.bob, now, now);
  for (const uid of [w.ids.bob, w.ids.guest]) t.db.prepare('INSERT INTO conversation_users (conversation_id, user_id) VALUES (?, ?)').run(40, uid);
  t.db.prepare('INSERT INTO conversation_messages (id, conversation_id, workspace_id, creator, content, posted_at, obj_index) VALUES (?, ?, ?, ?, ?, ?, 0)')
    .run(900, 40, w.ws, w.ids.bob, 'hi', now);
  events.clear();
  res = await w.guest.post('/reactions', { targetType: 'message', targetId: 900, emoji: '😀' });
  assert.deepEqual(res.json.reactions, { '😀': [w.ids.guest] });
  assert.deepEqual(events.recipients('reaction.updated'), [w.ids.bob, w.ids.guest].sort((a, b) => a - b));
  assert.equal((await w.admin.post('/reactions', { targetType: 'message', targetId: 900, emoji: '😀' })).status, 404, 'admins are not in the conversation');
});
