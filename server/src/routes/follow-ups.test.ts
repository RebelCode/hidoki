import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeApiApp } from '../api/testkit.ts';
import { all, one, run } from '../db/db.ts';
import { localDay } from '../services/auto-read.ts';
import { getFollowUp, surfaceDue } from '../services/follow-ups.ts';
import { capture, comment, newThread, world } from './threads.testkit.ts';

// Follow-ups: created by a person on a thread's first post, a comment or a message, tracked by the
// server, and changed only by the people the rules allow.

const settle = (ms = 60) => new Promise((r) => setTimeout(r, ms));

async function setup() {
  const t = makeApiApp();
  const w = await world(t as any);
  const events = capture(t as any);
  const thread = await newThread(w.admin, w.pub, { title: 'Q4 numbers', content: 'Can someone send the Q4 numbers?' });
  const reply = await comment(w.bob, thread.id, { content: 'I can look into it' });
  const dm = await w.admin.post(`/workspaces/${w.ws}/conversations`, { userIds: [w.ids.bob] });
  const conversationId = dm.json.conversation.id as number;
  const sent = await w.bob.post(`/conversations/${conversationId}/messages`, { content: 'Send me the deck when you can' });
  const messageId = (sent.json.message?.id ?? sent.json.id) as number;
  const tomorrow = localDay('UTC', Math.floor(Date.now() / 1000) + 2 * 86400);
  return { t, w, events, thread, reply, conversationId, messageId, tomorrow };
}

const notices = (events: ReturnType<typeof capture>, userId: number) =>
  events.sent.filter((s) => s.event.type === 'notification' && s.userIds.includes(userId)).map((s) => (s.event.data as { title: string }).title);

test('a follow-up on a comment, a first post and a message, shown on each post', async () => {
  const s = await setup();
  try {
    const onComment = await s.w.admin.post('/follow-ups', { targetType: 'comment', targetId: s.reply.id, assigneeId: s.w.ids.bob, dueOn: s.tomorrow, note: 'send the Q4 numbers' });
    assert.equal(onComment.status, 201, JSON.stringify(onComment.json));
    assert.equal(onComment.json.object, 'follow_up');
    assert.equal(onComment.json.threadId, s.thread.id);
    assert.equal(onComment.json.state, 'open');
    assert.equal(onComment.json.overdue, false);
    assert.equal(onComment.json.source, 'person');
    assert.equal(onComment.json.assigneeAccess, 'ok');
    assert.equal(onComment.json.post.threadTitle, 'Q4 numbers');
    const onThread = await s.w.bob.post('/follow-ups', { targetType: 'thread', targetId: s.thread.id, assigneeId: s.w.ids.cara });
    assert.equal(onThread.status, 201, JSON.stringify(onThread.json));
    assert.equal(onThread.json.dueOn, null);
    const onMessage = await s.w.admin.post('/follow-ups', { targetType: 'message', targetId: s.messageId, assigneeId: s.w.ids.bob });
    assert.equal(onMessage.status, 201, JSON.stringify(onMessage.json));
    assert.equal(onMessage.json.conversationId, s.conversationId);

    const comments = await s.w.cara.get(`/threads/${s.thread.id}/comments`);
    const c = (comments.json.comments ?? comments.json.data).find((x: { id: number }) => x.id === s.reply.id);
    assert.deepEqual(c.followUps.map((f: { id: number }) => f.id), [onComment.json.id], 'everyone who sees the comment sees its chip');
    const thread = await s.w.cara.get(`/threads/${s.thread.id}`);
    assert.deepEqual((thread.json.thread ?? thread.json).followUps.map((f: { id: number }) => f.id), [onThread.json.id]);
    const messages = await s.w.bob.get(`/conversations/${s.conversationId}/messages`);
    const m = (messages.json.messages ?? messages.json.data).find((x: { id: number }) => x.id === s.messageId);
    assert.deepEqual(m.followUps.map((f: { id: number }) => f.id), [onMessage.json.id]);

    assert.ok(s.events.recipients('follow_up.updated').includes(s.w.ids.cara), 'the thread audience hears about it');
    await settle();
    assert.ok(notices(s.events, s.w.ids.bob).includes('Follow-up from Ada Admin'), JSON.stringify(notices(s.events, s.w.ids.bob)));
  } finally {
    await settle();
    s.t.cleanup();
  }
});

