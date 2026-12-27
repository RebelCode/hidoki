import assert from 'node:assert/strict';
import { test } from 'node:test';
import { all, now, one, run, tx } from '../../db/db.ts';
import { MISSING_THREAD } from './pull.ts';
import { suspendMap } from './store.ts';
import { syncPair } from './testkit.ts';

const MONTH = 30 * 86400;
const localOf = (p: any, kind: string, source: number) => one<any>(p.a.db, 'SELECT local_id FROM import_id_map WHERE kind = ? AND source_id = ?', kind, source)?.local_id;
const reactionsHere = (p: any, type: string, local: number) =>
  all<any>(p.a.db, 'SELECT emoji, user_id FROM reactions WHERE target_type = ? AND target_id = ? ORDER BY emoji', type, local).map((r) => r.emoji + '|' + r.user_id);
const paused = (p: any) => one<any>(p.a.db, "SELECT count(*) AS n FROM import_id_map WHERE kind = 'thread' AND suspended IS NOT NULL").n as number;

// Twist leaves a thread's last_updated_ts alone when a reply is edited or reacted to, so a thread
// last active a month ago never shows up in the cursor reads or the sweep window again.
function ageThread(p: any, twistThread: number) {
  run(p.b.db, 'UPDATE threads SET posted_at = posted_at - ?, last_updated_at = ? WHERE id = ?', MONTH, now() - MONTH, twistThread);
  run(p.b.db, 'UPDATE comments SET posted_at = posted_at - ? WHERE thread_id = ?', MONTH, twistThread);
  const local = localOf(p, 'thread', twistThread);
  run(p.a.db, 'UPDATE threads SET posted_at = posted_at - ?, last_updated_at = ? WHERE id = ?', MONTH, now() - MONTH, local);
  run(p.a.db, 'UPDATE comments SET posted_at = posted_at - ? WHERE thread_id = ?', MONTH, local);
}

function ageConversation(p: any, twistConv: number) {
  run(p.b.db, 'UPDATE conversation_messages SET posted_at = posted_at - ? WHERE conversation_id = ?', MONTH, twistConv);
  run(p.b.db, 'UPDATE conversations SET last_active_at = ? WHERE id = ?', now() - MONTH, twistConv);
  const local = localOf(p, 'conversation', twistConv);
  run(p.a.db, 'UPDATE conversation_messages SET posted_at = posted_at - ? WHERE conversation_id = ?', MONTH, local);
  run(p.a.db, "UPDATE import_id_map SET remote_updated_at = ? WHERE kind = 'conversation' AND source_id = ?", now() - MONTH, twistConv);
}

async function oldThread(p: any, title: string, replies: string[]) {
  const t = (await p.twist('threads/add', { channel_id: p.chB.id, title, content: title + ' body' })).json;
  const c: number[] = [];
  for (const content of replies) c.push((await p.twist('comments/add', { thread_id: t.id, content })).json.id);
  await p.cycle();
  assert.ok(localOf(p, 'thread', t.id), 'control: the thread synced');
  for (const id of c) assert.ok(localOf(p, 'comment', id), 'control: the reply synced');
  ageThread(p, t.id);
  return { tw: t.id as number, c };
}

const sweep = async (p: any) => {
  p.engine.options.sweepEvery = 1;
  const r = await p.cycle();
  p.engine.options.sweepEvery = 1000;
  return r;
};

test('late-1. reactions added and removed in Twist on an old reply and thread reach Hidoki on the rotating recheck', async () => {
  const p: any = await syncPair();
  const { tw, c } = await oldThread(p, 'Old', ['first', 'second']);
  await p.twist('reactions/add', { comment_id: c[0], reaction: '👍' });
  await p.twist('reactions/add', { thread_id: tw, reaction: '🔥' });
  ageThread(p, tw);
  const reply = localOf(p, 'comment', c[0]);
  const thread = localOf(p, 'thread', tw);
  await p.cycle();
  assert.deepEqual(reactionsHere(p, 'comment', reply), [], 'control: a normal cycle does not see a reaction on an old reply');
  const r = await sweep(p);
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(reactionsHere(p, 'comment', reply), ['👍|' + p.A.user.id]);
  assert.deepEqual(reactionsHere(p, 'thread', thread), ['🔥|' + p.A.user.id]);
  await p.twist('reactions/remove', { comment_id: c[0], reaction: '👍' });
  ageThread(p, tw);
  await sweep(p);
  assert.deepEqual(reactionsHere(p, 'comment', reply), [], 'a reaction removed in Twist is removed here');
  assert.deepEqual(reactionsHere(p, 'thread', thread), ['🔥|' + p.A.user.id], 'the other reaction stays');
  p.cleanup();
});

