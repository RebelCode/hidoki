import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { makeTestApp } from '../testing.ts';
import { createCommentRecord } from './comments.ts';
import { createThreadRecord, getThread } from './threads.ts';
import { postMessage } from '../services/conversations.ts';
import { capture, newThread, world } from './threads.testkit.ts';

let t: ReturnType<typeof makeTestApp>;
beforeEach(() => (t = makeTestApp()));
afterEach(() => t.cleanup());

const participants = (threadId: number) =>
  (t.db.prepare('SELECT user_id FROM thread_participants WHERE thread_id = ?').all(threadId) as { user_id: number }[]).map((r) => r.user_id);

test('a system row pulled from Twist does not make its initiator a participant', async () => {
  const w = await world(t);
  const th = await newThread(w.bob, w.pub);
  createCommentRecord(t.deps, {
    thread: getThread(t.db, th.id)!, content: '', creatorId: w.ids.cara, creatorName: 'cara',
    systemMessage: JSON.stringify({ type: 'THREAD_CLOSED', initiatorId: w.ids.cara }),
  });
  assert.equal(participants(th.id).includes(w.ids.cara), false);
  createCommentRecord(t.deps, { thread: getThread(t.db, th.id)!, content: 'real reply', creatorId: w.ids.cara, creatorName: 'cara' });
  assert.equal(participants(th.id).includes(w.ids.cara), true, 'control: a real reply still joins');
});

test('a masked post writes its references under the mask name', async () => {
  const w = await world(t);
  const url = (id: number) => `http://localhost:8080/w/${w.ws}/ch/${w.pub}/t/${id}`;
  const target = await newThread(w.bob, w.pub, { title: 'Target' });
  const source = await newThread(w.cara, w.pub, { title: 'Source' });
  const mask = { name: 'GitHub', avatarUrl: null };
  createCommentRecord(t.deps, { thread: getThread(t.db, source.id)!, content: 'see ' + url(target.id), creatorId: w.ids.cara, creatorName: 'cara', mask });
  const channel = t.db.prepare('SELECT * FROM channels WHERE id = ?').get(w.pub) as any;
  createThreadRecord(t.deps, { channel, title: 'Masked thread', content: 'also ' + url(target.id), creatorId: w.ids.cara, creatorName: 'cara', mask });
  const names = (t.db.prepare("SELECT json_extract(system_message, '$.initiatorName') AS n FROM comments WHERE thread_id = ? AND json_extract(system_message, '$.type') = 'REFERENCE' ORDER BY obj_index").all(target.id) as { n: string }[]).map((r) => r.n);
  assert.deepEqual(names, ['GitHub', 'GitHub']);
  createCommentRecord(t.deps, { thread: getThread(t.db, (await newThread(w.cara, w.pub)).id)!, content: url(target.id), creatorId: w.ids.cara, creatorName: 'cara' });
  const last = t.db.prepare("SELECT json_extract(system_message, '$.initiatorName') AS n FROM comments WHERE thread_id = ? ORDER BY obj_index DESC LIMIT 1").get(target.id) as { n: string };
  assert.equal(last.n, 'cara', 'control: an unmasked post keeps the author name');
});

test('pinning an already pinned thread keeps its place in the pinned list', async () => {
  const w = await world(t);
  const a = await newThread(w.bob, w.pub, { title: 'A' });
  const b = await newThread(w.bob, w.pub, { title: 'B' });
  assert.equal((await w.bob.post(`/threads/${a.id}/pin`)).status, 200);
  assert.equal((await w.bob.post(`/threads/${b.id}/pin`)).status, 200);
  t.db.prepare('UPDATE threads SET pinned_at = ? WHERE id = ?').run(100, a.id);
  t.db.prepare('UPDATE threads SET pinned_at = ? WHERE id = ?').run(200, b.id);
  assert.equal((await w.bob.post(`/threads/${a.id}/pin`)).status, 200);
  const order = (await w.bob.get(`/channels/${w.pub}/threads?pinned=1`)).json.threads.map((x: any) => x.id);
  assert.deepEqual(order, [b.id, a.id]);
  assert.equal((t.db.prepare('SELECT pinned_at AS p FROM threads WHERE id = ?').get(a.id) as any).p, 100);
  assert.equal((await w.bob.post(`/threads/${a.id}/unpin`)).status, 200);
  assert.equal((await w.bob.post(`/threads/${a.id}/pin`)).status, 200);
  assert.ok((t.db.prepare('SELECT pinned_at AS p FROM threads WHERE id = ?').get(a.id) as any).p > 200, 'control: a fresh pin goes to the top');
});

test('a system message pulled into a conversation tells archived members and refreshes unread counts', async () => {
  const w = await world(t);
  const conv = (await w.admin.post(`/workspaces/${w.ws}/conversations`, { userIds: [w.ids.bob] })).json.conversation;
  await w.admin.post(`/conversations/${conv.id}/messages`, { content: 'hello' });
  assert.equal((await w.bob.post(`/conversations/${conv.id}/archive`)).status, 200);
  const seen = capture(t);
  postMessage(t.deps, { conversationId: conv.id, creator: w.ids.admin, content: '', systemMessage: JSON.stringify({ type: 'TITLE_SET', title: 'Plans' }) });
  assert.ok(seen.recipients('conversation.updated').includes(w.ids.bob), 'bob hears the conversation came back');
  assert.ok(seen.recipients('unread.updated').includes(w.ids.bob), 'bob gets fresh unread counts');
});
