import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { all, openDb, run } from '../db/db.ts';
import { migrate } from '../db/migrate.ts';
import { makeTestApp } from '../testing.ts';
import { world } from './threads.testkit.ts';

let t: ReturnType<typeof makeTestApp>;
beforeEach(() => (t = makeTestApp()));
afterEach(() => t.cleanup());

test('the interface language is stored per user and says whether it was chosen', async () => {
  const w = await world(t);
  const before = (await w.bob.get('/auth/me')).json.user;
  assert.equal(before.lang, 'en');
  assert.equal(before.langSet, false, 'nobody has chosen yet, so the browser language may apply');

  const set = await w.bob.patch('/me', { lang: 'pt-BR' });
  assert.equal(set.status, 200);
  assert.equal(set.json.user.lang, 'pt-BR');
  assert.equal(set.json.user.langSet, true);
  assert.equal((await w.bob.get('/auth/me')).json.user.lang, 'pt-BR');
  assert.equal((await w.cara.get('/auth/me')).json.user.lang, 'en', 'only the owner changed');

  assert.equal((await w.bob.patch('/me', { name: 'Bob B' })).json.user.lang, 'pt-BR', 'other edits keep the choice');
  assert.equal((await w.bob.patch('/me', { lang: 'en' })).json.user.langSet, true, 'choosing English is a choice too');
});

test('a language Twist does not offer is refused', async () => {
  const w = await world(t);
  for (const lang of ['xx', 'english', '', 'de-DE']) assert.equal((await w.bob.patch('/me', { lang })).status, 400, lang);
  assert.equal((await w.bob.get('/auth/me')).json.user.lang, 'en');
});

test('migration 74 marks people already on another language as having chosen it', () => {
  const db = openDb(':memory:');
  migrate(db);
  run(db, "INSERT INTO users (id, email, name, lang, created_at) VALUES (901, 'fr@example.com', 'Fran', 'fr', 0), (902, 'en@example.com', 'Eve', 'en', 0)");
  run(db, 'ALTER TABLE users DROP COLUMN lang_set');
  run(db, 'DELETE FROM schema_migrations WHERE version = 74');
  run(db, "UPDATE settings SET value = '73' WHERE key = 'schema_version'");
  assert.equal(migrate(db).applied[0], 74);
  const rows = all<{ id: number; lang_set: number }>(db, 'SELECT id, lang_set FROM users WHERE id IN (901, 902) ORDER BY id');
  assert.deepEqual(rows.map((r) => [r.id, r.lang_set]), [[901, 1], [902, 0]]);
  db.close();
});