test('the assignee must be a person who can see the post, once per post while open', async () => {
  const s = await setup();
  try {
    const secret = await newThread(s.w.admin, s.w.priv, { title: 'Hiring', content: 'x' });
    const cannot = await s.w.admin.post('/follow-ups', { targetType: 'thread', targetId: secret.id, assigneeId: s.w.ids.cara });
    assert.equal(cannot.status, 400);
    assert.equal(cannot.json.code, 'assignee_cannot_see');
    assert.match(cannot.json.detail ?? cannot.json.message, /can't see this thread/);
    assert.equal((await s.w.cara.post('/follow-ups', { targetType: 'thread', targetId: secret.id, assigneeId: s.w.ids.admin })).status, 404, "a post the caller can't see");
    assert.equal((await s.w.admin.post('/follow-ups', { targetType: 'message', targetId: s.messageId, assigneeId: s.w.ids.cara })).status, 400, 'not in the DM');
    const pastDay = await s.w.admin.post('/follow-ups', { targetType: 'thread', targetId: s.thread.id, assigneeId: s.w.ids.bob, dueOn: '2020-01-01' });
    assert.equal(pastDay.status, 422);
    const first = await s.w.admin.post('/follow-ups', { targetType: 'thread', targetId: s.thread.id, assigneeId: s.w.ids.bob });
    assert.equal(first.status, 201);
    const again = await s.w.cara.post('/follow-ups', { targetType: 'thread', targetId: s.thread.id, assigneeId: s.w.ids.bob });
    assert.equal(again.status, 409);
    assert.equal(again.json.code, 'follow_up_exists');
    assert.equal((await s.w.admin.post('/follow-ups', { targetType: 'thread', targetId: s.thread.id, assigneeId: s.w.ids.cara })).status, 201, 'one per person');
    // Done ones don't count.
    await s.w.bob.patch(`/follow-ups/${first.json.id}`, { state: 'done' });
    assert.equal((await s.w.cara.post('/follow-ups', { targetType: 'thread', targetId: s.thread.id, assigneeId: s.w.ids.bob })).status, 201);
  } finally {
    await settle();
    s.t.cleanup();
  }
});

test('who may complete, reopen, change and remove a follow-up', async () => {
  const s = await setup();
  try {
    const f = (await s.w.bob.post('/follow-ups', { targetType: 'comment', targetId: s.reply.id, assigneeId: s.w.ids.cara })).json;
    // cara is the assignee, bob the creator, admin an admin, dan someone else in the channel.
    await s.w.admin.post(`/channels/${s.w.pub}/members`, { userIds: [s.w.ids.dan] }).catch(() => {});
    run(s.t.db, 'INSERT OR IGNORE INTO channel_members (channel_id, user_id, joined_at) VALUES (?, ?, 0)', s.w.pub, s.w.ids.dan);
    assert.equal((await s.w.dan.patch(`/follow-ups/${f.id}`, { state: 'done' })).status, 403);
    assert.equal((await s.w.dan.del(`/follow-ups/${f.id}`)).status, 403);
    assert.equal((await s.w.cara.patch(`/follow-ups/${f.id}`, { dueOn: s.tomorrow })).status, 403, 'the assignee only completes or reopens');
    assert.equal((await s.w.cara.del(`/follow-ups/${f.id}`)).status, 403);

    s.events.clear();
    const done = await s.w.cara.patch(`/follow-ups/${f.id}`, { state: 'done' });
    assert.equal(done.status, 200, JSON.stringify(done.json));
    assert.equal(done.json.state, 'done');
    assert.equal(done.json.completedBy, s.w.ids.cara);
    await settle();
    assert.deepEqual(notices(s.events, s.w.ids.bob), ['cara completed your follow-up'], 'the person who asked is told');
    const reopened = await s.w.bob.patch(`/follow-ups/${f.id}`, { state: 'open' });
    assert.equal(reopened.json.completedAt, null);

    const moved = await s.w.bob.patch(`/follow-ups/${f.id}`, { dueOn: s.tomorrow, note: 'by Friday' });
    assert.equal(moved.status, 200);
    assert.equal(moved.json.note, 'by Friday');
    const reassigned = await s.w.admin.patch(`/follow-ups/${f.id}`, { assigneeId: s.w.ids.admin });
    assert.equal(reassigned.status, 200);
    assert.equal(reassigned.json.assigneeId, s.w.ids.admin);
    const audit = one<{ n: number }>(s.t.db, "SELECT count(*) AS n FROM audit_log WHERE operation_id = 'updateFollowUp' AND target_type = 'follow_up' AND target_id = ?", f.id);
    assert.ok(audit && audit.n >= 4, 'each change is audited');

    s.events.clear();
    assert.equal((await s.w.admin.del(`/follow-ups/${f.id}`)).status, 200);
    assert.deepEqual(s.events.recipients('follow_up.deleted').includes(s.w.ids.cara), true);
    assert.equal((await s.w.bob.get(`/follow-ups/${f.id}`)).status, 404);
  } finally {
    await settle();
    s.t.cleanup();
  }
});

test('guests create and get follow-ups within what they can see', async () => {
  const s = await setup();
  try {
    const room = await newThread(s.w.admin, s.w.guestRoom, { title: 'Kickoff', content: 'Welcome' });
    const mine = await s.w.guest.post('/follow-ups', { targetType: 'thread', targetId: room.id, assigneeId: s.w.ids.admin });
    assert.equal(mine.status, 201, JSON.stringify(mine.json));
    const theirs = await s.w.admin.post('/follow-ups', { targetType: 'thread', targetId: room.id, assigneeId: s.w.ids.guest });
    assert.equal(theirs.status, 201);
    assert.equal((await s.w.admin.post('/follow-ups', { targetType: 'thread', targetId: s.thread.id, assigneeId: s.w.ids.guest })).status, 400, 'not in that channel');
    const list = await s.w.guest.get(`/workspaces/${s.w.ws}/follow-ups`);
    assert.deepEqual(list.json.data.map((f: { id: number }) => f.id), [theirs.json.id]);
  } finally {
    await settle();
    s.t.cleanup();
  }
});

test('lists by role and state, overdue first, hiding posts the caller can no longer see', async () => {
  const s = await setup();
  try {
    const t2 = await newThread(s.w.admin, s.w.pub, { title: 'Later', content: 'x' });
    const t3 = await newThread(s.w.admin, s.w.pub, { title: 'Undated', content: 'y' });
    const t4 = await newThread(s.w.admin, s.w.priv, { title: 'Private', content: 'z' });
    const make = async (threadId: number, dueOn?: string) => (await s.w.admin.post('/follow-ups', { targetType: 'thread', targetId: threadId, assigneeId: s.w.ids.bob, ...(dueOn ? { dueOn } : {}) })).json;
    const later = await make(t2.id, s.tomorrow);
    const undated = await make(t3.id);
    const hidden = await make(t4.id);
    const overdue = await make(s.thread.id, s.tomorrow);
    run(s.t.db, "UPDATE follow_ups SET due_on = '2020-01-03' WHERE id = ?", overdue.id);

    const mine = await s.w.bob.get(`/workspaces/${s.w.ws}/follow-ups?role=assignee`);
    assert.equal(mine.status, 200, JSON.stringify(mine.json));
    assert.deepEqual(mine.json.data.map((f: { id: number }) => f.id), [overdue.id, later.id, hidden.id, undated.id], 'overdue, then by day, then undated newest first');
    assert.equal(mine.json.data[0].overdue, true);
    const paged = await s.w.bob.get(`/workspaces/${s.w.ws}/follow-ups?limit=1`);
    const rest = await s.w.bob.get(`/workspaces/${s.w.ws}/follow-ups?limit=10&cursor=${encodeURIComponent(paged.json.nextCursor)}`);
    assert.deepEqual([...paged.json.data, ...rest.json.data].map((f: { id: number }) => f.id), mine.json.data.map((f: { id: number }) => f.id));

    // Bob leaves the private channel: that one drops out of his list but stays in the asker's.
    run(s.t.db, 'DELETE FROM channel_members WHERE channel_id = ? AND user_id = ?', s.w.priv, s.w.ids.bob);
    const after = await s.w.bob.get(`/workspaces/${s.w.ws}/follow-ups`);
    assert.ok(!after.json.data.some((f: { id: number }) => f.id === hidden.id));
    const asked = await s.w.admin.get(`/workspaces/${s.w.ws}/follow-ups?role=creator`);
    const kept = asked.json.data.find((f: { id: number }) => f.id === hidden.id);
    assert.equal(kept.assigneeAccess, 'no_access');

    await s.w.bob.patch(`/follow-ups/${later.id}`, { state: 'done' });
    const done = await s.w.bob.get(`/workspaces/${s.w.ws}/follow-ups?state=done`);
    assert.deepEqual(done.json.data.map((f: { id: number }) => f.id), [later.id]);
    const inThread = await s.w.cara.get(`/workspaces/${s.w.ws}/follow-ups?role=all&threadId=${s.thread.id}`);
    assert.deepEqual(inThread.json.data.map((f: { id: number }) => f.id), [overdue.id], 'role=all lists a thread for anyone who sees it');
    assert.equal((await s.w.cara.get(`/workspaces/${s.w.ws}/follow-ups?role=all`)).status, 422);
  } finally {
    await settle();
    s.t.cleanup();
  }
});

test('deleting the post deletes its follow-ups', async () => {
  const s = await setup();
  try {
    const onComment = (await s.w.admin.post('/follow-ups', { targetType: 'comment', targetId: s.reply.id, assigneeId: s.w.ids.cara })).json;
    const onMessage = (await s.w.admin.post('/follow-ups', { targetType: 'message', targetId: s.messageId, assigneeId: s.w.ids.bob })).json;
    const t2 = await newThread(s.w.admin, s.w.pub, { title: 'Gone soon', content: 'x' });
    const c2 = await comment(s.w.cara, t2.id, { content: 'y' });
    await s.w.admin.post('/follow-ups', { targetType: 'comment', targetId: c2.id, assigneeId: s.w.ids.bob });
    await s.w.admin.post('/follow-ups', { targetType: 'thread', targetId: t2.id, assigneeId: s.w.ids.bob });
    s.events.clear();
    assert.equal((await s.w.bob.del(`/comments/${s.reply.id}`)).status, 200);
    assert.equal((await s.w.bob.del(`/messages/${s.messageId}`)).status, 200);
    assert.equal((await s.w.admin.del(`/threads/${t2.id}`)).status, 200);
    assert.deepEqual(all(s.t.db, 'SELECT id FROM follow_ups'), []);
    assert.ok(s.events.recipients('follow_up.deleted', (d) => d.id === onComment.id).includes(s.w.ids.cara));
    assert.ok(s.events.recipients('follow_up.deleted', (d) => d.id === onMessage.id).includes(s.w.ids.bob));
  } finally {
    await settle();
    s.t.cleanup();
  }
});

test('an agent creating a follow-up is held by an agent_post policy', async () => {
  const s = await setup();
  try {
    const { createAgentRecord } = await import('../services/agents.ts');
    const agentId = createAgentRecord(s.t.db, { workspaceId: s.w.ws, ownerId: s.w.ids.admin, name: 'Helper' });
    run(s.t.db, 'INSERT OR IGNORE INTO channel_members (channel_id, user_id, joined_at) VALUES (?, ?, 0)', s.w.pub, agentId);
    const policy = await s.w.admin.post(`/workspaces/${s.w.ws}/approval-policies`, { kind: 'agent_post', channelId: s.w.pub, approvers: { admins: true } });
    assert.ok(policy.status === 201 || policy.status === 200, JSON.stringify(policy.json));
    const token = s.t.mint(agentId, { kind: 'agk', scopes: ['threads:read', 'threads:write'], workspaceId: s.w.ws });
    const res = await s.t.app.request('/api/v1/follow-ups', {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ targetType: 'thread', targetId: s.thread.id, assigneeId: s.w.ids.bob }),
    });
    assert.equal(res.status, 202, await res.text());
    assert.deepEqual(all(s.t.db, 'SELECT id FROM follow_ups'), [], 'nothing is created until a person approves');
    assert.equal((await s.w.admin.post('/follow-ups', { targetType: 'thread', targetId: s.thread.id, assigneeId: agentId })).status, 422, 'agents are not assignees');
  } finally {
    await settle();
    s.t.cleanup();
  }
});

