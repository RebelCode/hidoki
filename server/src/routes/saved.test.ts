import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeApiApp } from '../api/testkit.ts';
import { now, one } from '../db/db.ts';
import { Client } from '../testing.ts';
import { capture, world } from './threads.testkit.ts';

// Saved as a Later list: threads, comments and messages, their state, due date and reminder, and how
// saving a thread and starring it agree.

async function setup() {
  const t = makeApiApp();
  const w = await world(t as any);
  const events = capture(t as any);
  const thread = await w.admin.post(`/channels/${w.pub}/threads`, { title: 'Launch plan', content: 'Shipping Friday' });
  const threadId = thread.json.thread.id as number;
  const c = await w.bob.post(`/threads/${threadId}/comments`, { content: 'Copy is ready for review' });
  const commentId = c.json.comment.id as number;
  const dm = await w.admin.post(`/workspaces/${w.ws}/conversations`, { userIds: [w.ids.bob] });
  const conversationId = dm.json.conversation.id as number;
  const m = await w.bob.post(`/conversations/${conversationId}/messages`, { content: 'Can you call me tomorrow?' });
  const messageId = m.json.message.id as number;
  const list = async (state = 'open', who = w.admin, query = '') => {
    const res = await who.get(`/workspaces/${w.ws}/saved?state=${state}${query}`);
    assert.equal(res.status, 200, JSON.stringify(res.json));
    return res.json as { data: any[]; nextCursor: string | null };
  };
  const keys = (items: any[]) => items.map((i) => `${i.targetType}:${i.targetId}`);
  return { t, w, events, threadId, commentId, conversationId, messageId, list, keys };
}

test('a comment and a message are saved, read back with their post, and removed', async () => {
  const s = await setup();
  try {
    const saved = await s.w.admin.put(`/saved-items/comment/${s.commentId}`, {});
    assert.equal(saved.status, 200, JSON.stringify(saved.json));
    assert.equal(saved.json.object, 'saved_item');
    assert.equal(saved.json.state, 'open');
    assert.equal(saved.json.threadId, s.threadId);
    assert.equal(saved.json.comment.content, 'Copy is ready for review');
    assert.equal(saved.json.thread.title, 'Launch plan');
    const msg = await s.w.admin.put(`/saved-items/message/${s.messageId}`, {});
    assert.equal(msg.status, 200, JSON.stringify(msg.json));
    assert.equal(msg.json.conversationId, s.conversationId);
    assert.equal(msg.json.message.content, 'Can you call me tomorrow?');
    assert.equal(msg.json.conversation.id, s.conversationId);
    assert.deepEqual(s.events.recipients('saved_item.updated'), [s.w.ids.admin], 'only the person who saved it hears about it');

    assert.deepEqual(s.keys((await s.list()).data).sort(), [`comment:${s.commentId}`, `message:${s.messageId}`]);
    assert.deepEqual((await s.list('open', s.w.bob)).data, [], "someone else's Saved is their own");

    const gone = await s.w.admin.del(`/saved-items/comment/${s.commentId}`);
    assert.equal(gone.status, 200);
    assert.ok(s.events.sent.some((e) => e.event.type === 'saved_item.deleted' && (e.event.data as any).targetId === s.commentId));
    assert.deepEqual(s.keys((await s.list()).data), [`message:${s.messageId}`]);
  } finally {
    s.t.cleanup();
  }
});

