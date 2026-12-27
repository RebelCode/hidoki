import assert from 'node:assert/strict';
import { test } from 'node:test';
import { all, now, one, run } from '../../db/db.ts';
import { closeSendWindow, syncPair } from './testkit.ts';

const n = (db: any, sql: string, ...p: any[]) => (one<{ n: number }>(db, sql, ...p) as { n: number }).n;
const remoteOf = (p: any, kind: string, local: number) => one<any>(p.a.db, 'SELECT source_id FROM import_id_map WHERE kind = ? AND local_id = ?', kind, local)?.source_id;
const mapOf = (p: any, kind: string, local: number) => one<any>(p.a.db, 'SELECT * FROM import_id_map WHERE kind = ? AND local_id = ?', kind, local);

async function movedInTwist() {
  const p = await syncPair();
  const other = (await p.B.admin.post(`/workspaces/${p.B.workspace.id}/channels`, { name: 'elsewhere' })).json.channel;
  const t = (await p.A.admin.post(`/channels/${p.chA.id}/threads`, { title: 'Where am I', content: 'x' })).json.thread;
  const c = (await p.A.admin.post(`/threads/${t.id}/comments`, { content: 'first' })).json.comment;
  await p.cycle();
  const tw = remoteOf(p, 'thread', t.id);
  run(p.b.db, 'UPDATE threads SET channel_id = ?, last_updated_at = ? WHERE id = ?', other.id, now() - 100, tw);
  run(p.b.db, 'UPDATE comments SET channel_id = ? WHERE thread_id = ?', other.id, tw);
  return { p, t, c, tw, other };
}

test('L1. a comment is not sent to a Twist thread that now lives in another channel', async () => {
  const { p, t, tw } = await movedInTwist();
  await p.A.admin.post(`/threads/${t.id}/comments`, { content: 'should wait' });
  await p.cycle();
  assert.equal(n(p.b.db, "SELECT count(*) AS n FROM comments WHERE content = 'should wait'"), 0);
  assert.ok(mapOf(p, 'thread', t.id).suspended);
  assert.ok(tw);
  p.cleanup();
});

test('L2. thread edits and reactions check where the Twist thread lives too', async () => {
  const { p, t, c, tw } = await movedInTwist();
  await p.A.admin.patch(`/threads/${t.id}`, { title: 'Renamed' });
  await p.A.admin.post('/reactions', { targetType: 'comment', targetId: c.id, emoji: '👍' });
  await p.cycle();
  assert.equal(one<any>(p.b.db, 'SELECT title FROM threads WHERE id = ?', tw).title, 'Where am I');
  assert.equal(n(p.b.db, "SELECT count(*) AS n FROM reactions WHERE emoji = '👍'"), 0);
  p.cleanup();
});

test('L3. resume is refused while the Twist thread is elsewhere, and allowed once it is back', async () => {
  const { p, t, tw } = await movedInTwist();
  await p.A.admin.post(`/threads/${t.id}/comments`, { content: 'held' });
  await p.cycle();
  assert.equal((await p.A.admin.post(`/workspaces/${p.ws}/sync/twist/mappings/resume`, { kind: 'thread', localId: t.id })).status, 409);
  run(p.b.db, 'UPDATE threads SET channel_id = ? WHERE id = ?', p.chB.id, tw);
  assert.equal((await p.A.admin.post(`/workspaces/${p.ws}/sync/twist/mappings/resume`, { kind: 'thread', localId: t.id })).status, 200);
  await p.cycle();
  assert.equal(n(p.b.db, "SELECT count(*) AS n FROM comments WHERE content = 'held'"), 1);
  p.cleanup();
});

