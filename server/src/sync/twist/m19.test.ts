import assert from 'node:assert/strict';
import { test } from 'node:test';
import { now, one, run } from '../../db/db.ts';
import { syncPair } from './testkit.ts';

const remoteOf = (p: any, kind: string, local: number) => one<any>(p.a.db, 'SELECT source_id FROM import_id_map WHERE kind = ? AND local_id = ?', kind, local)?.source_id;
const stateOf = (db: any, threadId: number, userId: number) =>
  one<any>(db, 'SELECT s.last_read_obj_index AS r, s.starred, s.muted_until AS m, t.last_obj_index AS last FROM threads t LEFT JOIN thread_user_state s ON s.thread_id = t.id AND s.user_id = ? WHERE t.id = ?', userId, threadId);

async function setup() {
  const p: any = await syncPair();
  p.connect(p.benA.user.id, p.benB.user.id, p.benToken);
  const make = async (title: string) => {
    const t = (await p.A.admin.post(`/channels/${p.chA.id}/threads`, { title, content: 'x' })).json.thread;
    await p.cycle();
    await p.A.admin.post(`/threads/${t.id}/comments`, { content: 'one' });
    await p.cycle();
    return { t, rt: remoteOf(p, 'thread', t.id) as number };
  };
  return { p, make };
}

async function readBothSides(p: any, t: any, rt: number) {
  p.engine.options.sweepEvery = 1;
  await p.benA.client.post(`/threads/${t.id}/read`, {});
  await p.cycle();
  const remote = stateOf(p.b.db, rt, p.benB.user.id);
  assert.equal(remote.r, remote.last, 'control: the read reached Twist');
  run(p.b.db, 'UPDATE thread_user_state SET in_inbox = 1 WHERE thread_id = ? AND user_id = ?', rt, p.benB.user.id);
  await p.cycle();
  const local = stateOf(p.a.db, t.id, p.benA.user.id);
  assert.equal(local.r, local.last, 'control: still read here after a pull');
}

test('m19-1a. a thread marked unread in Twist becomes unread here and stays unread on later sweeps', async () => {
  const { p, make } = await setup();
  const { t, rt } = await make('Unread');
  await readBothSides(p, t, rt);
  assert.equal((await p.twist('threads/mark_unread', { id: rt }, p.benToken)).status, 200);
  await p.cycle();
  let local = stateOf(p.a.db, t.id, p.benA.user.id);
  assert.ok(local.r < local.last, 'Hidoki shows the thread unread');
  await p.cycle();
  await p.cycle();
  local = stateOf(p.a.db, t.id, p.benA.user.id);
  assert.ok(local.r < local.last, 'still unread after more sweeps');
  const remote = stateOf(p.b.db, rt, p.benB.user.id);
  assert.ok(remote.r < remote.last, 'and still unread in Twist');
  p.cleanup();
});

test('m19-1b. a whole-thread unread (-1) in Twist makes the whole thread unread here', async () => {
  const { p, make } = await setup();
  const { t, rt } = await make('Whole');
  await readBothSides(p, t, rt);
  run(p.b.db, 'UPDATE thread_user_state SET last_read_obj_index = -1 WHERE thread_id = ? AND user_id = ?', rt, p.benB.user.id);
  await p.cycle();
  assert.equal(stateOf(p.a.db, t.id, p.benA.user.id).r, -1);
  p.cleanup();
});

test('m19-1c. a read queued here is not undone by a Twist unread seen in the same cycle', async () => {
  const { p, make } = await setup();
  const { t, rt } = await make('Queued');
  await readBothSides(p, t, rt);
  await p.A.admin.post(`/threads/${t.id}/comments`, { content: 'two' });
  await p.cycle();
  assert.equal((await p.twist('threads/mark_unread', { id: rt }, p.benToken)).status, 200);
  await p.benA.client.post(`/threads/${t.id}/read`, {});
  await p.cycle();
  const local = stateOf(p.a.db, t.id, p.benA.user.id);
  assert.equal(local.r, local.last, 'our read wins');
  p.cleanup();
});

function hideFromInbox(p: any, rt: number) {
  run(p.b.db, 'UPDATE thread_user_state SET in_inbox = 0 WHERE thread_id = ? AND user_id = ?', rt, p.benB.user.id);
  run(p.b.db, 'UPDATE threads SET last_updated_at = ? WHERE id = ?', now() - 30 * 86400, rt);
}

test('m19-2a. a star and a mute set in Twist on a thread outside the inbox sweep come here', async () => {
  const { p, make } = await setup();
  const { t, rt } = await make('Old');
  await p.cycle();
  hideFromInbox(p, rt);
  p.engine.options.sweepEvery = 1;
  assert.equal((await p.twist('threads/star', { id: rt }, p.benToken)).status, 200);
  assert.equal((await p.twist('threads/mute', { id: rt, minutes: 120 }, p.benToken)).status, 200);
  hideFromInbox(p, rt);
  const inbox = await p.b.app.request(`/api/v3/inbox/get?workspace_id=${p.B.workspace.id}&archive_filter=all&newer_than_ts=${now() - 3 * 86400}`, { headers: { authorization: 'Bearer ' + p.benToken } });
  assert.ok(!(await inbox.json()).some((x: any) => x.id === rt), 'control: the thread is not in the inbox sweep');
  await p.cycle();
  const local = stateOf(p.a.db, t.id, p.benA.user.id);
  assert.equal(local.starred, 1);
  assert.ok(typeof local.m === 'number' && Math.abs(local.m - (now() + 7200)) <= 60);
  assert.equal((await p.twist('threads/unstar', { id: rt }, p.benToken)).status, 200);
  assert.equal((await p.twist('threads/unmute', { id: rt }, p.benToken)).status, 200);
  hideFromInbox(p, rt);
  await p.cycle();
  const after = stateOf(p.a.db, t.id, p.benA.user.id);
  assert.equal(after.starred, 0);
  assert.equal(after.m, null);
  p.cleanup();
});

test('m19-2b. the reconcile is bounded per cycle and rotates through every synced thread; a queued save here wins', async () => {
  const { p, make } = await setup();
  const one1 = await make('First');
  const two = await make('Second');
  p.engine.options.reconcileBatch = 1;
  for (const x of [one1, two]) {
    assert.equal((await p.twist('threads/star', { id: x.rt }, p.benToken)).status, 200);
    hideFromInbox(p, x.rt);
  }
  const starred = () => [one1, two].filter((x) => stateOf(p.a.db, x.t.id, p.benA.user.id).starred === 1).length;
  await p.cycle();
  assert.equal(starred(), 1, 'one thread per cycle');
  await p.cycle();
  assert.equal(starred(), 2, 'the next cycle reaches the other');
  await p.benA.client.post(`/threads/${one1.t.id}/unstar`, {});
  await p.cycle();
  await p.cycle();
  assert.equal(stateOf(p.a.db, one1.t.id, p.benA.user.id).starred, 0, 'our unsave is not overwritten');
  assert.equal(stateOf(p.b.db, one1.rt, p.benB.user.id).starred, 0, 'and reached Twist');
  p.cleanup();
});
