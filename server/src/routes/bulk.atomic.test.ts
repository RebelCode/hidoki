import assert from 'node:assert/strict';
import { test } from 'node:test';
import { all, one } from '../db/db.ts';
import { issueCredential } from '../auth/credentials.ts';
import { auditHash } from '../api/audit.ts';
import { makeTestApp } from '../testing.ts';
import { newThread, world } from './threads.testkit.ts';

const state = (db: Parameters<typeof all>[0], userId: number, ids: number[]) =>
  all<{ thread_id: number; done: number; starred: number }>(db,
    `SELECT thread_id, done, starred FROM thread_user_state WHERE user_id = ? AND thread_id IN (${ids.join(',')}) ORDER BY thread_id`, userId);
const auditRows = (db: Parameters<typeof one>[0], op: string) => one<{ n: number }>(db, 'SELECT count(*) AS n FROM audit_log WHERE operation_id = ?', op)!.n;

test('inbox bulk marks every thread in one write, or none when one of them is out of reach', async () => {
  const t = makeTestApp();
  try {
    const w = await world(t);
    const a = await newThread(w.admin, w.pub);
    const b = await newThread(w.admin, w.pub);
    const secret = await newThread(w.admin, w.priv);

    const refused = await w.cara.post(`/workspaces/${w.ws}/inbox/bulk`, { threadIds: [a.id, b.id, secret.id], action: 'star' });
    assert.equal(refused.status, 404, 'cara is not in the private channel');
    assert.equal(state(t.db, w.ids.cara, [a.id, b.id]).filter((s) => s.starred).length, 0, 'nothing was starred');

    const before = auditRows(t.db, 'bulkUpdateInbox');
    const done = await w.cara.post(`/workspaces/${w.ws}/inbox/bulk`, { threadIds: [a.id, b.id, a.id], action: 'done' });
    assert.equal(done.status, 200, JSON.stringify(done.json));
    assert.equal(done.json.count, 2, 'duplicates count once');
    assert.deepEqual(state(t.db, w.ids.cara, [a.id, b.id]).map((s) => s.done), [1, 1]);
    assert.equal(auditRows(t.db, 'bulkUpdateInbox'), before + 1, 'one audit row for the whole batch');

    const undone = await w.cara.post(`/workspaces/${w.ws}/inbox/bulk`, { threadIds: [a.id], action: 'undone' });
    assert.equal(undone.status, 200);
    assert.deepEqual(state(t.db, w.ids.cara, [a.id, b.id]).map((s) => s.done), [0, 1]);

    const read = await w.cara.post(`/workspaces/${w.ws}/inbox/bulk`, { threadIds: [a.id, b.id], action: 'read' });
    assert.equal(read.status, 200);
    const unread = all<{ n: number }>(t.db,
      'SELECT count(*) AS n FROM thread_user_state s JOIN threads t ON t.id = s.thread_id WHERE s.user_id = ? AND s.last_read_obj_index < t.last_obj_index AND t.id IN (?, ?)', w.ids.cara, a.id, b.id)[0]!.n;
    assert.equal(unread, 0);

    const other = await w.cara.post(`/workspaces/${w.ws + 999}/inbox/bulk`, { threadIds: [a.id], action: 'done' });
    assert.equal(other.status, 404);
    const bad = await w.cara.post(`/workspaces/${w.ws}/inbox/bulk`, { threadIds: [], action: 'done' });
    assert.equal(bad.status, 400);
    const unknown = await w.cara.post(`/workspaces/${w.ws}/inbox/bulk`, { threadIds: [a.id], action: 'archive' });
    assert.equal(unknown.status, 400);
  } finally {
    t.cleanup();
  }
});

test('a rollback inside the bulk write leaves every thread as it was', async () => {
  const t = makeTestApp();
  try {
    const w = await world(t);
    const a = await newThread(w.admin, w.pub);
    const b = await newThread(w.admin, w.pub);
    let fail = true;
    t.deps.boundary.addCommitHook(() => {
      if (fail) throw new Error('injected');
    });
    const res = await w.bob.post(`/workspaces/${w.ws}/inbox/bulk`, { threadIds: [a.id, b.id], action: 'star' });
    assert.equal(res.status, 500);
    assert.equal(state(t.db, w.ids.bob, [a.id, b.id]).filter((s) => s.starred).length, 0);
    fail = false;
    const moved = await w.admin.post('/threads/bulk-move', { threadIds: [a.id, b.id], channelId: w.priv });
    assert.equal(moved.status, 200);
  } finally {
    t.cleanup();
  }
});

