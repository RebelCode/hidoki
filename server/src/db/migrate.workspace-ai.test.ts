import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { all, one, openDb, run } from './db.ts';
import { migrate, schemaVersion } from './migrate.ts';
import { codeMigrations } from './migrations/code.ts';

test('migration 108 leaves AI off in every existing workspace, and a rerun keeps what an admin chose', () => {
  assert.deepEqual(codeMigrations.filter((m) => m.name === 'workspace_ai_enabled').map((m) => m.version), [108]);
  const db = openDb(':memory:');
  migrate(db);
  db.exec('ALTER TABLE workspaces DROP COLUMN ai_enabled');
  run(db, 'DELETE FROM schema_migrations WHERE version = 108');
  run(db, "INSERT INTO workspaces (id, name, created_at) VALUES (1, 'Old team', 0), (2, 'Other team', 0)");
  assert.deepEqual(migrate(db).applied, [108]);
  const flags = () => all<{ v: number }>(db, 'SELECT ai_enabled AS v FROM workspaces ORDER BY id').map((r) => r.v);
  assert.deepEqual(flags(), [0, 0]);
  run(db, 'UPDATE workspaces SET ai_enabled = 1 WHERE id = 1');
  run(db, 'DELETE FROM schema_migrations WHERE version = 108');
  assert.deepEqual(migrate(db).applied, [108]);
  assert.deepEqual(flags(), [1, 0]);
});

test('a lower number that lands after 108 is still applied', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'late-'));
  try {
    const db = openDb(':memory:');
    migrate(db);
    assert.ok(one(db, 'SELECT 1 FROM schema_migrations WHERE version = 108'));
    run(db, 'DELETE FROM schema_migrations WHERE version = 107');
    const top = schemaVersion(db);
    writeFileSync(path.join(dir, '0107_late.sql'), 'CREATE TABLE late_one (id INTEGER PRIMARY KEY);');
    assert.deepEqual(migrate(db, { migrationsDir: dir }).applied, [107]);
    assert.ok(one(db, "SELECT 1 FROM sqlite_master WHERE name = 'late_one'"));
    assert.equal(schemaVersion(db), top);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
