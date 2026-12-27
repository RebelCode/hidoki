import assert from 'node:assert/strict';
import { test } from 'node:test';
import { now, one, run } from '../../db/db.ts';
import { syncPair } from './testkit.ts';

const remoteOf = (p: any, local: number) => one<any>(p.a.db, "SELECT source_id FROM import_id_map WHERE kind = 'thread' AND local_id = ?", local)?.source_id as number;
const stateOf = (db: any, threadId: number, userId: number) =>
  one<any>(db, 'SELECT s.last_read_obj_index AS r, t.last_obj_index AS last FROM threads t LEFT JOIN thread_user_state s ON s.thread_id = t.id AND s.user_id = ? WHERE t.id = ?', userId, threadId);
const pinIndex = (p: any, threadId: number) =>
  one<any>(p.a.db, "SELECT obj_index FROM comments WHERE thread_id = ? AND json_extract(system_message, '$.type') = 'THREAD_PINNED'", threadId).obj_index as number;
const stateItem = (p: any, threadId: number) =>
  one<any>(p.a.db, "SELECT status, error FROM twist_outbox WHERE kind = 'thread_state' AND local_id = ? ORDER BY id DESC LIMIT 1", threadId);

async function setup() {
  const p: any = await syncPair();
  p.connect(p.benA.user.id, p.benB.user.id, p.benToken);
  p.engine.options.sweepEvery = 1;
  const t = (await p.A.admin.post(`/channels/${p.chA.id}/threads`, { title: 'Pinned', content: 'x' })).json.thread;
  await p.cycle();
  await p.A.admin.post(`/threads/${t.id}/comments`, { content: 'one' });
  await p.cycle();
  await p.cycle();
  return { p, t, rt: remoteOf(p, t.id) };
}

test('mark unread from a native row reaches Twist at the next real reply instead of waiting forever', async () => {
  const { p, t, rt } = await setup();
  await p.A.admin.post(`/threads/${t.id}/pin`);
  await p.A.admin.post(`/threads/${t.id}/comments`, { content: 'two' });
  await p.cycle();
  await p.cycle();
  await p.benA.client.post(`/threads/${t.id}/read`, {});
  await p.cycle();
  const remote = stateOf(p.b.db, rt, p.benB.user.id);
  assert.equal(remote.r, remote.last, 'control: read in Twist');

  assert.equal((await p.benA.client.post(`/threads/${t.id}/unread`, { objIndex: pinIndex(p, t.id) })).status, 200);
  await p.cycle();
  assert.equal(stateItem(p, t.id).status, 'done', stateItem(p, t.id).error ?? '');
  const after = stateOf(p.b.db, rt, p.benB.user.id);
  assert.ok(after.r < after.last, 'the reply after the pin is unread in Twist');
  p.cleanup();
});

test('a read in Twist also reads the Hidoki-only rows after it', async () => {
  const { p, t, rt } = await setup();
  await p.benA.client.post(`/threads/${t.id}/read`, {});
  await p.cycle();
  run(p.b.db, 'UPDATE thread_user_state SET last_read_obj_index = -1, in_inbox = 1 WHERE thread_id = ? AND user_id = ?', rt, p.benB.user.id);
  await p.cycle();
  assert.equal(stateOf(p.a.db, t.id, p.benA.user.id).r, -1, 'control: unread here first');

  await p.A.admin.post(`/threads/${t.id}/pin`);
  await p.A.admin.post(`/threads/${t.id}/close`);
  await p.cycle();
  assert.equal((await p.twist('threads/mark_read', { id: rt }, p.benToken)).status, 200);
  await p.cycle();
  await p.cycle();
  const local = stateOf(p.a.db, t.id, p.benA.user.id);
  assert.equal(local.r, local.last, 'the pin and close rows are read too');
  p.cleanup();
});

test('a change that keeps waiting gives up after three days', async () => {
  const { p, t } = await setup();
  const c = (await p.A.admin.post(`/threads/${t.id}/comments`, { content: 'held back' })).json.comment;
  run(p.a.db, "UPDATE twist_outbox SET status = 'paused' WHERE kind = 'comment' AND local_id = ?", c.id);
  await p.benA.client.post(`/threads/${t.id}/read`, {});
  await p.cycle();
  assert.equal(stateItem(p, t.id).status, 'pending', 'control: a fresh wait stays queued');
  run(p.a.db, "UPDATE twist_outbox SET created_at = ?, next_at = 0 WHERE kind = 'thread_state' AND local_id = ?", now() - 4 * 86400, t.id);
  await p.cycle();
  const item = stateItem(p, t.id);
  assert.equal(item.status, 'failed');
  assert.match(item.error, /Gave up waiting/);
  p.cleanup();
});