test('state, due date and reminder are set, changed and cleared', async () => {
  const s = await setup();
  try {
    const due = now() + 2 * 86400;
    const remind = now() + 3600;
    const a = await s.w.admin.put(`/saved-items/comment/${s.commentId}`, { dueAt: due, remindAt: remind });
    assert.equal(a.status, 200, JSON.stringify(a.json));
    assert.equal(a.json.dueAt, due);
    assert.equal(a.json.remindAt, remind);
    const b = await s.w.admin.put(`/saved-items/comment/${s.commentId}`, { dueAt: null });
    assert.equal(b.json.dueAt, null);
    assert.equal(b.json.remindAt, remind, 'fields not sent are kept');
    const done = await s.w.admin.put(`/saved-items/comment/${s.commentId}`, { state: 'completed' });
    assert.equal(done.json.state, 'completed');
    assert.ok(done.json.completedAt >= now() - 5);
    assert.equal(done.json.remindAt, null, 'completing clears the reminder');
    assert.deepEqual((await s.list('open')).data, []);
    assert.deepEqual(s.keys((await s.list('completed')).data), [`comment:${s.commentId}`]);
    const back = await s.w.admin.put(`/saved-items/comment/${s.commentId}`, { state: 'open' });
    assert.equal(back.json.completedAt, null);

    const past = await s.w.admin.put(`/saved-items/comment/${s.commentId}`, { remindAt: now() + 10 });
    assert.equal(past.status, 422);
    assert.equal(past.json.errors[0].detail, 'Pick a time in the future.');
    const far = await s.w.admin.put(`/saved-items/comment/${s.commentId}`, { remindAt: now() + 367 * 86400 });
    assert.equal(far.status, 422);
    assert.equal(far.json.errors[0].detail, 'Pick a time within a year.');
    assert.equal((await s.w.admin.put(`/saved-items/comment/${s.commentId}`, { state: 'later' })).status, 422);
  } finally {
    s.t.cleanup();
  }
});

test('saving a thread stars it, and starring and unstarring save and remove it', async () => {
  const s = await setup();
  try {
    const saved = await s.w.admin.put(`/saved-items/thread/${s.threadId}`, { dueAt: now() + 86400 });
    assert.equal(saved.status, 200, JSON.stringify(saved.json));
    assert.equal(saved.json.thread.starred, true);
    const starred = await s.w.admin.get(`/workspaces/${s.w.ws}/starred`);
    assert.deepEqual((starred.json.data ?? starred.json.threads).map((t: any) => t.id), [s.threadId], 'the old list still shows it');

    await s.w.admin.post(`/threads/${s.threadId}/unstar`, {});
    assert.deepEqual((await s.list()).data, [], 'unstarring removes it from Saved');
    assert.equal(one(s.t.db, "SELECT 1 FROM saved_items WHERE target_type = 'thread'"), undefined, 'and its details');

    await s.w.admin.post(`/threads/${s.threadId}/star`, {});
    const fresh = (await s.list()).data;
    assert.deepEqual(s.keys(fresh), [`thread:${s.threadId}`]);
    assert.equal(fresh[0].dueAt, null, 're-saving starts fresh');
    assert.ok(s.events.sent.some((e) => e.event.type === 'saved_item.updated' && (e.event.data as any).targetId === s.threadId));

    const removed = await s.w.admin.del(`/saved-items/thread/${s.threadId}`);
    assert.equal(removed.status, 200);
    const t = await s.w.admin.get(`/threads/${s.threadId}`);
    assert.equal((t.json.thread ?? t.json).starred, false, "removing a thread from Saved unstars it");
  } finally {
    s.t.cleanup();
  }
});

test("posts you can't see can't be saved, and leave the list when they go out of sight", async () => {
  const s = await setup();
  try {
    const secret = await s.w.admin.post(`/channels/${s.w.priv}/threads`, { title: 'Secret', content: 'Hush' });
    const secretId = secret.json.thread.id as number;
    assert.equal((await s.w.cara.put(`/saved-items/thread/${secretId}`, {})).status, 404);
    assert.equal((await s.w.cara.put(`/saved-items/message/${s.messageId}`, {})).status, 404);
    assert.equal((await s.w.cara.put(`/saved-items/comment/999999`, {})).status, 404);

    assert.equal((await s.w.bob.put(`/saved-items/thread/${secretId}`, {})).status, 200);
    const c = await s.w.admin.post(`/threads/${secretId}/comments`, { content: 'Only us' });
    assert.equal((await s.w.bob.put(`/saved-items/comment/${c.json.comment.id}`, {})).status, 200);
    assert.equal((await s.list('open', s.w.bob)).data.length, 2);
    assert.equal((await s.w.admin.put(`/channels/${s.w.priv}/members`, { userIds: [s.w.ids.admin] })).status, 200);
    assert.deepEqual((await s.list('open', s.w.bob)).data, [], 'out of sight, out of the list');

    const mine = await s.w.admin.post(`/threads/${s.threadId}/comments`, { content: 'Short lived' });
    await s.w.bob.put(`/saved-items/comment/${mine.json.comment.id}`, {});
    await s.w.admin.del(`/comments/${mine.json.comment.id}`);
    assert.deepEqual((await s.list('open', s.w.bob)).data, [], 'a deleted post leaves the list');
  } finally {
    s.t.cleanup();
  }
});

