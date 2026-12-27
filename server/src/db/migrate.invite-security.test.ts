import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { one, openDb, run } from './db.ts';
import { migrate } from './migrate.ts';

test('a team keeps admin-only inviting until an admin changes it, and the migration reruns cleanly', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'invite-sec-'));
  try {
    const db = openDb(path.join(dir, 'app.db'));
    migrate(db);
    // Put the database back to before the migration, with a team already in it.
    db.exec('ALTER TABLE workspaces DROP COLUMN prevent_invites');
    db.exec('ALTER TABLE workspaces DROP COLUMN prevent_guests');
    run(db, 'DELETE FROM schema_migrations WHERE version = 66');
    run(db, "INSERT INTO workspaces (id, name, created_at) VALUES (1, 'Old team', 0)");
    assert.equal(migrate(db).applied[0], 66);
    const flags = (id: number) => ({ ...one<Record<string, unknown>>(db, 'SELECT prevent_invites AS i, prevent_guests AS g FROM workspaces WHERE id = ?', id)! });
    assert.deepEqual(flags(1), { i: 1, g: 0 });

    run(db, "UPDATE workspaces SET prevent_invites = 0 WHERE id = 1");
    run(db, 'DELETE FROM schema_migrations WHERE version = 66');
    run(db, "UPDATE settings SET value = '65' WHERE key = 'schema_version'");
    assert.equal(migrate(db).applied[0], 66, 'rerun with the columns present does not throw');
    assert.deepEqual(flags(1), { i: 0, g: 0 }, 'and does not undo what an admin chose');
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
