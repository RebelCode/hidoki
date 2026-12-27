import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { all, one, openDb, run } from './db.ts';
import { migrate } from './migrate.ts';
import { codeMigrations } from './migrations/code.ts';

const OLD_TABLE = `CREATE TABLE approval_policies (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  kind TEXT NOT NULL DEFAULT 'agent_post' CHECK (kind IN ('agent_post')),
  channel_id INTEGER REFERENCES channels(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  conversation_id INTEGER REFERENCES conversations(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  approvers TEXT NOT NULL DEFAULT '{"admins":true}',
  created_by INTEGER,
  created_at INTEGER NOT NULL,
  CHECK ((channel_id IS NULL) != (conversation_id IS NULL))
)`;

const insert = (db: ReturnType<typeof openDb>, kind: string, channelId: number | null) =>
  run(db, 'INSERT INTO approval_policies (workspace_id, kind, channel_id, created_at) VALUES (1, ?, ?, 0)', kind, channelId);

test('migration 56 widens approval policy kinds, keeps ids and the AUTOINCREMENT mark, and reruns cleanly', () => {
  assert.deepEqual(codeMigrations.filter((m) => m.name === 'approval_policy_kinds').map((m) => m.version), [56]);
  const dir = mkdtempSync(path.join(tmpdir(), 'kinds-'));
  try {
    const db = openDb(path.join(dir, 'app.db'));
    migrate(db);
    run(db, "INSERT INTO workspaces (id, name, creator, created_at) VALUES (1, 'W', 1, 0)");
    run(db, "INSERT INTO channels (id, workspace_id, name, creator, created_at) VALUES (1, 1, 'a', 1, 0), (2, 1, 'b', 1, 0), (3, 1, 'c', 1, 0)");

    // The shape before 56, with three policies of which the newest was deleted.
    db.exec('DROP TABLE approval_policies');
    db.exec(OLD_TABLE);
    insert(db, 'agent_post', 1);
    insert(db, 'agent_post', 2);
    insert(db, 'agent_post', 3);
    run(db, 'DELETE FROM approval_policies WHERE id = 3');
    assert.throws(() => insert(db, 'agent_delete', null), /CHECK/, 'control: the old table refuses the new kinds');
    run(db, 'DELETE FROM schema_migrations WHERE version = 56');
    run(db, "UPDATE settings SET value = '55' WHERE key = 'schema_version'");

    assert.ok(migrate(db).applied.includes(56));
    assert.deepEqual(all<{ id: number; channel_id: number }>(db, 'SELECT id, channel_id FROM approval_policies ORDER BY id').map((r) => ({ ...r })),
      [{ id: 1, channel_id: 1 }, { id: 2, channel_id: 2 }], 'every policy kept under its id');
    insert(db, 'agent_delete', null);
    assert.equal(one<{ id: number }>(db, "SELECT id FROM approval_policies WHERE kind = 'agent_delete'")!.id, 4, "a deleted policy's id never comes back");
    insert(db, 'agent_delete', 1);
    assert.throws(() => insert(db, 'agent_delete', null), /UNIQUE/, 'one workspace-wide policy per kind');
    assert.throws(() => insert(db, 'agent_post', null), /CHECK/, 'a post policy needs a place');
    assert.throws(() => insert(db, 'agent_invite', 1), /CHECK/, 'an invite policy is workspace-wide');
    assert.throws(() => insert(db, 'agent_post', 1), /UNIQUE/, 'one post policy per channel, as before');

    // Rewound past 56 with the new table already there: it runs again and changes nothing.
    run(db, 'DELETE FROM schema_migrations WHERE version = 56');
    run(db, "UPDATE settings SET value = '55' WHERE key = 'schema_version'");
    assert.ok(migrate(db).applied.includes(56));
    assert.equal(one<{ n: number }>(db, 'SELECT count(*) AS n FROM approval_policies')!.n, 4);
    assert.deepEqual(migrate(db).applied, []);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
