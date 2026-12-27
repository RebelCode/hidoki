import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeApiApp } from '../api/testkit.ts';
import { now, one, run } from '../db/db.ts';
import { capture, world } from '../routes/threads.testkit.ts';
import { sweepReminders } from './saved-items.ts';

// Remind me: the sweep that brings a thread back to the Inbox, or marks a conversation unread, and
// sends one push.

async function setup() {
  const t = makeApiApp();
  const w = await world(t as any);
  const events = capture(t as any);
  const thread = await w.bob.post(`/channels/${w.pub}/threads`, { title: 'Launch plan', content: 'Shipping Friday' });
  const threadId = thread.json.thread.id as number;
  const c = await w.bob.post(`/threads/${threadId}/comments`, { content: 'Copy is ready for review' });
  const commentId = c.json.comment.id as number;
  const dm = await w.bob.post(`/workspaces/${w.ws}/conversations`, { userIds: [w.ids.admin] });
  const conversationId = dm.json.conversation.id as number;
  await w.bob.post(`/conversations/${conversationId}/messages`, { content: 'First' });
  const m = await w.bob.post(`/conversations/${conversationId}/messages`, { content: 'Can you call me tomorrow?' });
  const messageId = m.json.message.id as number;
  await w.bob.post(`/conversations/${conversationId}/messages`, { content: 'Third' });
  // Due now: the sweep looks for remind_at <= its clock.
  const due = () => run(t.db, 'UPDATE saved_items SET remind_at = ? WHERE remind_at IS NOT NULL', now() - 1);
  const remind = async (type: string, id: number) => {
    const res = await w.admin.put(`/saved-items/${type}/${id}`, { remindAt: now() + 3600 });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    due();
  };
  const settle = () => new Promise((r) => setTimeout(r, 30));
  const pushes = () => events.sent.filter((e) => e.event.type === 'notification' && (e.event.data as any).title?.startsWith('Reminder: '));
  const inbox = async () => {
    const res = await w.admin.get(`/workspaces/${w.ws}/inbox`);
    assert.equal(res.status, 200, JSON.stringify(res.json));
    return (res.json.threads ?? res.json.data) as any[];
  };
  return { t, w, events, threadId, commentId, conversationId, messageId, due, remind, settle, pushes, inbox };
}

test('a reminder on a comment brings its thread back to the Inbox, not done, in Needs you with the reason Reminder', async () => {
  const s = await setup();
  try {
    await s.w.admin.post(`/threads/${s.threadId}/done`, {});
    await s.remind('comment', s.commentId);
    s.events.clear();
    assert.equal(sweepReminders(s.t.deps), 1);
    await s.settle();
    const row = (await s.inbox()).find((x) => x.id === s.threadId);
    assert.ok(row, 'back in the Inbox');
    assert.equal(row.done, false);
    assert.ok(row.reminderAt > 0);
    assert.equal(row.triage.reason, 'reminder');
    assert.equal(row.triage.bucket, 'needs_you');
    assert.ok(row.triage.why.includes('You asked to be reminded'));
    const pushed = s.pushes();
    assert.equal(pushed.length, 1, 'one push');
    assert.deepEqual(pushed[0]!.userIds, [s.w.ids.admin], 'to the person only');
    assert.equal((pushed[0]!.event.data as any).title, 'Reminder: Launch plan');
    assert.equal((pushed[0]!.event.data as any).body, 'Copy is ready for review');
    assert.ok((pushed[0]!.event.data as any).url.endsWith(`/t/${s.threadId}#c${s.commentId}`));
    const item = s.events.sent.find((e) => e.event.type === 'saved_item.updated');
    assert.ok((item!.event.data as any).item.remindedAt > 0);
    assert.equal(sweepReminders(s.t.deps), 0, 'it fires once');
    assert.equal(one(s.t.db, "SELECT 1 FROM notification_digest WHERE title LIKE 'Reminder:%'"), undefined, 'and never waits for the email digest');

    await s.w.admin.post(`/threads/${s.threadId}/done`, {});
    await s.w.admin.post(`/threads/${s.threadId}/undone`, {});
    const after = (await s.inbox()).find((x) => x.id === s.threadId);
    assert.equal(after.reminderAt, null, 'marking it done clears the reminder');
    assert.notEqual(after.triage.reason, 'reminder');
  } finally {
    s.t.cleanup();
  }
});

