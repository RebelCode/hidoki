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
  const t = (await p.A.admin.post(`/channels/${p.chA.id}/threads`, { title: 'State', content: 'x' })).json.thread;
  await p.cycle();
  await p.A.admin.post(`/threads/${t.id}/comments`, { content: 'one' });
  await p.cycle();
  return { p, t, rt: remoteOf(p, 'thread', t.id) as number };
}

test('m18-1a. mark unread before the next sync replaces the queued read; Twist gets unread and the next pull keeps it', async () => {
  const { p, t, rt } = await setup();
  await p.benA.client.post(`/threads/${t.id}/read`, {});
  assert.equal((await p.benA.client.post(`/threads/${t.id}/unread`, {})).status, 200);
  await p.cycle();
  const remote = stateOf(p.b.db, rt, p.benB.user.id);
  assert.ok((remote.r ?? -1) < remote.last, 'Twist shows the thread unread');
  await p.cycle();
  const local = stateOf(p.a.db, t.id, p.benA.user.id);
  assert.ok(local.r < local.last, 'Hidoki still shows it unread after the pull');
  p.cleanup();
});

test('m18-1b. mark unread on a thread already read on both sides reaches Twist and survives the pull', async () => {
  const { p, t, rt } = await setup();
  await p.benA.client.post(`/threads/${t.id}/read`, {});
  await p.cycle();
  const read = stateOf(p.b.db, rt, p.benB.user.id);
  assert.equal(read.r, read.last, 'control: the read reached Twist');
  await p.benA.client.post(`/threads/${t.id}/unread`, {});
  await p.cycle();
  await p.cycle();
  const remote = stateOf(p.b.db, rt, p.benB.user.id);
  assert.ok(remote.r < remote.last, 'Twist shows the thread unread');
  const local = stateOf(p.a.db, t.id, p.benA.user.id);
  assert.ok(local.r < local.last, 'Hidoki still shows it unread');
  p.cleanup();
});

test('m18-2a. saving and unsaving a thread here stars and unstars it in Twist', async () => {
  const { p, t, rt } = await setup();
  await p.benA.client.post(`/threads/${t.id}/star`, {});
  await p.cycle();
  assert.equal(stateOf(p.b.db, rt, p.benB.user.id).starred, 1);
  await p.benA.client.post(`/threads/${t.id}/unstar`, {});
  await p.cycle();
  assert.equal(stateOf(p.b.db, rt, p.benB.user.id).starred, 0);
  assert.equal(stateOf(p.a.db, t.id, p.benA.user.id).starred, 0);
  p.cleanup();
});

test('m18-2b. muting and unmuting a thread here mutes and unmutes it in Twist', async () => {
  const { p, t, rt } = await setup();
  const until = now() + 3600;
  await p.benA.client.post(`/threads/${t.id}/mute`, { until });
  await p.cycle();
  const m = stateOf(p.b.db, rt, p.benB.user.id).m;
  assert.ok(typeof m === 'number' && Math.abs(m - until) <= 60, 'Twist mute ends within a minute of ours');
  await p.cycle();
  assert.equal(stateOf(p.a.db, t.id, p.benA.user.id).m, until, 'the pull keeps our exact mute');
  await p.benA.client.post(`/threads/${t.id}/mute`, { until: null });
  await p.cycle();
  assert.equal(stateOf(p.b.db, rt, p.benB.user.id).m, null);
  p.cleanup();
});

test('m18-2c. a star and a mute set in Twist come here; a queued save here is not overwritten by Twist', async () => {
  const { p, t, rt } = await setup();
  p.engine.options.sweepEvery = 1;
  const until = now() + 7200;
  assert.equal((await p.twist('threads/star', { id: rt }, p.benToken)).status, 200);
  assert.equal((await p.twist('threads/mute', { id: rt, minutes: 120 }, p.benToken)).status, 200);
  run(p.b.db, 'UPDATE thread_user_state SET in_inbox = 1 WHERE thread_id = ? AND user_id = ?', rt, p.benB.user.id);
  await p.cycle();
  const local = stateOf(p.a.db, t.id, p.benA.user.id);
  assert.equal(local.starred, 1);
  assert.ok(Math.abs(local.m - until) <= 60);
  await p.benA.client.post(`/threads/${t.id}/unstar`, {});
  await p.cycle();
  assert.equal(stateOf(p.a.db, t.id, p.benA.user.id).starred, 0, 'our unsave wins over the older Twist star');
  assert.equal(stateOf(p.b.db, rt, p.benB.user.id).starred, 0);
  assert.equal((await p.twist('threads/unmute', { id: rt }, p.benToken)).status, 200);
  await p.cycle();
  assert.equal(stateOf(p.a.db, t.id, p.benA.user.id).m, null);
  p.cleanup();
});
