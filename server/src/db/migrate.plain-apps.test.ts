import assert from 'node:assert/strict';
import { test } from 'node:test';
import { all, one, openDb, run } from './db.ts';
import { migrate } from './migrate.ts';
import { codeMigrations } from './migrations/code.ts';

test('migration 119 tells the plain apps among the installed ones, and unmarks their posts', () => {
  assert.deepEqual(codeMigrations.filter((m) => m.name === 'plain_apps').map((m) => m.version), [119]);
  const db = openDb(':memory:');
  migrate(db);
  db.exec('ALTER TABLE users DROP COLUMN app');
  run(db, 'DELETE FROM schema_migrations WHERE version = 119');
  run(db, "INSERT INTO workspaces (id, name, created_at) VALUES (1, 'Team', 0)");
  run(db, "INSERT INTO channels (id, workspace_id, name, public, created_at) VALUES (5, 1, 'Dev', 1, 0)");
  const user = (id: number, name: string, kind: string) =>
    run(db, 'INSERT INTO users (id, email, name, bot, kind, created_at) VALUES (?, ?, ?, ?, ?, 0)', id, `u${id}@example.com`, name, kind === 'human' ? 0 : 1, kind);
  user(1, 'Ada', 'human');
  user(9, 'Webhook', 'integration');
  for (const [i, name] of ['Shop', 'Runner', 'Assistant', 'Made here', 'Keyed', 'Now a site'].entries()) user(10 + i, name, 'agent');
  for (let id = 1; id <= 6; id++) {
    run(db, "INSERT INTO oauth_clients (id, client_id, kind, name, redirect_uris, created_at) VALUES (?, ?, 'metadata', 'App', '[]', 0)", id, `https://app${id}.example/c.json`);
  }
  const grant = (client: number, actor: number, scopes: string, resource = 'api') =>
    run(db, 'INSERT INTO oauth_grants (client_id, workspace_id, user_id, actor, scopes, resource, created_at) VALUES (?, 1, 1, ?, ?, ?, 0)', client, actor, scopes, resource);
  grant(1, 10, 'threads:read threads:write');
  grant(2, 11, 'threads:write runs:write');
  grant(3, 12, 'threads:write', 'mcp');
  grant(4, 14, 'threads:write');
  grant(5, 15, 'threads:write', 'mcp');
  grant(5, 15, 'threads:write');
  run(db, `INSERT INTO credentials (kind, user_id, name, token_hash, scopes, resource, api_version, created_by, created_at)
    VALUES ('agk', 14, 'k', 'h', 'threads:write runs:write', 'api', 'x', 1, 0)`);
  // Ada through a plain app, through an assistant over /mcp, and through one no grant is left for.
  grant(1, 1, 'threads:write');
  grant(3, 1, 'threads:write', 'mcp');
  const thread = (id: number, creator: number, ai: number, via: number | null) =>
    run(db, "INSERT INTO threads (id, workspace_id, channel_id, creator, title, content, posted_at, last_updated_at, ai, via_client_id) VALUES (?, 1, 5, ?, 'T', '', 0, 0, ?, ?)", id, creator, ai, via);
  thread(1, 10, 1, 1);
  thread(2, 11, 1, 2);
  thread(3, 12, 1, 3);
  thread(4, 13, 1, null);
  thread(5, 1, 1, 1);
  thread(6, 1, 1, 3);
  thread(7, 1, 1, 6);
  thread(8, 1, 1, null);
  thread(9, 1, 0, null);

  for (const [i, [agent, status]] of ([[10, 'pending'], [10, 'awaiting_input'], [10, 'completed'], [11, 'pending'], [13, 'pending']] as const).entries()) {
    run(db, `INSERT INTO runs (id, agent_id, workspace_id, trigger, trigger_key, thread_id, channel_id, status, created_at, updated_at)
      VALUES (?, ?, 1, 'mention', ?, ?, 5, ?, 0, 0)`, i + 1, agent, 'k' + i, i + 1, status);
  }

  const check = () => {
    assert.deepEqual(all<{ status: string }>(db, 'SELECT status FROM runs ORDER BY id').map((r) => r.status),
      ['cancelled', 'cancelled', 'completed', 'pending', 'pending'], "a plain app's waiting runs end");
    assert.deepEqual(all<{ name: string }>(db, 'SELECT name FROM users WHERE app = 1 ORDER BY id').map((u) => u.name), ['Shop', 'Now a site']);
    assert.deepEqual(all<{ id: number }>(db, 'SELECT id FROM threads WHERE ai = 1 ORDER BY id').map((t) => t.id), [2, 3, 4, 6, 7, 8]);
    assert.equal(one<{ kind: string }>(db, 'SELECT kind FROM users WHERE id = 10')!.kind, 'agent');
  };
  assert.deepEqual(migrate(db).applied, [119]);
  check();
  run(db, 'DELETE FROM schema_migrations WHERE version = 119');
  assert.deepEqual(migrate(db).applied, [119], 'a rerun changes nothing');
  check();
  db.close();
});
