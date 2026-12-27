import assert from 'node:assert/strict';
import { test } from 'node:test';
import { all, one, openDb, run, setSetting } from '../db/db.ts';
import { migrate } from '../db/migrate.ts';

test('the butler migration runs on a database where another branch already took version 50, and reruns safely', () => {
  const db = openDb(':memory:');
  try {
    migrate(db);
    const columns = () => all<{ name: string }>(db, 'PRAGMA table_info(audit_log)').map((c) => c.name);
    // fix/hosted-guard ships its own migration 50: a database that ran it first never ran the butler's.
    db.exec('ALTER TABLE audit_log DROP COLUMN via');
    db.exec('DROP TABLE butler_plan_nonces');
    run(db, 'DELETE FROM schema_migrations WHERE version >= 50');
    run(db, 'INSERT INTO schema_migrations (version, applied_at) VALUES (50, 0)');
    setSetting(db, 'schema_version', '50');
    migrate(db);
    assert.ok(columns().includes('via'), 'audit_log.via is there, or every audited write would fail');
    assert.ok(one(db, "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'butler_plan_nonces'"));
    // Rewinding past it runs it again without error.
    setSetting(db, 'schema_version', '50');
    assert.doesNotThrow(() => migrate(db));
  } finally {
    db.close();
  }
});
