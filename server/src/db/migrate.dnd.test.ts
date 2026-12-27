import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { all, openDb, run } from './db.ts';
import { migrate, schemaVersion } from './migrate.ts';
import { codeMigrations } from './migrations/code.ts';

const dndColumn = (db: ReturnType<typeof openDb>) =>
  all<{ name: string }>(db, 'PRAGMA table_info(users)').some((c) => c.name === 'dnd');

test('the Do Not Disturb column is migration 52, applied after 50 and 51 from other branches, and reruns cleanly', () => {
  assert.deepEqual(codeMigrations.filter((m) => m.name === 'users_dnd').map((m) => m.version), [52]);
  const dir = mkdtempSync(path.join(tmpdir(), 'dnd-'));
  try {
    const db = openDb(path.join(dir, 'app.db'));
    migrate(db);
    assert.equal(dndColumn(db), true);

    // A database that already ran 50 and 51 (fix/hosted-guard, feat/butler) but not this branch.
    db.exec('ALTER TABLE users DROP COLUMN dnd');
    run(db, 'DELETE FROM schema_migrations WHERE version = 52');
    run(db, 'INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (50, 0), (51, 0)');
    run(db, "UPDATE settings SET value = '51' WHERE key = 'schema_version'");
    assert.equal(dndColumn(db), false);
    assert.equal(migrate(db).applied[0], 52, '52 is the first migration applied after 50 and 51');
    assert.equal(dndColumn(db), true);
    assert.ok(schemaVersion(db) >= 52);

    // Rewound past 52 with the column still there: it runs again without throwing.
    run(db, "UPDATE settings SET value = '51' WHERE key = 'schema_version'");
    assert.equal(migrate(db).applied[0], 52, 'rewinding to 51 reapplies 52 first');
    assert.deepEqual(migrate(db).applied, []);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
