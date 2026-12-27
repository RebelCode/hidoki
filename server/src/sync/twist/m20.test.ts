import assert from 'node:assert/strict';
import { test } from 'node:test';
import { now, one, run } from '../../db/db.ts';
import { userBaseline, WHOLE_THREAD_UNREAD } from './store.ts';
import { syncPair } from './testkit.ts';

const remoteOf = (p: any, kind: string, local: number) => one<any>(p.a.db, 'SELECT source_id FROM import_id_map WHERE kind = ? AND local_id = ?', kind, local)?.source_id;
const stateOf = (db: any, threadId: number, userId: number) =>
  one<any>(db, 'SELECT s.last_read_obj_index AS r, s.starred, s.muted_until AS m, t.last_obj_index AS last FROM threads t LEFT JOIN thread_user_state s ON s.thread_id = t.id AND s.user_id = ? WHERE t.id = ?', userId, threadId);
const upsertState = (db: any, threadId: number, userId: number, read: string, starred: number, muted: number | null, inbox: number) => run(db,
  `INSERT INTO thread_user_state (thread_id, user_id, last_read_obj_index, starred, muted_until, in_inbox, updated_at) VALUES (?, ?, ${read}, ?, ?, ?, ?)
   ON CONFLICT(thread_id, user_id) DO UPDATE SET last_read_obj_index = excluded.last_read_obj_index, starred = excluded.starred, muted_until = excluded.muted_until, in_inbox = excluded.in_inbox`,
  threadId, userId, starred, muted, inbox, now());

async function readSavedMutedHereOnly() {
  const p: any = await syncPair();
  const t = (await p.A.admin.post(`/channels/${p.chA.id}/threads`, { title: 'Imported', content: 'x' })).json.thread;
  await p.cycle();
  await p.A.admin.post(`/threads/${t.id}/comments`, { content: 'one' });
  await p.cycle();
  const rt = remoteOf(p, 'thread', t.id) as number;
  upsertState(p.a.db, t.id, p.benA.user.id, '(SELECT last_obj_index FROM threads WHERE id = ' + Number(t.id) + ')', 1, now() + 7200, 0);
  upsertState(p.b.db, rt, p.benB.user.id, '-1', 0, null, 1);
  run(p.b.db, 'UPDATE threads SET last_updated_at = ? WHERE id = ?', now(), rt);
  assert.deepEqual(userBaseline(p.a.db, p.ws, p.benA.user.id, 'thread', t.id), {}, 'control: no baseline yet');
  const before = stateOf(p.a.db, t.id, p.benA.user.id);
  assert.ok(before.r === before.last && before.starred === 1 && before.m !== null, 'control: read, saved and muted here');
  p.engine.options.sweepEvery = 1;
  return { p, t, rt };
}

test('m20-1. first sight with no baseline: an unread, unsave and unmute made in Twist before connecting come here and stay', async () => {
  const { p, t } = await readSavedMutedHereOnly();
  p.connect(p.benA.user.id, p.benB.user.id, p.benToken);
  await p.cycle();
  for (let i = 0; i < 3; i++) {
    const local = stateOf(p.a.db, t.id, p.benA.user.id);
    assert.equal(local.r, -1, 'unread here, cycle ' + i);
    assert.equal(local.starred, 0, 'unsaved here, cycle ' + i);
    assert.equal(local.m, null, 'unmuted here, cycle ' + i);
    await p.cycle();
  }
  const base = userBaseline(p.a.db, p.ws, p.benA.user.id, 'thread', t.id);
  assert.equal(base.read, WHOLE_THREAD_UNREAD);
  assert.equal(base.starred, false);
  assert.equal(base.muted, null);
  p.cleanup();
});

test('m20-2. first sight with no baseline: a local save still waiting to go out is not overwritten', async () => {
  const { p, t } = await readSavedMutedHereOnly();
  run(p.a.db, "INSERT INTO twist_outbox (workspace_id, kind, local_id, op, user_id, payload, status, attempts, next_at, created_at) VALUES (?, 'thread_state', ?, 'set', ?, ?, 'paused', 0, 0, ?)",
    p.ws, t.id, p.benA.user.id, JSON.stringify({ starred: true }), now());
  p.connect(p.benA.user.id, p.benB.user.id, p.benToken);
  await p.cycle();
  await p.cycle();
  const local = stateOf(p.a.db, t.id, p.benA.user.id);
  assert.equal(local.starred, 1, 'the queued save wins');
  assert.equal(local.m, null, 'the unmute still came');
  assert.equal(userBaseline(p.a.db, p.ws, p.benA.user.id, 'thread', t.id).starred, undefined, 'no baseline for a field not applied');
  p.cleanup();
});
