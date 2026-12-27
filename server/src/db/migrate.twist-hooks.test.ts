import assert from 'node:assert/strict';
import { test } from 'node:test';
import { all, openDb, run } from './db.ts';
import { migrate } from './migrate.ts';
import { codeMigrations } from './migrations/code.ts';

test('migration 117 keeps the endpoints there are, and what they get', () => {
  assert.deepEqual(codeMigrations.filter((m) => m.name === 'twist_hooks').map((m) => m.version), [117]);
  const db = openDb(':memory:');
  migrate(db);
  db.exec('DROP TRIGGER webhook_deliveries_enqueue; DROP INDEX webhook_endpoints_twist; ALTER TABLE webhook_endpoints DROP COLUMN filter');
  run(db, 'DELETE FROM schema_migrations WHERE version = 117');
  run(db, "INSERT INTO users (id, email, name, created_at) VALUES (1, 'ada@example.com', 'Ada', 0)");
  run(db, "INSERT INTO workspaces (id, name, created_at) VALUES (1, 'Team', 0)");
  run(db, "INSERT INTO workspace_users (workspace_id, user_id, role, joined_at) VALUES (1, 1, 'ADMIN', 0)");
  run(db, "INSERT INTO channels (id, workspace_id, name, public, created_at) VALUES (5, 1, 'Dev', 1, 0)");
  for (const [kind, channels] of [['owned', null], ['workspace', '[5]'], ['legacy', null], ['workspace', '[6]']] as const) {
    run(db, `INSERT INTO webhook_endpoints (workspace_id, owner_user_id, url, types, secret, api_version, created_at, updated_at, scopes, kind, channel_ids)
      VALUES (1, 1, 'https://hooks.example.com', '["thread.created"]', '', 'x', 0, 0, 'events:read', ?, ?)`, kind, channels);
  }
  assert.deepEqual(migrate(db).applied, [117]);
  run(db, 'DELETE FROM schema_migrations WHERE version = 117');
  assert.deepEqual(migrate(db).applied, [117], 'a rerun changes nothing');
  run(db, "INSERT INTO events (id, workspace_id, type, channel_id, thread_id, audience, created_at) VALUES ('evt_1', 1, 'thread.created', 5, 9, '{\"channel\":5}', 0)");
  assert.deepEqual(all<{ e: number }>(db, 'SELECT endpoint_id AS e FROM webhook_deliveries ORDER BY id').map((d) => d.e), [1, 2, 3]);
  assert.deepEqual(all<{ filter: string | null }>(db, 'SELECT DISTINCT filter FROM webhook_endpoints').map((e) => e.filter), [null]);
  db.close();
});
