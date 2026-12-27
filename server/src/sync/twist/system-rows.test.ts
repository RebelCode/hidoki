import assert from 'node:assert/strict';
import { test } from 'node:test';
import { all, one } from '../../db/db.ts';
import { enqueueTwist } from './outbox.ts';
import { syncPair } from './testkit.ts';

const count = (db: any, sql: string, ...p: any[]) => (one<{ n: number }>(db, sql, ...p) as { n: number }).n;

test('native system rows are never queued or pushed to Twist, ordinary posts still are', async () => {
  const p: any = await syncPair();
  const thread = (await p.A.admin.post(`/channels/${p.chA.id}/threads`, { title: 'Synced', content: 'body' })).json.thread;
  await p.cycle();
  const remoteThread = one<any>(p.a.db, "SELECT source_id FROM import_id_map WHERE kind = 'thread' AND local_id = ?", thread.id).source_id;

  await p.A.admin.post(`/threads/${thread.id}/pin`);
  await p.A.admin.post(`/threads/${thread.id}/close`);
  await p.A.admin.post(`/threads/${thread.id}/reopen`);
  await p.A.admin.patch(`/threads/${thread.id}`, { title: 'Synced and renamed' });
  const real = (await p.A.admin.post(`/threads/${thread.id}/comments`, { content: 'a real reply' })).json.comment;
  const system = all<{ id: number }>(p.a.db, 'SELECT id FROM comments WHERE thread_id = ? AND system_message IS NOT NULL', thread.id).map((r) => r.id);
  assert.equal(system.length, 4, 'pin, close, reopen and rename each wrote one');

  const queued = (id: number) => count(p.a.db, "SELECT count(*) AS n FROM twist_outbox WHERE kind = 'comment' AND local_id = ?", id);
  assert.deepEqual(system.map(queued), [0, 0, 0, 0]);
  assert.equal(queued(real.id), 1, 'control: the real reply is queued');

  for (let i = 0; i < 3; i++) await p.cycle();
  // Twist's own rename row may bind back to the local rename row when a pull sees it in time; that is origin 'twist'. A push would map with a local origin.
  assert.equal(count(p.a.db, "SELECT count(*) AS n FROM import_id_map WHERE kind = 'comment' AND origin != 'twist' AND local_id IN (SELECT value FROM json_each(?))", JSON.stringify(system)), 0);
  const remote = all<{ content: string; system_message: string | null }>(p.b.db, 'SELECT content, system_message FROM comments WHERE thread_id = ?', remoteThread);
  assert.equal(remote.filter((r) => !r.system_message).map((r) => r.content).join(), 'a real reply', 'only the real reply reached Twist as a post');
  const remoteTypes = remote.flatMap((r) => (r.system_message ? [JSON.parse(r.system_message).type] : []));
  assert.deepEqual(remoteTypes.filter((type) => type !== 'THREAD_TITLE_UPDATED'), [], 'no pin, close or reopen row was sent; Twist writes its own rename row');

  for (const id of system) enqueueTwist(p.a.db, p.ws, { kind: 'comment', localId: id, op: 'create', userId: p.A.user.id });
  enqueueTwist(p.a.db, p.ws, { kind: 'comment', localId: system[0]!, op: 'delete', userId: p.A.user.id });
  enqueueTwist(p.a.db, p.ws, { kind: 'reaction', localId: system[0]!, op: 'add', userId: p.A.user.id, payload: { targetType: 'comment', emoji: 'x' } });
  assert.deepEqual(system.map(queued), [0, 0, 0, 0], 'even a direct enqueue is refused');
  p.cleanup();
});

test('native conversation system rows are never queued for Twist, ordinary messages are', async () => {
  const p: any = await syncPair();
  const conv = (await p.A.admin.post(`/workspaces/${p.ws}/conversations`, { userIds: [p.benA.user.id] })).json.conversation;
  const msg = (await p.A.admin.post(`/conversations/${conv.id}/messages`, { content: 'hello' })).json.message;
  await p.A.admin.patch(`/conversations/${conv.id}`, { title: 'Named' });
  await p.A.admin.post(`/conversations/${conv.id}/users`, { userIds: [p.catA.user.id] });
  const system = all<{ id: number }>(p.a.db, 'SELECT id FROM conversation_messages WHERE conversation_id = ? AND system_message IS NOT NULL', conv.id).map((r) => r.id);
  assert.equal(system.length, 2);
  const queued = (id: number) => count(p.a.db, "SELECT count(*) AS n FROM twist_outbox WHERE kind = 'message' AND local_id = ?", id);
  assert.equal(queued(msg.id), 1, 'control: the real message is queued');
  assert.deepEqual(system.map(queued), [0, 0]);
  for (const id of system) enqueueTwist(p.a.db, p.ws, { kind: 'message', localId: id, op: 'create', userId: p.A.user.id });
  assert.deepEqual(system.map(queued), [0, 0]);
  p.cleanup();
});
