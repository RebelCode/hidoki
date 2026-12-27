import assert from 'node:assert/strict';
import { test } from 'node:test';
import { all, one } from '../db/db.ts';
import { makeTestApp } from '../testing.ts';
import { BULK_CHUNK } from '../services/bulk.ts';
import { loopLag, seedConversations, seedInbox } from './bulk.testkit.ts';
import { newThread, world } from './threads.testkit.ts';

const N = 5000;
// N fills whole chunks, so after the full ones a last read finds nothing and commits the finish
// (the unread count) on its own: one more transaction, and one more audit row.
const COMMITS = N / BULK_CHUNK + 1;
const eventsSince = (db: Parameters<typeof all>[0], seq: number) =>
  Object.fromEntries(all<{ type: string; n: number }>(db, 'SELECT type, count(*) AS n FROM events WHERE seq > ? GROUP BY type', seq).map((r) => [r.type, r.n]));
const head = (db: Parameters<typeof one>[0]) => one<{ s: number }>(db, 'SELECT coalesce(max(seq), 0) AS s FROM events')!.s;

test('mark all read on a 5,000-thread inbox works in chunks and keeps the event loop responsive', async (tc) => {
  const t = makeTestApp();
  try {
    const w = await world(t);
    const template = await newThread(w.admin, w.pub);
    seedInbox(t.db, template.id, w.pub, w.ids.bob, N);
    const before = head(t.db);
    const run = await loopLag(() => w.bob.post(`/workspaces/${w.ws}/inbox/mark-all-read`));
    tc.diagnostic(`inbox: ${N} threads in ${run.totalMs.toFixed(0)} ms, longest block ${run.maxBlockMs.toFixed(0)} ms, ${run.ticks} loop turns`);
    assert.equal(run.result.status, 200);
    assert.equal(run.result.json.count, N);
    const left = one<{ n: number }>(t.db, 'SELECT count(*) AS n FROM thread_user_state s JOIN threads t ON t.id = s.thread_id WHERE s.user_id = ? AND s.last_read_obj_index < t.last_obj_index', w.ids.bob)!.n;
    assert.equal(left, 0);
    assert.ok(run.ticks >= Math.ceil((N + 1) / 500), `the loop turned ${run.ticks} times, once per chunk at least`);
    const events = eventsSince(t.db, before);
    assert.equal(events['inbox.updated'], N, 'each thread still gets its state event');
    assert.equal(events['unread.updated'], 1, 'one unread count for the whole run');
    const audit = one<{ n: number }>(t.db, "SELECT count(*) AS n FROM audit_log WHERE operation_id = 'markAllInboxRead'")!.n;
    assert.equal(audit, Math.ceil((N + 1) / 500), 'one audit row per committed chunk');
    assert.ok(Number.isInteger(N / BULK_CHUNK) && audit === COMMITS, `${N / BULK_CHUNK} full chunks and the closing one, ${audit} rows`);
    const unstamped = one<{ n: number }>(t.db, 'SELECT count(*) AS n FROM events WHERE seq > ? AND actor_user_id IS NULL', before)!.n;
    assert.equal(unstamped, 0, 'every chunk\'s events carry the actor');
  } finally {
    t.cleanup();
  }
});

test('mark all conversations read on 5,000 conversations works in chunks and keeps the event loop responsive', async (tc) => {
  const t = makeTestApp();
  try {
    const w = await world(t);
    const conv = (await w.bob.post(`/workspaces/${w.ws}/conversations`, { userIds: [w.ids.admin] })).json.conversation.id as number;
    seedConversations(t.db, conv, w.ids.bob, N);
    const before = head(t.db);
    const run = await loopLag(() => w.bob.post(`/workspaces/${w.ws}/conversations/mark-all-read`));
    tc.diagnostic(`conversations: ${N} in ${run.totalMs.toFixed(0)} ms, longest block ${run.maxBlockMs.toFixed(0)} ms, ${run.ticks} loop turns`);
    assert.equal(run.result.status, 200);
    assert.equal(run.result.json.count, N);
    const left = one<{ n: number }>(t.db, 'SELECT count(*) AS n FROM conversation_users cu JOIN conversations c ON c.id = cu.conversation_id WHERE cu.user_id = ? AND cu.last_read_obj_index < c.last_obj_index', w.ids.bob)!.n;
    assert.equal(left, 0);
    const chunks = Math.ceil((N + 1) / 500);
    assert.ok(run.ticks >= chunks, `the loop turned ${run.ticks} times for ${chunks} chunks`);
    const audit = one<{ n: number }>(t.db, "SELECT count(*) AS n FROM audit_log WHERE operation_id = 'markAllConversationsRead'")!.n;
    assert.equal(audit, chunks, 'one committed chunk per audit row, none larger than the chunk size');
    assert.ok(Number.isInteger(N / BULK_CHUNK) && audit === COMMITS, `${N / BULK_CHUNK} full chunks of at most ${BULK_CHUNK} and the closing one, ${audit} rows`);
    assert.equal(eventsSince(t.db, before)['unread.updated'], 1, 'one unread count for the whole run');
  } finally {
    t.cleanup();
  }
});

test('bulk done clears a fired reminder, so the thread no longer says Reminder', async () => {
  const t = makeTestApp();
  try {
    const w = await world(t);
    const a = await newThread(w.admin, w.pub, { title: 'One', content: 'x' });
    const b = await newThread(w.admin, w.pub, { title: 'Two', content: 'y' });
    for (const id of [a.id, b.id]) {
      t.db.prepare('INSERT INTO thread_user_state (thread_id, user_id, in_inbox, reminder_at, updated_at) VALUES (?, ?, 1, 5, 0) ON CONFLICT(thread_id, user_id) DO UPDATE SET in_inbox = 1, reminder_at = 5')
        .run(id, w.ids.bob);
    }
    const res = await w.bob.post(`/workspaces/${w.ws}/inbox/bulk`, { threadIds: [a.id, b.id], action: 'done' });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.deepEqual(all<{ reminder_at: number | null; done: number }>(t.db, 'SELECT reminder_at, done FROM thread_user_state WHERE user_id = ? ORDER BY thread_id', w.ids.bob)
      .map((r) => [r.reminder_at, r.done]), [[null, 1], [null, 1]]);
  } finally {
    t.cleanup();
  }
});
