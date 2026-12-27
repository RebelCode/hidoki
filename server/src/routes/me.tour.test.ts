import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { all, openDb, run } from '../db/db.ts';
import { migrate } from '../db/migrate.ts';
import { makeTestApp } from '../testing.ts';
import { world } from './threads.testkit.ts';

let t: ReturnType<typeof makeTestApp>;
beforeEach(() => (t = makeTestApp()));
afterEach(() => t.cleanup());

test('a new member has not seen the tour, and finishing it is kept once', async () => {
  const w = await world(t);
  assert.equal((await w.bob.get('/auth/me')).json.user.tourCompletedAt, null, 'new people see the tour');

  const done = await w.bob.patch('/me', { tourCompleted: true });
  assert.equal(done.status, 200);
  const at = done.json.user.tourCompletedAt;
  assert.equal(typeof at, 'number');
  assert.equal((await w.bob.get('/auth/me')).json.user.tourCompletedAt, at);

  run(t.db, 'UPDATE users SET tour_completed_at = 5 WHERE id = ?', w.ids.bob);
  assert.equal((await w.bob.patch('/me', { tourCompleted: true })).json.user.tourCompletedAt, 5, 'a second call keeps the first time');
  assert.equal((await w.bob.patch('/me', { name: 'Bob B' })).json.user.tourCompletedAt, 5, 'other edits leave it alone');
  assert.equal((await w.cara.get('/auth/me')).json.user.tourCompletedAt, null, 'only the owner changed');
});

test('the tour can only be marked done, not undone', async () => {
  const w = await world(t);
  for (const tourCompleted of [false, null, 'yes', 1]) assert.equal((await w.bob.patch('/me', { tourCompleted })).status, 400, String(tourCompleted));
  assert.equal((await w.bob.get('/auth/me')).json.user.tourCompletedAt, null);
});

test('whether someone took the tour is private', async () => {
  const w = await world(t);
  const sent: { ids: number[]; data: { id: number; tourCompletedAt?: unknown } }[] = [];
  const orig = t.deps.events.toUsers;
  t.deps.events.toUsers = (ids, type, wsId, data) => {
    if (type === 'user.updated') sent.push({ ids: [...ids], data: data as { id: number } });
    return orig(ids, type, wsId, data);
  };
  await w.bob.patch('/me', { tourCompleted: true });

  const people = (await w.cara.get(`/workspaces/${w.ws}/users`)).json.users as Record<string, unknown>[];
  const bob = people.find((u) => u.id === w.ids.bob)!;
  assert.ok(bob);
  assert.equal('tourCompletedAt' in bob, false, 'not in the people list');

  const private_ = sent.filter((s) => 'tourCompletedAt' in s.data);
  assert.ok(private_.length > 0, "bob's other apps hear about it");
  for (const s of private_) assert.deepEqual(s.ids, [w.ids.bob], 'only bob gets the private copy');
});

test('migration 103 marks people who used Hidoki as done, and leaves new and unclaimed people', () => {
  const db = openDb(':memory:');
  migrate(db);
  run(db, `INSERT INTO users (id, email, name, pending, claim_legacy, created_at) VALUES
    (901, 'used@example.com', 'Uma', 0, 0, 100),
    (902, 'pending@example.com', 'Pat', 1, 0, 200),
    (903, 'imported@example.com', 'Ira', 0, 1, 300)`);
  run(db, 'ALTER TABLE users DROP COLUMN tour_completed_at');
  run(db, 'DELETE FROM schema_migrations WHERE version = 103');
  run(db, "UPDATE settings SET value = '102' WHERE key = 'schema_version'");
  assert.ok(migrate(db).applied.includes(103));
  const rows = all<{ id: number; tour_completed_at: number | null }>(db, 'SELECT id, tour_completed_at FROM users WHERE id IN (901, 902, 903) ORDER BY id');
  assert.deepEqual(rows.map((r) => [r.id, r.tour_completed_at]), [[901, 100], [902, null], [903, null]]);

  run(db, "INSERT INTO users (id, email, name, created_at) VALUES (904, 'new@example.com', 'Nia', 400)");
  assert.equal(all<{ t: number | null }>(db, 'SELECT tour_completed_at AS t FROM users WHERE id = 904')[0]!.t, null, 'people added later start without it');
  db.close();
});