async function heldThread() {
  let drop = false;
  const p = await syncPair({
    hook: async (path, init, send) => {
      const res = await send();
      if (drop && path.endsWith('/threads/add')) {
        drop = false;
        throw new DOMException('timed out', 'TimeoutError');
      }
      return res;
    },
  });
  const dest = await p.pairChannels('dest', { public: true, userIds: [] }, { public: true, userIds: [] });
  drop = true;
  const t = (await p.A.admin.post(`/channels/${p.chA.id}/threads`, { title: 'Held thread', content: 'x' })).json.thread;
  await p.cycle();
  run(p.b.db, 'UPDATE threads SET last_updated_at = ? WHERE title = ?', now() + 5, 'Held thread');
  await p.cycle();
  closeSendWindow(p.a.db, p.b.db);
  const item = (await p.A.admin.get(`/workspaces/${p.ws}/sync/twist/quarantine`)).json.items[0];
  return { p, t, dest, item };
}

test('L4. moving a thread whose first send is held records the move; binding then relocates it in Twist before anything else goes', async () => {
  const { p, t, dest, item } = await heldThread();
  assert.equal(item.candidates.length, 1);
  assert.equal((await p.A.admin.post(`/threads/${t.id}/move`, { channelId: dest.la.id })).status, 200);
  assert.equal(n(p.a.db, "SELECT count(*) AS n FROM twist_outbox WHERE kind = 'thread' AND op = 'move' AND local_id = ?", t.id), 1);
  assert.equal((await p.A.admin.post(`/workspaces/${p.ws}/sync/twist/quarantine/${item.id}`, { action: 'bind', twistId: item.candidates[0].id })).status, 200);
  assert.ok(mapOf(p, 'thread', t.id).suspended);
  await p.cycle();
  assert.equal(one<any>(p.b.db, 'SELECT channel_id FROM threads WHERE id = ?', item.candidates[0].id).channel_id, dest.rb.id);
  assert.equal(mapOf(p, 'thread', t.id).suspended, null);
  p.cleanup();
});

test('L5. binding is refused when the candidate is not where the local thread is and no move is recorded', async () => {
  const { p, item } = await heldThread();
  const other = (await p.B.admin.post(`/workspaces/${p.B.workspace.id}/channels`, { name: 'astray' })).json.channel;
  run(p.b.db, 'UPDATE threads SET channel_id = ? WHERE id = ?', other.id, item.candidates[0].id);
  const res = await p.A.admin.post(`/workspaces/${p.ws}/sync/twist/quarantine/${item.id}`, { action: 'bind', twistId: item.candidates[0].id });
  assert.equal(res.status, 409);
  assert.equal(res.json.error.code, 'candidate_changed');
  p.cleanup();
});

test('L6. held sends show their text only to admins who can see the conversation or channel', async () => {
  let drop = 0;
  const p = await syncPair({
    hook: async (path, init, send) => {
      const res = await send();
      if (drop > 0 && (path.endsWith('/comments/add') || path.endsWith('/conversation_messages/add'))) {
        drop--;
        throw new DOMException('timed out', 'TimeoutError');
      }
      return res;
    },
  });
  const priv = await p.pairChannels('board', { public: false, userIds: [] }, { public: false, userIds: [] });
  const t = (await p.A.admin.post(`/channels/${priv.la.id}/threads`, { title: 'Board only', content: 'x' })).json.thread;
  const conv = (await p.A.admin.post(`/workspaces/${p.ws}/conversations`, { userIds: [p.benA.user.id] })).json.conversation;
  await p.A.admin.post(`/conversations/${conv.id}/messages`, { content: 'warm' });
  await p.cycle();
  drop = 2;
  await p.A.admin.post(`/threads/${t.id}/comments`, { content: 'board secret' });
  await p.A.admin.post(`/conversations/${conv.id}/messages`, { content: 'dm secret' });
  await p.cycle();
  const mine = (await p.A.admin.get(`/workspaces/${p.ws}/sync/twist/quarantine`)).json.items;
  assert.deepEqual(mine.map((i: any) => i.content).sort(), ['board secret', 'dm secret']);
  const theirs = (await p.catA.client.get(`/workspaces/${p.ws}/sync/twist/quarantine`)).json.items;
  assert.equal(theirs.length, 2);
  assert.ok(theirs.every((i: any) => i.content === null && i.title === null && i.hidden === true), JSON.stringify(theirs));
  assert.ok(!JSON.stringify(theirs).includes('secret'));
  p.cleanup();
});