test('bulk move moves every thread or none', async () => {
  const t = makeTestApp();
  try {
    const w = await world(t);
    const mine = await newThread(w.bob, w.pub);
    const mine2 = await newThread(w.bob, w.pub);
    const theirs = await newThread(w.cara, w.pub);
    const target = (await w.admin.post(`/workspaces/${w.ws}/channels`, { name: 'Archive room', userIds: [w.ids.bob, w.ids.cara] })).json.channel.id as number;
    const channelOf = (id: number) => one<{ channel_id: number }>(t.db, 'SELECT channel_id FROM threads WHERE id = ?', id)!.channel_id;

    const refused = await w.bob.post('/threads/bulk-move', { threadIds: [mine.id, theirs.id], channelId: target });
    assert.equal(refused.status, 403, "bob can't move cara's thread");
    assert.deepEqual([channelOf(mine.id), channelOf(theirs.id)], [w.pub, w.pub], 'neither moved');

    const hidden = await w.bob.post('/threads/bulk-move', { threadIds: [mine.id], channelId: w.guestRoom });
    assert.equal(hidden.status, 404, "bob can't see the destination");

    const before = auditRows(t.db, 'bulkMoveThreads');
    const moved = await w.bob.post('/threads/bulk-move', { threadIds: [mine.id, mine2.id], channelId: target });
    assert.equal(moved.status, 200, JSON.stringify(moved.json));
    assert.equal(moved.json.count, 2);
    assert.deepEqual([channelOf(mine.id), channelOf(mine2.id)], [target, target]);
    assert.equal(one<{ n: number }>(t.db, 'SELECT count(*) AS n FROM comments WHERE thread_id = ? AND channel_id != ?', mine.id, target)!.n, 0);
    assert.equal(auditRows(t.db, 'bulkMoveThreads'), before + 1);

    const all = await w.admin.post('/threads/bulk-move', { threadIds: [mine.id, theirs.id], channelId: w.pub });
    assert.equal(all.status, 200, 'an admin can move anyone\'s thread');
    assert.deepEqual([channelOf(mine.id), channelOf(theirs.id)], [w.pub, w.pub]);
  } finally {
    t.cleanup();
  }
});

test('a channel-limited token gets 404 for the whole batch when one thread is outside its channels', async () => {
  const t = makeTestApp();
  try {
    const w = await world(t);
    const inside = await newThread(w.admin, w.pub);
    const outside = await newThread(w.admin, w.priv);
    const { token } = issueCredential(t.db, { userId: w.ids.bob, kind: 'pat', scopes: ['inbox:write'], channelIds: [w.pub] });
    const res = await t.app.request(`/api/v1/workspaces/${w.ws}/inbox/bulk`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ threadIds: [inside.id, outside.id], action: 'star' }),
    });
    assert.equal(res.status, 404);
    assert.equal(state(t.db, w.ids.bob, [inside.id]).filter((s) => s.starred).length, 0);
    const ok = await t.app.request(`/api/v1/workspaces/${w.ws}/inbox/bulk`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ threadIds: [inside.id], action: 'star' }),
    });
    assert.equal(ok.status, 200);
  } finally {
    t.cleanup();
  }
});

test('a bulk call costs its size against the rate limit, and a bulk move audits every thread it moved', async () => {
  const t = makeTestApp();
  try {
    const w = await world(t);
    const token = issueCredential(t.db, { userId: w.ids.admin, kind: 'pat', scopes: ['threads:write', 'inbox:write'] }).token;
    const call = async (path: string, body: unknown) => {
      const res = await t.app.request('/api/v1' + path, {
        method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      assert.equal(res.status, 200, await res.clone().text());
      return Number(/"default";[^,]*c=(\d+)/.exec(res.headers.get('ratelimit') ?? '')?.[1]);
    };
    const threads = [];
    for (let i = 0; i < 3; i++) threads.push(await newThread(w.admin, w.pub));
    const ids = threads.map((x) => x.id);
    const target = (await w.admin.post(`/workspaces/${w.ws}/channels`, { name: 'Moved here' })).json.channel.id as number;

    assert.equal(await call('/threads/' + ids[0] + '/move', { channelId: w.priv }), 1, 'control: a single move costs 1');
    assert.equal(await call('/threads/bulk-move', { threadIds: ids, channelId: target }), 3);
    const many = [];
    for (let i = 0; i < 18; i++) many.push((await newThread(w.admin, w.pub)).id);
    assert.equal(await call(`/workspaces/${w.ws}/inbox/bulk`, { threadIds: [...ids, ...many], action: 'done' }), 3, '21 state changes, one unit per ten');

    const row = one<{ changed_fields: string; target_id: number }>(t.db,
      "SELECT changed_fields, target_id FROM audit_log WHERE operation_id = 'bulkMoveThreads' ORDER BY id DESC LIMIT 1")!;
    const fields = JSON.parse(row.changed_fields) as { field: string; old: string; new: string }[];
    assert.deepEqual(fields.map((f) => f.field).sort(), ids.map((id) => `threads/${id}/channelId`).sort());
    const byField = new Map(fields.map((f) => [f.field, f]));
    assert.equal(byField.get(`threads/${ids[0]}/channelId`)!.old, auditHash(t.db, w.priv), 'the first came from where the single move put it');
    assert.equal(byField.get(`threads/${ids[1]}/channelId`)!.old, auditHash(t.db, w.pub));
    assert.equal(byField.get(`threads/${ids[1]}/channelId`)!.new, auditHash(t.db, target));
  } finally {
    t.cleanup();
  }
});