test('in progress lists the soonest due first, then the most recently saved, and pages', async () => {
  const s = await setup();
  try {
    const t = now();
    const later = await s.w.admin.post(`/threads/${s.threadId}/comments`, { content: 'Later one' });
    await s.w.admin.put(`/saved-items/comment/${later.json.comment.id}`, {});
    s.t.db.prepare("UPDATE saved_items SET created_at = ? WHERE target_id = ? AND target_type = 'comment'").run(t - 100, later.json.comment.id);
    await s.w.admin.put(`/saved-items/message/${s.messageId}`, {});
    await s.w.admin.put(`/saved-items/comment/${s.commentId}`, { dueAt: t + 3 * 86400 });
    await s.w.admin.put(`/saved-items/thread/${s.threadId}`, { dueAt: t + 86400 });
    const all = (await s.list()).data;
    assert.deepEqual(s.keys(all), [`thread:${s.threadId}`, `comment:${s.commentId}`, `message:${s.messageId}`, `comment:${later.json.comment.id}`]);

    const first = await s.list('open', s.w.admin, '&limit=2');
    assert.equal(first.data.length, 2);
    assert.ok(first.nextCursor);
    const rest = await s.list('open', s.w.admin, `&limit=2&cursor=${encodeURIComponent(first.nextCursor!)}`);
    assert.deepEqual(s.keys([...first.data, ...rest.data]), s.keys(all));
    assert.equal(rest.nextCursor, null);

    await s.w.admin.put(`/saved-items/message/${s.messageId}`, { state: 'completed' });
    s.t.db.prepare("UPDATE saved_items SET completed_at = completed_at - 50 WHERE target_type = 'message'").run();
    await s.w.admin.put(`/saved-items/comment/${s.commentId}`, { state: 'completed' });
    assert.deepEqual(s.keys((await s.list('completed')).data), [`comment:${s.commentId}`, `message:${s.messageId}`], 'newest completed first');
  } finally {
    s.t.cleanup();
  }
});

test('a token reads and writes Saved with inbox scopes, and only the kinds its read scopes cover', async () => {
  const s = await setup();
  try {
    await s.w.admin.put(`/saved-items/comment/${s.commentId}`, {});
    await s.w.admin.put(`/saved-items/message/${s.messageId}`, {});
    const bot = new Client(s.t.app);
    bot.bearer = s.t.mint(s.w.ids.admin, { kind: 'pat', workspaceId: s.w.ws, scopes: ['inbox:read', 'inbox:write', 'threads:read'], resources: ['api'] });
    const listed = await bot.get(`/workspaces/${s.w.ws}/saved`);
    assert.equal(listed.status, 200, JSON.stringify(listed.json));
    assert.deepEqual(s.keys(listed.json.data), [`comment:${s.commentId}`], 'no messages without messages:read');
    assert.equal((await bot.put(`/saved-items/message/${s.messageId}`, {})).status, 403);
    assert.equal((await bot.put(`/saved-items/comment/${s.commentId}`, { dueAt: now() + 86400 })).status, 200);
    const reader = new Client(s.t.app);
    reader.bearer = s.t.mint(s.w.ids.admin, { kind: 'pat', workspaceId: s.w.ws, scopes: ['inbox:read', 'threads:read'], resources: ['api'] });
    assert.equal((await reader.put(`/saved-items/comment/${s.commentId}`, {})).status, 403, 'writing needs inbox:write');
  } finally {
    s.t.cleanup();
  }
});