test('late-2. edits in Twist to an old reply and an old thread title and body reach Hidoki', async () => {
  const p: any = await syncPair();
  const { tw, c } = await oldThread(p, 'Before', ['reply before']);
  await p.twist('comments/update', { id: c[0], content: 'reply after' });
  await p.twist('threads/update', { id: tw, title: 'After', content: 'body after' });
  ageThread(p, tw);
  await p.cycle();
  assert.equal(one<any>(p.a.db, 'SELECT content FROM comments WHERE id = ?', localOf(p, 'comment', c[0])).content, 'reply before', 'control: a normal cycle misses it');
  await sweep(p);
  assert.equal(one<any>(p.a.db, 'SELECT content FROM comments WHERE id = ?', localOf(p, 'comment', c[0])).content, 'reply after');
  const t = one<any>(p.a.db, 'SELECT title, content FROM threads WHERE id = ?', localOf(p, 'thread', tw));
  assert.deepEqual([t.title, t.content], ['After', 'body after']);
  p.cleanup();
});

test('late-3. a reply deleted in Twist after it synced is deleted here', async () => {
  const p: any = await syncPair();
  const { c } = await oldThread(p, 'Replies', ['keep', 'drop']);
  await p.twist('comments/remove', { id: c[1] });
  await sweep(p);
  assert.equal(one<any>(p.a.db, 'SELECT deleted FROM comments WHERE id = ?', localOf(p, 'comment', c[1])).deleted, 1);
  assert.equal(one<any>(p.a.db, 'SELECT deleted FROM comments WHERE id = ?', localOf(p, 'comment', c[0])).deleted, 0, 'control: the other reply stays');
  p.cleanup();
});

test('late-4. old messages edited, reacted to and deleted in Twist reach Hidoki', async () => {
  const p: any = await syncPair();
  const conv = (await p.B.admin.post(`/workspaces/${p.B.workspace.id}/conversations`, { userIds: [p.benB.user.id] })).json.conversation;
  const m: number[] = [];
  for (const content of ['one', 'two', 'three']) m.push((await p.twist('conversation_messages/add', { conversation_id: conv.id, content })).json.id);
  await p.cycle();
  for (const id of m) assert.ok(localOf(p, 'message', id), 'control: the message synced');
  ageConversation(p, conv.id);
  await p.twist('conversation_messages/update', { id: m[0], content: 'one, edited' });
  await p.twist('reactions/add', { message_id: m[1], reaction: '👍' });
  await p.twist('conversation_messages/remove', { id: m[2] });
  ageConversation(p, conv.id);
  const row = (id: number) => one<any>(p.a.db, 'SELECT content, deleted FROM conversation_messages WHERE id = ?', localOf(p, 'message', id));
  await p.cycle();
  assert.equal(row(m[0]).content, 'one', 'control: a normal cycle misses the edit');
  const r = await sweep(p);
  assert.equal(r.ok, true, r.error);
  assert.equal(row(m[0]).content, 'one, edited');
  assert.deepEqual(reactionsHere(p, 'message', localOf(p, 'message', m[1])), ['👍|' + p.A.user.id]);
  assert.equal(row(m[2]).deleted, 1);
  assert.equal(row(m[1]).deleted, 0);
  p.cleanup();
});

test('late-5. a thread Twist reports deleted is deleted here; one this account cannot see is held, and a held one is removed once Twist reports it deleted', async () => {
  const p: any = await syncPair();
  const gone = await oldThread(p, 'Deleted in Twist', ['r']);
  const hidden = await oldThread(p, 'Moved out of sight', ['r']);
  const held = await oldThread(p, 'Held earlier', []);
  for (const t of [gone, hidden, held]) await p.twist('threads/remove', { id: t.tw });
  tx(p.a.db, () => suspendMap(p.a.db, p.ws, 'thread', held.tw, MISSING_THREAD));
  // What Twist answers for a thread's replies, read from the live API: a deleted thread is 404 with
  // error_code 108, a thread in a channel the account isn't in is 403 with 109.
  const answers = new Map<number, [number, object]>([
    [gone.tw, [404, { error_code: 108, error_extra: {}, error_string: 'Thread not found' }]],
    [hidden.tw, [403, { error_code: 109, error_extra: {}, error_string: 'You do not belong to this channel' }]],
    [held.tw, [404, { error_code: 108, error_extra: {}, error_string: 'Thread not found' }]],
  ]);
  const base = p.engine.options.fetch;
  p.engine.options.fetch = (url: any, init: any) => {
    const u = new URL(String(url));
    const answer = u.pathname.endsWith('/comments/get') ? answers.get(Number(u.searchParams.get('thread_id'))) : undefined;
    return answer ? Promise.resolve(Response.json(answer[1], { status: answer[0] })) : base(url, init);
  };
  const deleted = (t: { tw: number }) => one<any>(p.a.db, 'SELECT deleted FROM threads WHERE id = ?', localOf(p, 'thread', t.tw)).deleted;
  await sweep(p);
  assert.equal(deleted(gone), 1, 'deleted in Twist, deleted here');
  assert.equal(deleted(held), 1, 'the thread held earlier is removed once Twist says it was deleted');
  assert.equal(deleted(hidden), 0, 'a thread Twist only hides from this account stays');
  const status = (await p.A.admin.get(`/workspaces/${p.ws}/sync/twist`)).json.status.pausedMappings;
  assert.deepEqual(status.map((m: any) => [m.localId, m.missing]), [[localOf(p, 'thread', hidden.tw), true]], 'only the hidden one waits for an admin');
  assert.equal(paused(p), 1);
  assert.equal(one<any>(p.a.db, "SELECT count(*) AS n FROM twist_outbox WHERE kind = 'thread' AND op = 'delete'").n, 0, 'nothing is sent back to Twist');
  p.cleanup();
});

