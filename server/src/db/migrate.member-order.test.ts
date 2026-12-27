import assert from 'node:assert/strict';
import { test } from 'node:test';
import { all, one, openDb, run } from './db.ts';
import { migrate } from './migrate.ts';

test('migration 112 cancels the invites open to people already removed, and no others, however often it runs', () => {
  const db = openDb(':memory:');
  migrate(db);
  const columns = (table: string) => all<{ name: string }>(db, `PRAGMA table_info(${table})`).map((c) => c.name);
  // Back to how an install has it before 112.
  const added: [string, string][] = [['workspace_users', 'role_here'], ['workspace_users', 'returned_here'], ['workspace_users', 'decided_seq'], ['invites', 'sent_seq'], ['invites', 'link_hash'], ['workspaces', 'member_seq']];
  for (const [table, column] of added) if (columns(table).includes(column)) db.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
  run(db, 'DELETE FROM schema_migrations WHERE version = 112');

  db.exec("INSERT INTO workspaces (id, name, created_at) VALUES (1, 'Acme', 0), (2, 'Other', 0)");
  const person = (id: number, email: string, removed: number, waiting?: string) => {
    run(db, 'INSERT INTO users (id, email, claim_email, name, pending, created_at) VALUES (?, ?, ?, ?, ?, 0)', id, email, waiting ?? null, 'P' + id, waiting ? 1 : 0);
    run(db, "INSERT INTO workspace_users (workspace_id, user_id, role, joined_at, removed) VALUES (1, ?, 'USER', 0, ?)", id, removed);
  };
  person(10, 'gone@example.com', 1);
  run(db, "INSERT INTO user_emails (user_id, email, added_at) VALUES (10, 'gone2@example.com', 0)");
  person(11, 'here@example.com', 0);
  person(12, 'twist-user-12-w1@import.invalid', 1, 'waiting@example.com');
  let n = 0;
  const invite = (email: string, by: number | null = 11, ws = 1, accepted: number | null = null) => {
    run(db, "INSERT INTO invites (id, workspace_id, email, role, token_hash, invited_by, created_at, accepted_at, expires_at) VALUES (?, ?, ?, 'USER', ?, ?, 0, ?, 9999999999)", ++n, ws, email, 'h' + n, by, accepted);
    return n;
  };
  const cancelled = [invite('Gone@example.com'), invite('gone2@example.com')];
  const kept = [invite('here@example.com'), invite('never@example.com'), invite('waiting@example.com'), invite('gone@example.com', 11, 2), invite('gone@example.com', 11, 1, 5), invite('gone@example.com', null)];
  const left = () => all<{ id: number }>(db, 'SELECT id FROM invites ORDER BY id').map((r) => r.id);
  assert.equal(left().length, cancelled.length + kept.length, 'control');

  assert.deepEqual(migrate(db).applied, [112]);
  assert.deepEqual(left(), kept);
  for (const [table, column] of added) assert.ok(columns(table).includes(column), column);
  const decided = (id: number) => one<{ s: number | null }>(db, 'SELECT decided_seq AS s FROM workspace_users WHERE user_id = ?', id)!.s;
  assert.ok(decided(10)! > 0, 'an invite from before the upgrade to an address confirmed later is beaten too');
  assert.deepEqual([decided(11), decided(12)], [null, null]);

  // An invite sent since then survives a rerun, and nobody's place in the order moves.
  run(db, 'UPDATE workspaces SET member_seq = member_seq + 1 WHERE id = 1');
  const since = invite('gone@example.com');
  run(db, 'UPDATE invites SET sent_seq = (SELECT member_seq FROM workspaces WHERE id = 1) WHERE id = ?', since);
  const before = decided(10);
  run(db, 'DELETE FROM schema_migrations WHERE version = 112');
  assert.deepEqual(migrate(db).applied, [112]);
  assert.deepEqual(left(), [...kept, since]);
  assert.equal(decided(10), before);
  db.close();
});