test('completing or removing the item clears the reason too', async () => {
  const s = await setup();
  try {
    await s.remind('thread', s.threadId);
    sweepReminders(s.t.deps);
    assert.equal((await s.inbox()).find((x) => x.id === s.threadId).triage.reason, 'reminder');
    await s.w.admin.put(`/saved-items/thread/${s.threadId}`, { state: 'completed' });
    const row = (await s.inbox()).find((x) => x.id === s.threadId);
    assert.equal(row.reminderAt, null);
    assert.notEqual(row.triage.reason, 'reminder');
    assert.equal(row.done, false, "completing doesn't mark the thread done");

    await s.remind('comment', s.commentId);
    sweepReminders(s.t.deps);
    assert.equal((await s.inbox()).find((x) => x.id === s.threadId).triage.reason, 'reminder');
    await s.w.admin.del(`/saved-items/comment/${s.commentId}`);
    assert.equal((await s.inbox()).find((x) => x.id === s.threadId).reminderAt, null);
  } finally {
    s.t.cleanup();
  }
});

test('a reminder on a message marks its conversation unread from that message and moves it out of Done', async () => {
  const s = await setup();
  try {
    await s.w.admin.post(`/conversations/${s.conversationId}/read`, {});
    await s.w.admin.post(`/conversations/${s.conversationId}/archive`, {});
    await s.remind('message', s.messageId);
    s.events.clear();
    assert.equal(sweepReminders(s.t.deps), 1);
    await s.settle();
    const cu = one<{ last_read_obj_index: number; archived: number }>(s.t.db,
      'SELECT last_read_obj_index, archived FROM conversation_users WHERE conversation_id = ? AND user_id = ?', s.conversationId, s.w.ids.admin)!;
    const idx = one<{ obj_index: number }>(s.t.db, 'SELECT obj_index FROM conversation_messages WHERE id = ?', s.messageId)!.obj_index;
    assert.equal(cu.last_read_obj_index, idx - 1);
    assert.equal(cu.archived, 0);
    assert.deepEqual(s.events.recipients('conversation.updated'), [s.w.ids.admin]);
    assert.deepEqual(s.events.recipients('unread.updated'), [s.w.ids.admin]);
    const pushed = s.pushes();
    assert.equal(pushed.length, 1);
    assert.equal((pushed[0]!.event.data as any).title, 'Reminder: bob');
    assert.ok((pushed[0]!.event.data as any).url.endsWith(`/msg/${s.conversationId}#m${s.messageId}`));
  } finally {
    s.t.cleanup();
  }
});

test('no push while snoozed, but the thread still comes back; a muted thread still reminds', async () => {
  const s = await setup();
  try {
    run(s.t.db, 'UPDATE users SET snooze_until = ? WHERE id = ?', now() + 3600, s.w.ids.admin);
    await s.remind('comment', s.commentId);
    s.events.clear();
    sweepReminders(s.t.deps);
    await s.settle();
    assert.equal(s.pushes().length, 0, 'snoozed');
    assert.equal((await s.inbox()).find((x) => x.id === s.threadId)?.triage.reason, 'reminder', 'the item still returns');

    run(s.t.db, 'UPDATE users SET snooze_until = NULL WHERE id = ?', s.w.ids.admin);
    await s.w.admin.post(`/threads/${s.threadId}/mute`, { until: now() + 3600 });
    await s.remind('thread', s.threadId);
    s.events.clear();
    sweepReminders(s.t.deps);
    await s.settle();
    assert.equal(s.pushes().length, 1, 'a reminder gets through a mute');
  } finally {
    s.t.cleanup();
  }
});

test('a reminder on a deleted or hidden post does nothing and the item is removed', async () => {
  const s = await setup();
  try {
    await s.remind('comment', s.commentId);
    await s.w.bob.del(`/comments/${s.commentId}`);
    s.events.clear();
    assert.equal(sweepReminders(s.t.deps), 0);
    await s.settle();
    assert.equal(s.pushes().length, 0);
    assert.equal(one(s.t.db, "SELECT 1 FROM saved_items WHERE target_type = 'comment'"), undefined);
    assert.ok(s.events.sent.some((e) => e.event.type === 'saved_item.deleted'));

    const secret = await s.w.admin.post(`/channels/${s.w.priv}/threads`, { title: 'Secret', content: 'Hush' });
    const id = secret.json.thread.id as number;
    const r = await s.w.bob.put(`/saved-items/thread/${id}`, { remindAt: now() + 3600 });
    assert.equal(r.status, 200);
    s.due();
    await s.w.admin.put(`/channels/${s.w.priv}/members`, { userIds: [s.w.ids.admin] });
    s.events.clear();
    assert.equal(sweepReminders(s.t.deps), 0);
    await s.settle();
    assert.equal(s.pushes().length, 0);
    assert.equal(one(s.t.db, "SELECT 1 FROM saved_items WHERE target_type = 'thread'"), undefined);
  } finally {
    s.t.cleanup();
  }
});