test('late-6. the recheck walks every synced thread over successive sweeps, a bounded batch at a time', async () => {
  const p: any = await syncPair();
  p.engine.options.recheckThreads = 2;
  p.engine.options.recheckMessagePages = 1;
  const threads: { tw: number; c: number[] }[] = [];
  for (let i = 0; i < 5; i++) threads.push(await oldThread(p, 'T' + i, ['r' + i]));
  for (const t of threads) await p.twist('reactions/add', { comment_id: t.c[0], reaction: '👀' });
  for (const t of threads) ageThread(p, t.tw);
  let gets = 0;
  const base = p.engine.options.fetch;
  p.engine.options.fetch = (url: any, init: any) => {
    if (String(url).includes('/threads/getone')) gets++;
    return base(url, init);
  };
  const seen = () => threads.filter((t) => reactionsHere(p, 'comment', localOf(p, 'comment', t.c[0])).length).length;
  const counts: number[] = [];
  for (let i = 0; i < 3; i++) {
    gets = 0;
    await sweep(p);
    counts.push(seen());
    assert.ok(gets <= 2 * 2 + 30, 'threads/getone calls stay within the batch plus the existing reconcile: ' + gets);
  }
  assert.ok(counts[0] < threads.length, 'control: one sweep does not cover everything: ' + counts);
  assert.equal(counts[2], threads.length, 'three sweeps of two cover all five, with the thread syncPair made: ' + counts);
  p.cleanup();
});

test('late-7. a conversation with more messages in one second than a page holds is still walked to the end', async () => {
  const p: any = await syncPair();
  const conv = (await p.B.admin.post(`/workspaces/${p.B.workspace.id}/conversations`, { userIds: [p.benB.user.id] })).json.conversation;
  const t0 = now() - MONTH;
  const ids: number[] = [];
  tx(p.b.db, () => {
    let id = one<any>(p.b.db, 'SELECT coalesce(max(id), 0) AS id FROM conversation_messages').id as number;
    for (let i = 0; i < 150; i++) {
      run(p.b.db, 'INSERT INTO conversation_messages (id, conversation_id, workspace_id, creator, content, posted_at, obj_index) VALUES (?, ?, ?, ?, ?, ?, ?)',
        ++id, conv.id, p.B.workspace.id, p.B.user.id, 'm' + i, t0, i);
      ids.push(id);
    }
    run(p.b.db, 'UPDATE conversations SET last_obj_index = ?, last_active_at = ? WHERE id = ?', 149, now() - 10, conv.id);
  });
  await p.cycle();
  assert.equal(ids.filter((id) => localOf(p, 'message', id)).length, 150, 'control: all 150 synced');
  ageConversation(p, conv.id);
  run(p.a.db, 'UPDATE conversation_messages SET posted_at = ? WHERE conversation_id = ?', t0, localOf(p, 'conversation', conv.id));
  await p.twist('conversation_messages/update', { id: ids[3], content: 'deep, edited' });
  ageConversation(p, conv.id);
  run(p.b.db, 'UPDATE conversation_messages SET posted_at = ? WHERE conversation_id = ?', t0, conv.id);
  run(p.a.db, 'UPDATE twist_sync SET conversations_cursor = ? WHERE workspace_id = ?', now(), p.ws);
  p.engine.options.recheckMessagePages = 3;
  const r = await sweep(p);
  assert.equal(r.ok, true, r.error);
  assert.equal(one<any>(p.a.db, 'SELECT content FROM conversation_messages WHERE id = ?', localOf(p, 'message', ids[3])).content, 'deep, edited');
  p.cleanup();
});
