import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeTestApp } from '../testing.ts';
import { createCommentRecord } from './comments.ts';
import { getThread } from './threads.ts';
import { comment, newThread, world } from './threads.testkit.ts';

test('an archived channel refuses closing, reopening and moving a thread out', async () => {
  const t = makeTestApp();
  try {
    const w = await world(t);
    const open = await newThread(w.bob, w.pub);
    const closed = await newThread(w.bob, w.pub);
    assert.equal((await w.bob.post(`/threads/${closed.id}/close`)).status, 200, 'control: close works before the archive');
    assert.equal((await w.admin.post(`/channels/${w.pub}/archive`)).status, 200);
    const refused = [
      await w.bob.post(`/threads/${open.id}/close`),
      await w.bob.post(`/threads/${closed.id}/reopen`),
      await w.bob.post(`/threads/${open.id}/move`, { channelId: w.priv }),
    ].map((r) => r.status);
    assert.deepEqual(refused, [403, 403, 403]);
    assert.deepEqual([getThread(t.db, open.id)!.closed, getThread(t.db, open.id)!.channel_id, getThread(t.db, closed.id)!.closed], [0, w.pub, 1]);
  } finally {
    t.cleanup();
  }
});

test('an archived channel refuses new comments, edits, pins and reactions; the sync path still writes', async () => {
  const t = makeTestApp();
  try {
    const w = await world(t);
    const thread = await newThread(w.bob, w.pub);
    const c = await comment(w.bob, thread.id);
    assert.equal((await w.admin.post(`/channels/${w.pub}/archive`)).status, 200);

    const refused = [
      await w.bob.post(`/threads/${thread.id}/comments`, { content: 'late' }),
      await w.bob.patch(`/comments/${c.id}`, { content: 'edited' }),
      await w.bob.patch(`/threads/${thread.id}`, { title: 'renamed' }),
      await w.bob.post(`/threads/${thread.id}/pin`),
      await w.bob.post('/reactions', { targetType: 'comment', targetId: c.id, emoji: '👍' }),
      await w.bob.post('/reactions', { targetType: 'thread', targetId: thread.id, emoji: '👍' }),
    ].map((r) => r.status);
    assert.deepEqual(refused, [403, 403, 403, 403, 403, 403]);
    assert.equal((await w.bob.get(`/threads/${thread.id}`)).status, 200, 'still readable');

    const user = t.db.prepare('SELECT * FROM users WHERE id = ?').get(w.ids.bob) as { id: number; name: string };
    const synced = createCommentRecord(t.deps, { content: 'from Twist', attachments: [], thread: getThread(t.db, thread.id)!, creatorId: user.id, creatorName: user.name } as any);
    assert.ok(synced.id, 'Twist sync and imports write below the routes');
  } finally {
    t.cleanup();
  }
});