test('people who lost the private channel hear nothing more, and the person who asked can only remove it', async () => {
  const s = await setup();
  try {
    const { w } = s;
    const secret = await newThread(w.bob, w.priv, { title: 'Layoffs plan', content: 'Who leaves in March' });
    // Bob asked, then lost the channel; the assignee completes it.
    const asked = await w.bob.post('/follow-ups', { targetType: 'thread', targetId: secret.id, assigneeId: w.ids.admin, note: 'tell nobody' });
    // Bob is also asked, with a day to come.
    const owed = await w.admin.post('/follow-ups', { targetType: 'thread', targetId: secret.id, assigneeId: w.ids.bob, dueOn: s.tomorrow });
    assert.equal(asked.status, 201, JSON.stringify(asked.json));
    assert.equal(owed.status, 201, JSON.stringify(owed.json));
    assert.equal((await w.bob.get(`/follow-ups/${asked.json.id}`)).json.post.threadTitle, 'Layoffs plan', 'control: seen while in the channel');
    await settle();
    run(s.t.db, 'DELETE FROM channel_members WHERE channel_id = ? AND user_id = ?', w.priv, w.ids.bob);
    s.events.clear();

    const got = await w.bob.get(`/follow-ups/${asked.json.id}`);
    assert.equal(got.status, 200);
    assert.equal(got.json.post, null, 'nothing about the post');
    assert.ok(!JSON.stringify(got.json).includes('Layoffs'));
    for (const change of [{ state: 'done' }, { note: 'x' }, { dueOn: s.tomorrow }]) {
      const r = await w.bob.patch(`/follow-ups/${asked.json.id}`, change);
      assert.equal(r.status, 403, JSON.stringify([change, r.json]));
    }
    assert.equal((await w.admin.patch(`/follow-ups/${asked.json.id}`, { state: 'done' })).status, 200);
    surfaceDue(s.t.deps as any, getFollowUp(s.t.db, owed.json.id)!, 'UTC');
    await settle();
    assert.deepEqual(notices(s.events, w.ids.bob), []);
    assert.equal(all(s.t.db, 'SELECT 1 FROM notification_digest WHERE user_id = ? AND created_at >= ? AND title LIKE ?', w.ids.bob, 0, '%completed%').length, 0);
    assert.equal((await w.bob.del(`/follow-ups/${asked.json.id}`)).status, 200);
  } finally {
    await settle();
    s.t.cleanup();
  }
});
