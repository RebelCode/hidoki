import assert from 'node:assert/strict';
import { test } from 'node:test';
import { issueCredential } from '../auth/credentials.ts';
import { all, now, one } from '../db/db.ts';
import { migrate } from '../db/migrate.ts';
import { z } from 'zod';
import { defineRoute } from '../api/registry.ts';
import { createApp } from '../app.ts';
import { Hub } from '../realtime/hub.ts';
import { makeTestApp } from '../testing.ts';
import { comment, newThread, world } from '../routes/threads.testkit.ts';
import { decodeCursor, encodeCursor, eventLogFor } from './event-log.ts';

const maxSeq = (db: ReturnType<typeof makeTestApp>['db']) => one<{ s: number | null }>(db, 'SELECT max(seq) AS s FROM events')!.s ?? 0;

test('migrations from 0034 on rerun cleanly over a current schema', () => {
  const t = makeTestApp();
  try {
    const top = Number(one<{ value: string }>(t.db, "SELECT value FROM settings WHERE key = 'schema_version'")!.value);
    t.db.prepare("UPDATE settings SET value = '33' WHERE key = 'schema_version'").run();
    assert.doesNotThrow(() => migrate(t.db));
    assert.equal(Number(one<{ value: string }>(t.db, "SELECT value FROM settings WHERE key = 'schema_version'")!.value), top);
  } finally {
    t.cleanup();
  }
});

test('cursors are opaque and round-trip', () => {
  for (const seq of [0, 1, 12, 2 ** 40]) assert.equal(decodeCursor(encodeCursor(seq)), seq);
  assert.match(encodeCursor(42), /^c_[A-Za-z0-9_-]+$/);
  for (const bad of ['', '42', 'c_', 'c_***', 'x_AAAAAAAAACo']) assert.equal(decodeCursor(bad), null);
});

test('a pruned and refilled log never reuses a seq, and an old cursor gets resync', async () => {
  const t = makeTestApp();
  try {
    const w = await world(t);
    for (let i = 0; i < 5; i++) t.deps.events.toWorkspace(w.ws, 'workspace.updated', { id: w.ws });
    const before = maxSeq(t.db);
    assert.ok(before >= 5);
    const reader = issueCredential(t.db, { userId: w.ids.bob, kind: 'pat', scopes: ['events:read', 'workspace:read'] });
    const old = encodeCursor(before - 2);

    const removed = eventLogFor(t.db).prune(now() + 31 * 86400);
    assert.ok(removed >= 5, `pruned ${removed}`);
    assert.equal(one<{ n: number }>(t.db, 'SELECT count(*) AS n FROM events')!.n, 0);
    t.deps.events.toWorkspace(w.ws, 'workspace.updated', { id: w.ws });
    const refilled = all<{ seq: number }>(t.db, 'SELECT seq FROM events');
    assert.equal(refilled.length, 1);
    assert.ok(refilled[0]!.seq > before, `seq ${refilled[0]!.seq} reused (previous top ${before})`);

    const res = await t.app.request(`/api/v1/workspaces/${w.ws}/events?after=${old}`, { headers: { authorization: `Bearer ${reader.token}` } });
    const body = (await res.json()) as any;
    assert.equal(res.status, 200);
    assert.equal(body.data.length, 1);
    assert.equal(body.data[0].type, 'resync');
    assert.equal(body.data[0].cursor, body.nextCursor);
  } finally {
    t.cleanup();
  }
});

test('the prune keeps events inside retention', async () => {
  const t = makeTestApp();
  try {
    const w = await world(t);
    t.deps.events.toWorkspace(w.ws, 'workspace.updated', { id: w.ws });
    const n = one<{ n: number }>(t.db, 'SELECT count(*) AS n FROM events')!.n;
    assert.ok(n > 0);
    assert.equal(eventLogFor(t.db).prune(now() + 29 * 86400), 0);
    assert.equal(one<{ n: number }>(t.db, 'SELECT count(*) AS n FROM events')!.n, n);
  } finally {
    t.cleanup();
  }
});

