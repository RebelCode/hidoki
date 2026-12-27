import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs, { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { one, openDb, run, tx } from './db/db.ts';
import { migrate } from './db/migrate.ts';
import { compactDatabase } from './services/compact.ts';

const cli = (dataDir: string) => spawnSync(process.execPath, ['--no-warnings', path.join(import.meta.dirname, 'cli.ts'), 'compact-database'], {
  encoding: 'utf8', env: { PATH: process.env.PATH, HIDOKI_DATA_DIR: dataDir },
});

test('compact-database takes text cleared before secure_delete off the disk, and only with the server stopped', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'compact-'));
  try {
    const file = path.join(dir, 'hidoki.db');
    const db = openDb(file);
    migrate(db);
    db.exec('PRAGMA secure_delete = OFF');
    db.exec("INSERT INTO workspaces (id, name, created_at) VALUES (1, 'W', 0); INSERT INTO channels (id, workspace_id, name, created_at) VALUES (1, 1, 'C', 0)");
    tx(db, () => {
      for (let i = 1; i <= 200; i++) run(db, "INSERT INTO threads (id, workspace_id, channel_id, title, content, posted_at, last_updated_at) VALUES (?, 1, 1, 't', ?, 0, 0)", i, 'dugong '.repeat(i * 10));
    });
    run(db, "UPDATE threads SET content = ''");
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    // Before this process reads the file itself: closing it would drop the lock its connection holds.
    const busy = cli(dir);
    assert.equal(busy.status, 1);
    assert.match(busy.stderr, /Stop the server first/);
    db.close();
    const holds = () => readdirSync(dir).some((name) => readFileSync(path.join(dir, name)).includes('dugong'));
    assert.equal(holds(), true, 'control: the cleared text is still in the file');

    const r = cli(dir);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^Compacted the database in [\d.]+ s: [\d.]+ MB before, [\d.]+ MB now$/m);
    assert.equal(holds(), false);
    const after = openDb(file);
    assert.deepEqual([one<any>(after, 'SELECT count(*) AS n FROM threads').n, one<any>(after, 'PRAGMA integrity_check').integrity_check], [200, 'ok']);
    after.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('compact-database creates nothing where there is no database', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'compact-'));
  const r = cli(dir);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /No database/);
  assert.deepEqual(readdirSync(dir), []);
  rmSync(dir, { recursive: true, force: true });
});

test('the space compact-database asks for takes in the write-ahead log', (ctx) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'compact-'));
  try {
    const db = openDb(path.join(dir, 'live.db'));
    migrate(db);
    db.exec('PRAGMA wal_checkpoint(TRUNCATE); PRAGMA wal_autocheckpoint = 0; CREATE TABLE big (x)');
    run(db, 'INSERT INTO big VALUES (randomblob(20000000))');
    // As a server that was killed leaves it: closing the database would have emptied the log.
    const file = path.join(dir, 'hidoki.db');
    for (const end of ['', '-wal']) copyFileSync(path.join(dir, 'live.db' + end), file + end);
    db.close();
    const [main, log] = [statSync(file).size, statSync(file + '-wal').size];
    assert.ok(log > 20_000_000, 'control: the log holds the new rows');
    let free = main * 2.2 + 1_000_000;
    ctx.mock.method(fs, 'statfsSync', () => ({ bavail: free, bsize: 1 }));
    syncBuiltinESMExports();
    assert.throws(() => compactDatabase(file, dir), /^Error: Compacting needs/);
    free = (main + log) * 2.2 + 1;
    assert.equal(compactDatabase(file, dir).before, main + log);
  } finally {
    ctx.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(dir, { recursive: true, force: true });
  }
});
