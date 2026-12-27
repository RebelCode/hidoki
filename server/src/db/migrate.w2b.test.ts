import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { all, one, openDb, run, setSetting } from './db.ts';
import { listMigrations, migrate } from './migrate.ts';

const WAVE = [51, 55, 56, 57, 58, 59];

test('the butler and wave 2b migrations are each shipped once and rerun cleanly over live data', () => {
  const versions = listMigrations().map((m) => m.version);
  for (const v of WAVE) assert.equal(versions.filter((x) => x === v).length, 1, `migration ${v} ships once`);

  const dir = mkdtempSync(path.join(tmpdir(), 'w2b-'));
  try {
    const db = openDb(path.join(dir, 'app.db'));
    migrate(db);
    run(db, "INSERT INTO users (id, email, name, created_at) VALUES (1, 'a@example.com', 'A', 0)");
    run(db, "INSERT INTO workspaces (id, name, creator, created_at) VALUES (1, 'W', 1, 0)");
    run(db, "INSERT INTO channels (id, workspace_id, name, creator, created_at) VALUES (1, 1, 'general', 1, 0)");
    run(db, "INSERT INTO incoming_webhooks (id, workspace_id, channel_id, name, token_hash, created_at) VALUES (1, 1, 1, 'Deploy bot', 'h1', 0)");
    run(db, "INSERT INTO import_jobs (id, workspace_id, source, status, created_at) VALUES (7, 1, 'twist', 'done', 0)");

    const snapshot = () => ({
      users: one<{ n: number }>(db, 'SELECT count(*) AS n FROM users')!.n,
      hookUser: one<{ user_id: number | null }>(db, 'SELECT user_id FROM incoming_webhooks WHERE id = 1')!.user_id,
      jobs: all<{ id: number; kind: string }>(db, 'SELECT id, kind FROM jobs ORDER BY id'),
      trigger: one<{ sql: string }>(db, "SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'threads_version'")!.sql.includes('parts'),
      tables: all<{ name: string }>(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('shortcuts', 'interactions', 'budget_usage', 'butler_plan_nonces', 'jobs') ORDER BY name").map((r) => r.name),
    });

    const runs: ReturnType<typeof snapshot>[] = [];
    for (let i = 0; i < 2; i++) {
      setSetting(db, 'schema_version', '50');
      const { applied } = migrate(db);
      for (const v of WAVE) assert.ok(applied.includes(v), `rerun ${i + 1} applied ${v}`);
      runs.push(snapshot());
    }
    assert.equal(runs[0]!.jobs.length, 1, 'the import job moved across once');
    assert.equal(runs[0]!.jobs[0]!.kind, 'import.twist');
    assert.ok(runs[0]!.hookUser, 'the webhook got its own integration user');
    assert.equal(runs[0]!.trigger, true, 'the thread version trigger covers parts');
    assert.deepEqual(runs[0]!.tables, ['budget_usage', 'butler_plan_nonces', 'interactions', 'jobs', 'shortcuts']);
    assert.deepEqual(runs[1], runs[0], 'a second rerun changes nothing');
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