test('events written inside a boundary mutation carry the actor and credential, and roll back with it', async () => {
  const base = makeTestApp();
  const fail = { now: false };
  const op = defineRoute({
    operationId: 'testEmitEvent',
    method: 'POST',
    path: '/test/emit/:ws',
    summary: 'Emit an event inside the boundary',
    scopes: ['workspace:read'],
    params: z.object({ ws: z.coerce.number().int().positive() }),
    handler: ({ deps, input, mutate }) => {
      mutate({ workspaceId: input.params.ws }, () => {
        deps.events.toWorkspace(input.params.ws, 'workspace.updated', { id: input.params.ws });
        if (fail.now) throw new Error('rolled back');
      });
      return { body: { ok: true } };
    },
  });
  const { app } = createApp({ db: base.db, config: base.config, hub: new Hub(base.db), mailer: { enabled: false, send: async () => {} }, operations: [op] });
  try {
    const w = await world(base);
    const cred = issueCredential(base.db, { userId: w.ids.bob, kind: 'pat', scopes: ['workspace:read'] });
    const call = () => app.request(`/api/v1/test/emit/${w.ws}`, { method: 'POST', headers: { authorization: `Bearer ${cred.token}` } });
    const top = maxSeq(base.db);
    assert.equal((await call()).status, 200);
    const row = one<{ actor_user_id: number; credential_id: number; type: string }>(base.db,
      'SELECT actor_user_id, credential_id, type FROM events WHERE seq > ? ORDER BY seq DESC LIMIT 1', top);
    assert.deepEqual({ ...row }, { actor_user_id: w.ids.bob, credential_id: cred.id, type: 'workspace.updated' });
    fail.now = true;
    const before = maxSeq(base.db);
    assert.equal((await call()).status, 500);
    assert.equal(maxSeq(base.db), before, 'an event outlived its rolled-back write');
  } finally {
    base.cleanup();
  }
});

test('the log stores ids, never content, and deleting a comment scrubs its earlier event payloads', async () => {
  const t = makeTestApp();
  try {
    const w = await world(t);
    const thread = await newThread(w.admin, w.pub, { title: 'Quarterly numbers', content: 'Top secret figures' });
    const c = await comment(w.bob, thread.id, { content: 'A very private remark' });
    assert.equal((await w.admin.post('/reactions', { targetType: 'comment', targetId: c.id, emoji: '👍' })).status, 200);
    assert.equal((await w.bob.patch(`/comments/${c.id}`, { content: 'An edited private remark' })).status, 200);
    const other = await comment(w.bob, thread.id, { content: 'Stays put' });

    const stored = all<{ payload: string | null }>(t.db, 'SELECT payload FROM events').map((r) => r.payload ?? '').join('\n');
    for (const secret of ['Top secret', 'private remark', 'Quarterly']) assert.equal(stored.includes(secret), false, `the log stored "${secret}"`);

    const rowsFor = (id: number) => all<{ type: string; payload: string | null }>(t.db,
      "SELECT type, payload FROM events WHERE object_type = 'comment' AND object_id = ? ORDER BY seq", id);
    const earlier = rowsFor(c.id);
    assert.ok(earlier.length >= 3, `only ${earlier.length} events for the comment`);
    assert.ok(earlier.every((r) => r.payload !== null));

    assert.equal((await w.bob.del(`/comments/${c.id}`)).status, 200);
    const afterDelete = rowsFor(c.id);
    const deleted = afterDelete.filter((r) => r.type === 'comment.deleted');
    assert.equal(deleted.length, 1);
    assert.deepEqual(JSON.parse(deleted[0]!.payload!), { object: { object: 'comment', id: c.id }, threadId: thread.id, channelId: w.pub });
    const scrubbed = afterDelete.filter((r) => r.type !== 'comment.deleted');
    assert.equal(scrubbed.length, earlier.length);
    assert.ok(scrubbed.every((r) => r.payload === null), 'an earlier event kept its payload');
    assert.ok(rowsFor(other.id).every((r) => r.payload !== null), 'a sibling comment was scrubbed too');
  } finally {
    t.cleanup();
  }
});
