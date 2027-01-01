import assert from 'node:assert/strict';
import { test } from 'node:test';
import { all, openDb, run } from './db.ts';
import { migrate } from './migrate.ts';

test('migration 134 lets a grant span workspaces and keeps the grants and codes there are', () => {
  const db = openDb(':memory:');
  migrate(db);
  const notNull = () => all<{ name: string; notnull: number }>(db, 'PRAGMA table_info(oauth_grants)').find((c) => c.name === 'workspace_id')!.notnull;
  // Back to the table as 0041 made it.
  db.exec('DROP TABLE oauth_codes; DROP TABLE oauth_grants; DELETE FROM schema_migrations WHERE version IN (41, 134)');
  const applied = migrate(db, { migrationsDir: undefined }).applied;
  assert.deepEqual(applied, [41, 134]);
  assert.equal(notNull(), 0);

  db.exec('DROP TABLE oauth_codes; DROP TABLE oauth_grants; DELETE FROM schema_migrations WHERE version = 41');
  migrate(db);
  assert.equal(notNull(), 1, 'the old table refuses a null');
  run(db, "INSERT INTO workspaces (id, name, created_at) VALUES (1, 'Team', 0), (2, 'Side', 0)");
  run(db, "INSERT INTO users (id, email, name, bot, kind, created_at) VALUES (1, 'ada@example.com', 'Ada', 0, 'human', 0)");
  run(db, "INSERT INTO oauth_clients (id, client_id, kind, name, redirect_uris, created_at) VALUES (1, 'https://app.example/c.json', 'metadata', 'App', '[]', 0)");
  for (const [id, ws] of [[1, 1], [2, 2]] as const) {
    run(db, "INSERT INTO oauth_grants (id, client_id, workspace_id, user_id, actor, scopes, resource, created_at) VALUES (?, 1, ?, 1, 1, 'threads:read', 'mcp', 0)", id, ws);
    run(db, "INSERT INTO oauth_codes (code_hash, client_id, grant_id, redirect_uri, code_challenge, resource, created_at, expires_at) VALUES (?, 1, ?, 'r', 'c', 'mcp', 0, 60)", 'h' + id, id);
  }
  db.exec('DELETE FROM schema_migrations WHERE version = 134');
  assert.deepEqual(migrate(db).applied, [134]);

  const grants = () => all<{ id: number; workspace_id: number | null }>(db, 'SELECT id, workspace_id FROM oauth_grants ORDER BY id').map((g) => ({ ...g }));
  assert.deepEqual(grants(), [{ id: 1, workspace_id: 1 }, { id: 2, workspace_id: 2 }]);
  assert.equal(all(db, 'SELECT code_hash FROM oauth_codes').length, 2);
  run(db, "INSERT INTO oauth_grants (client_id, workspace_id, user_id, actor, scopes, resource, created_at) VALUES (1, NULL, 1, 1, 'threads:read', 'mcp', 0)");
  run(db, 'DELETE FROM workspaces WHERE id = 1');
  assert.deepEqual(grants(), [{ id: 2, workspace_id: 2 }, { id: 3, workspace_id: null }], 'deleting a workspace still ends the grants bound to it');
});
