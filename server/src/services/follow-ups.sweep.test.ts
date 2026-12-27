import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeApiApp } from '../api/testkit.ts';
import { now, one, run } from '../db/db.ts';
import { capture, newThread, world } from '../routes/threads.testkit.ts';
import { localDay } from './auto-read.ts';
import { sweepFollowUps } from './follow-ups.ts';
import { zonedEpoch } from './zoned-time.ts';

// The due sweep: at 09:00 on the due day in the assignee's time zone, an open follow-up brings its
// post back once and says "Due today". From the next day it reads as overdue, with no more pushes.

const settle = (ms = 60) => new Promise((r) => setTimeout(r, ms));
const TZ = 'Asia/Tokyo';

async function setup() {
  const t = makeApiApp();
  const w = await world(t as any);
  const events = capture(t as any);
  run(t.db, 'UPDATE users SET timezone = ? WHERE id = ?', TZ, w.ids.bob);
  const thread = await newThread(w.admin, w.pub, { title: 'Budget', content: 'Numbers please' });
  const day = localDay(TZ, now() + 3 * 86400);
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  const at = (h: number, min = 0, plusDays = 0) => zonedEpoch(TZ, y, m, d + plusDays, h, min);
  const dueTitles = () => events.sent.filter((e) => e.event.type === 'notification' && e.userIds.includes(w.ids.bob)
    && (e.event.data as { title: string }).title === 'Due today').length;
  return { t, w, events, thread, day, at, dueTitles };
}

test('surfaces once at 09:00 on the due day in the assignee zone, across ticks and restarts', async () => {
  const s = await setup();
  try {
    const f = (await s.w.admin.post('/follow-ups', { targetType: 'thread', targetId: s.thread.id, assigneeId: s.w.ids.bob, dueOn: s.day })).json;
    assert.equal((await s.w.bob.post(`/threads/${s.thread.id}/done`, {})).status, 200);
    const state = () => one<{ in_inbox: number; done: number }>(s.t.db, 'SELECT in_inbox, done FROM thread_user_state WHERE thread_id = ? AND user_id = ?', s.thread.id, s.w.ids.bob)!;
    assert.equal(state().done, 1);

    assert.equal(sweepFollowUps(s.t.deps, s.at(8, 59)), 0, 'not before 09:00 local');
    assert.equal(sweepFollowUps(s.t.deps, s.at(9, 0)), 1);
    assert.deepEqual({ ...state() }, { in_inbox: 1, done: 0 }, 'back in the Inbox');
    await settle();
    assert.equal(s.dueTitles(), 1);
    assert.equal(one<{ surfaced_on: string }>(s.t.db, 'SELECT surfaced_on FROM follow_ups WHERE id = ?', f.id)!.surfaced_on, s.day);

    // Later ticks and a restart (the row is all the state there is) change nothing.
    assert.equal(sweepFollowUps(s.t.deps, s.at(9, 30)), 0);
    assert.equal(sweepFollowUps(s.t.deps, s.at(10, 0, 1)), 0, 'and no push for overdue');
    await settle();
    assert.equal(s.dueTitles(), 1);

    // The next day it reads as overdue.
    const { followUpJson, getFollowUp } = await import('./follow-ups.ts');
    assert.equal(followUpJson(s.t.db, getFollowUp(s.t.db, f.id)!, { at: s.at(8, 0, 1) }).overdue, true);
    assert.equal(followUpJson(s.t.db, getFollowUp(s.t.db, f.id)!, { at: s.at(23, 0) }).overdue, false);
    assert.equal(followUpJson(s.t.db, getFollowUp(s.t.db, f.id)!, { at: s.at(23, 0) }).dueToday, true);
  } finally {
    await settle();
    s.t.cleanup();
  }
});

test('a message follow-up marks the conversation unread from it on the due day', async () => {
  const s = await setup();
  try {
    const dm = await s.w.admin.post(`/workspaces/${s.w.ws}/conversations`, { userIds: [s.w.ids.bob] });
    const conversationId = dm.json.conversation.id as number;
    const sent = await s.w.admin.post(`/conversations/${conversationId}/messages`, { content: 'Can you check the contract?' });
    const messageId = (sent.json.message?.id ?? sent.json.id) as number;
    await s.w.admin.post(`/conversations/${conversationId}/messages`, { content: 'No rush' });
    await s.w.admin.post('/follow-ups', { targetType: 'message', targetId: messageId, assigneeId: s.w.ids.bob, dueOn: s.day });
    await s.w.bob.post(`/conversations/${conversationId}/read`, {});
    const read = () => one<{ r: number }>(s.t.db, 'SELECT last_read_obj_index AS r FROM conversation_users WHERE conversation_id = ? AND user_id = ?', conversationId, s.w.ids.bob)!.r;
    const objIndex = one<{ i: number }>(s.t.db, 'SELECT obj_index AS i FROM conversation_messages WHERE id = ?', messageId)!.i;
    assert.ok(read() >= objIndex);
    sweepFollowUps(s.t.deps, s.at(9, 1));
    assert.equal(read(), objIndex - 1, 'unread from the message');
  } finally {
    await settle();
    s.t.cleanup();
  }
});

test('creating one on its due day after 09:00 is the surfacing: no second push', async () => {
  const s = await setup();
  try {
    const today = localDay(TZ, now());
    const f = (await s.w.admin.post('/follow-ups', { targetType: 'thread', targetId: s.thread.id, assigneeId: s.w.ids.bob, dueOn: today })).json;
    const surfaced = one<{ surfaced_on: string | null }>(s.t.db, 'SELECT surfaced_on FROM follow_ups WHERE id = ?', f.id)!.surfaced_on;
    const hour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', hourCycle: 'h23' }).format(new Date()));
    assert.equal(surfaced, hour >= 9 ? today : null);
  } finally {
    await settle();
    s.t.cleanup();
  }
});

test('a snoozed assignee gets the Inbox but no push', async () => {
  const s = await setup();
  try {
    await s.w.admin.post('/follow-ups', { targetType: 'thread', targetId: s.thread.id, assigneeId: s.w.ids.bob, dueOn: s.day });
    // Snooze is judged against the real clock.
    run(s.t.db, 'UPDATE users SET snooze_until = ? WHERE id = ?', now() + 86400 * 30, s.w.ids.bob);
    await s.w.bob.post(`/threads/${s.thread.id}/done`, {});
    assert.equal(sweepFollowUps(s.t.deps, s.at(9, 5)), 1);
    await settle();
    assert.equal(s.dueTitles(), 0);
    assert.equal(one<{ done: number }>(s.t.db, 'SELECT done FROM thread_user_state WHERE thread_id = ? AND user_id = ?', s.thread.id, s.w.ids.bob)!.done, 0);
  } finally {
    await settle();
    s.t.cleanup();
  }
});
