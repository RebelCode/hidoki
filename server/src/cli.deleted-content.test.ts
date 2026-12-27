import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { now, one, openDb, run } from './db/db.ts';
import { migrate } from './db/migrate.ts';

const cli = (dataDir: string) => spawnSync(process.execPath, ['--no-warnings', path.join(import.meta.dirname, 'cli.ts'), 'deleted-content'], {
  encoding: 'utf8', env: { PATH: process.env.PATH, HIDOKI_DATA_DIR: dataDir, HIDOKI_ERASE_DELETED_AFTER_DAYS: '10' },
});

test('deleted-content prints counts and dates, never text, and leaves the database as it was', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'deleted-content-'));
  try {
    const file = path.join(dir, 'hidoki.db');
    const db = openDb(file);
    migrate(db);
    db.exec("INSERT INTO workspaces (id, name, created_at) VALUES (1, 'W', 0); INSERT INTO channels (id, workspace_id, name, created_at) VALUES (1, 1, 'C', 0)");
    const at = now();
    for (const [id, age] of [[1, 12], [2, 3], [3, 3]] as const) {
      run(db, "INSERT INTO threads (id, workspace_id, channel_id, title, content, posted_at, last_updated_at, deleted, erase_from) VALUES (?, 1, 1, 'private title', 'x', 0, 0, 1, ?)", id, at - age * 86400);
    }
    // As the erase job last saw the clock.
    run(db, 'INSERT INTO settings (key, value) VALUES (?, ?)', 'erase_clock', JSON.stringify({ at, clock: at }));
    db.close();
    const hash = () => createHash('sha256').update(readFileSync(file)).digest('hex');
    const before = hash();
    const r = cli(dir);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /erased 10 days after deletion/);
    assert.match(r.stdout, /^now +1 +0 +0 +0$/m);
    assert.match(r.stdout, new RegExp(`^${new Date((at + 7 * 86400) * 1000).toISOString().slice(0, 10)} +2 +0 +0 +0$`, 'm'));
    assert.match(r.stdout, /^Total due +3 +0 +0 +0$/m);
    assert.doesNotMatch(r.stdout, /private title/);
    assert.equal(hash(), before);

    // A database from before this version is reported on only once the server has upgraded it.
    const old = openDb(file);
    run(old, "UPDATE settings SET value = '106' WHERE key = 'schema_version'");
    old.close();
    const early = cli(dir);
    assert.equal(early.status, 1);
    assert.match(early.stderr, /Start the server on this version first/);
    const check = openDb(file);
    assert.equal(one<any>(check, "SELECT value FROM settings WHERE key = 'schema_version'").value, '106', 'it migrated nothing');
    check.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('deleted-content creates nothing where there is no database', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'deleted-content-'));
  const r = cli(dir);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /No database/);
  assert.deepEqual(readdirSync(dir), []);
  rmSync(dir, { recursive: true, force: true });
});
