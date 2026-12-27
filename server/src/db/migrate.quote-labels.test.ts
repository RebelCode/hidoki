import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { localHash } from '../sync/twist/hash.ts';
import { all, openDb, run } from './db.ts';
import { migrate } from './migrate.ts';
import { codeMigrations } from './migrations/code.ts';

const GLUED = '> Mark Zahra via Hidoki: > @Mark Z. Check this out.\n>\n> @Omid A the idea is there.\n\nreply';
const CLEAN = '> @Mark Z. Check this out.\n>\n> @Omid A the idea is there.\n\nreply';
const KEEP = '> we shipped it via Hidoki: and then moved on to something else entirely\nreply';

test('migration 89 removes the sender label from stored quote lines and leaves the rest', () => {
  assert.deepEqual(codeMigrations.filter((m) => m.name === 'twist_quote_labels').map((m) => m.version), [89]);
  const dir = mkdtempSync(path.join(tmpdir(), 'qlabels-'));
  try {
    const db = openDb(path.join(dir, 'app.db'));
    migrate(db);
    run(db, 'DELETE FROM schema_migrations WHERE version = 89');
    run(db, "UPDATE settings SET value = '88' WHERE key = 'schema_version'");
    db.exec("INSERT INTO workspaces (id, name, created_at) VALUES (1, 'W', 0)");
    db.exec("INSERT INTO users (id, email, name, created_at) VALUES (1, 'a@example.com', 'Mark Zahra', 0)");
    db.exec("INSERT INTO workspace_users (workspace_id, user_id, role, joined_at) VALUES (1, 1, 'ADMIN', 0)");
    db.exec("INSERT INTO channels (id, workspace_id, name, created_at) VALUES (1, 1, 'c', 0)");
    db.exec("INSERT INTO threads (id, workspace_id, channel_id, creator, title, content, posted_at, last_updated_at) VALUES (1, 1, 1, 1, 't', 'x', 0, 0)");
    const ins = (id: number, content: string) => run(db,
      'INSERT INTO comments (id, workspace_id, channel_id, thread_id, creator, content, posted_at, obj_index) VALUES (?, 1, 1, 1, 1, ?, 0, ?)', id, content, id);
    ins(1, GLUED);
    ins(2, KEEP);
    ins(3, 'Mark Zahra via Hidoki: not a quote');
    ins(4, GLUED);
    const before = localHash({ content: GLUED, attachments: '[]', deleted: 0 });
    run(db, "INSERT INTO import_id_map (source, workspace_id, kind, source_id, local_id, local_hash) VALUES ('twist', 1, 'comment', 10, 1, ?)", before);

    const r = migrate(db);
    assert.ok(r.applied.includes(89));
    const rows = Object.fromEntries(all<{ id: number; content: string }>(db, 'SELECT id, content FROM comments').map((c) => [c.id, c.content]));
    assert.equal(rows[1], CLEAN);
    assert.equal(rows[2], KEEP, 'control: mid-sentence mention stays');
    assert.equal(rows[3], 'Mark Zahra via Hidoki: not a quote', 'control: non-quote text stays');
    assert.equal(rows[4], GLUED, 'a post that never came from Twist is left as written');
    const h = all<{ local_hash: string }>(db, "SELECT local_hash FROM import_id_map WHERE local_id = 1")[0]!.local_hash;
    assert.equal(h, localHash({ content: CLEAN, attachments: '[]', deleted: 0 }), 'baseline follows the cleaned text');
    assert.deepEqual(migrate(db).applied, []);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
