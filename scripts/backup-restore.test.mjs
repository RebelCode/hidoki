import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { openDb } from '../server/src/db/db.ts';
import { migrate } from '../server/src/db/migrate.ts';
import { snapshot, verify } from './hidoki-backup.mjs';

const scripts = process.env.SCRIPTS_DIR ?? import.meta.dirname;
const tmp = () => mkdtempSync(path.join(tmpdir(), 'hidoki-scripts-'));

function makeData(dir, { stray = false, db: name = 'hidoki.db' } = {}) {
  mkdirSync(path.join(dir, 'files', 'ab'), { recursive: true });
  const db = openDb(path.join(dir, name));
  migrate(db);
  const body = Buffer.from('attachment body');
  writeFileSync(path.join(dir, 'files', 'ab', 'abc'), body);
  db.prepare("INSERT INTO files (id, file_name, mime, size, sha256, created_at, path) VALUES ('abc', 'a.txt', 'text/plain', ?, ?, 1, 'files/ab/abc')")
    .run(body.length, createHash('sha256').update(body).digest('hex'));
  db.close();
  if (stray) writeFileSync(path.join(dir, 'files', 'ab', 'stray'), 'not in the database');
}

function sh(script, args, env, opts = {}) {
  const r = spawnSync('bash', [path.join(scripts, script), ...args], { encoding: 'utf8', env: { ...process.env, ...env }, ...opts });
  return { code: r.status, out: r.stdout.trim(), err: r.stderr };
}

test('backup of a directory without a database fails and leaves nothing behind', () => {
  const data = tmp();
  const dest = tmp();
  const r = sh('backup.sh', [dest], { HIDOKI_DATA_DIR: data });
  assert.notEqual(r.code, 0);
  assert.equal(existsSync(path.join(data, 'hidoki.db')), false);
  assert.deepEqual(readdirSync(dest), []);
});

test('backups are private, unique, and hold only files the database references', () => {
  const data = tmp();
  makeData(data, { stray: true });
  const dest = tmp();
  const a = sh('backup.sh', [dest], { HIDOKI_DATA_DIR: data });
  const b = sh('backup.sh', [dest], { HIDOKI_DATA_DIR: data });
  assert.equal(a.code, 0, a.err);
  assert.equal(b.code, 0, b.err);
  assert.notEqual(a.out, b.out);
  const dir = a.out.split('\n').pop();
  assert.equal(statSync(dir).mode & 0o077, 0);
  assert.equal(statSync(path.join(dir, 'hidoki.db')).mode & 0o077, 0);
  assert.equal(existsSync(path.join(dir, 'files', 'ab', 'abc')), true);
  assert.equal(existsSync(path.join(dir, 'files', 'ab', 'stray')), false);
});

test('a backup hard-links attachments instead of copying them, and keeps them when the live file is deleted', () => {
  const data = tmp();
  makeData(data);
  const dest = tmp();
  const r = sh('backup.sh', [dest], { HIDOKI_DATA_DIR: data });
  assert.equal(r.code, 0, r.err);
  const dir = r.out.split('\n').pop();
  const live = path.join(data, 'files', 'ab', 'abc');
  const kept = path.join(dir, 'files', 'ab', 'abc');
  assert.equal(statSync(kept).ino, statSync(live).ino);
  rmSync(live);
  assert.equal(readFileSync(kept, 'utf8'), 'attachment body');
});

test('a file the server erases while a backup runs is left out; one that is only missing still fails it', async () => {
  const data = tmp();
  makeData(data);
  const live = path.join(data, 'files', 'ab', 'abc');
  const erase = () => {
    const db = openDb(path.join(data, 'hidoki.db'));
    db.exec("DELETE FROM files WHERE id = 'abc'");
    db.close();
    rmSync(live);
  };
  const out = path.join(tmp(), 'b');
  assert.equal((await snapshot(data, out, { afterCopy: erase })).files, 0);
  assert.equal((await verify(out)).files, 0);
  const other = tmp();
  makeData(other);
  await assert.rejects(snapshot(other, path.join(tmp(), 'b'), { afterCopy: () => rmSync(path.join(other, 'files', 'ab', 'abc')) }), /missing/);
});

test('backup fails when an attachment no longer matches its recorded hash', () => {
  const data = tmp();
  makeData(data);
  writeFileSync(path.join(data, 'files', 'ab', 'abc'), 'tampered body!!');
  const dest = tmp();
  const r = sh('backup.sh', [dest], { HIDOKI_DATA_DIR: data });
  assert.notEqual(r.code, 0);
  assert.deepEqual(readdirSync(dest), []);
});

test('restore rejects a truncated database and leaves live data alone', () => {
  const data = tmp();
  makeData(data);
  const dest = tmp();
  const dir = sh('backup.sh', [dest], { HIDOKI_DATA_DIR: data }).out.split('\n').pop();
  truncateSync(path.join(dir, 'hidoki.db'), 4096);
  const before = readFileSync(path.join(data, 'hidoki.db'));
  const r = sh('restore.sh', [dir], { HIDOKI_DATA_DIR: data });
  assert.notEqual(r.code, 0);
  assert.deepEqual(readFileSync(path.join(data, 'hidoki.db')), before);
  assert.equal(existsSync(path.join(data, 'files', 'ab', 'abc')), true);
});

test('restore refuses a backup that overlaps the live data directory', () => {
  const data = tmp();
  makeData(data);
  const r = sh('restore.sh', [data], { HIDOKI_DATA_DIR: data });
  assert.notEqual(r.code, 0);
  assert.equal(existsSync(path.join(data, 'hidoki.db')), true);
  assert.equal(existsSync(path.join(data, 'files', 'ab', 'abc')), true);
});

test('restore swaps data in and keeps the previous data, with relative paths containing spaces', () => {
  const data = tmp();
  makeData(data);
  const dest = path.join(tmp(), 'My Backups');
  const dir = sh('backup.sh', [dest], { HIDOKI_DATA_DIR: data }).out.split('\n').pop();
  const live = tmp();
  makeData(live);
  writeFileSync(path.join(live, 'files', 'ab', 'newer'), 'newer');
  const rel = path.relative(process.cwd(), dir);
  const r = sh('restore.sh', [rel], { HIDOKI_DATA_DIR: live });
  assert.equal(r.code, 0, r.err);
  assert.equal(existsSync(path.join(live, 'files', 'ab', 'newer')), false);
  const previous = readdirSync(live).find((n) => n.startsWith('.previous-'));
  assert.ok(previous);
  assert.equal(existsSync(path.join(live, previous, 'files', 'ab', 'newer')), true);
  execFileSync('node', [path.join(scripts, 'hidoki-backup.mjs'), 'verify', live]);
});

const stamp = (d) => {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
};

function liveWithBackup() {
  const data = tmp();
  makeData(data);
  const dir = sh('backup.sh', [path.join(tmp(), 'b')], { HIDOKI_DATA_DIR: data }).out.split('\n').pop();
  const live = tmp();
  makeData(live);
  writeFileSync(path.join(live, 'files', 'ab', 'newer'), 'newer');
  return { dir, live, db: readFileSync(path.join(live, 'hidoki.db')) };
}

const leftovers = (live) => readdirSync(live).filter((n) => n.startsWith('.restore-') || n.startsWith('.previous-'));

test('restore leaves a previous run\'s .previous directory alone and still swaps', () => {
  const { dir, live } = liveWithBackup();
  const old = [];
  for (let s = 0; s < 15; s++) old.push(`.previous-${stamp(new Date(Date.now() + s * 1000))}`);
  for (const name of old) mkdirSync(path.join(live, name));
  writeFileSync(path.join(live, old[0], 'kept'), 'from an earlier restore');
  const r = sh('restore.sh', [dir], { HIDOKI_DATA_DIR: live });
  assert.equal(r.code, 0, r.err);
  execFileSync('node', [path.join(scripts, 'hidoki-backup.mjs'), 'verify', live]);
  assert.equal(existsSync(path.join(live, 'files', 'ab', 'abc')), true);
  assert.equal(existsSync(path.join(live, 'files', 'ab', 'newer')), false);
  for (const name of old) assert.equal(existsSync(path.join(live, name)), true, name);
  assert.equal(readFileSync(path.join(live, old[0], 'kept'), 'utf8'), 'from an earlier restore');
  const mine = leftovers(live).filter((n) => !old.includes(n));
  assert.equal(mine.length, 1, mine.join(', '));
  assert.equal(existsSync(path.join(live, mine[0], 'files', 'ab', 'newer')), true);
});

test('a restore that fails after the swap undoes exactly its own moves', () => {
  const { dir, live, db } = liveWithBackup();
  const shim = tmp();
  writeFileSync(path.join(shim, 'node'), `#!/bin/sh\nif [ "$2" = verify ] && [ "$3" = "$FAIL_VERIFY" ]; then echo injected >&2; exit 1; fi\nexec "${process.execPath}" "$@"\n`);
  chmodSync(path.join(shim, 'node'), 0o755);
  const r = sh('restore.sh', [dir], { HIDOKI_DATA_DIR: live, PATH: `${shim}:${process.env.PATH}`, FAIL_VERIFY: realpathSync(live) });
  assert.notEqual(r.code, 0);
  assert.match(r.err, /injected/);
  assert.deepEqual(readFileSync(path.join(live, 'hidoki.db')), db);
  assert.equal(existsSync(path.join(live, 'files', 'ab', 'newer')), true);
  assert.deepEqual(leftovers(live), []);
  assert.equal(existsSync(path.join(live, '.restore.lock')), false);
});

test('a second restore waits for the lock and touches nothing', () => {
  const { dir, live, db } = liveWithBackup();
  mkdirSync(path.join(live, '.restore.lock'));
  const r = sh('restore.sh', [dir], { HIDOKI_DATA_DIR: live });
  assert.notEqual(r.code, 0);
  assert.match(r.err, /another restore is running/);
  assert.deepEqual(readFileSync(path.join(live, 'hidoki.db')), db);
  assert.equal(existsSync(path.join(live, 'files', 'ab', 'newer')), true);
  assert.deepEqual(leftovers(live), []);
  assert.equal(existsSync(path.join(live, '.restore.lock')), true, 'the other run\'s lock stays');
});

function journalShim(mode) {
  const shim = tmp();
  const mv = execFileSync('sh', ['-c', 'command -v mv'], { encoding: 'utf8' }).trim();
  writeFileSync(path.join(shim, 'mv'), `#!/bin/sh\n${mv} "$@" || exit $?\nif [ "$1" = "$DATA/hidoki.db" ]; then chmod ${mode} "$DATA"/.restore-*/moves; fi\n`);
  chmodSync(path.join(shim, 'mv'), 0o755);
  return `${shim}:${process.env.PATH}`;
}

test('a journal write that fails mid-swap is rolled back from what is on disk', () => {
  const { dir, live, db } = liveWithBackup();
  const r = sh('restore.sh', [dir], { HIDOKI_DATA_DIR: live, PATH: journalShim('a-w') });
  assert.notEqual(r.code, 0);
  assert.match(r.err, /the live data is as it was/);
  assert.deepEqual(readFileSync(path.join(live, 'hidoki.db')), db);
  assert.equal(existsSync(path.join(live, 'files', 'ab', 'newer')), true);
  assert.deepEqual(leftovers(live), []);
  assert.equal(existsSync(path.join(live, '.restore.lock')), false);
});

test('a rollback that cannot read its journal keeps the lock and claims nothing', () => {
  const { dir, live, db } = liveWithBackup();
  const r = sh('restore.sh', [dir], { HIDOKI_DATA_DIR: live, PATH: journalShim('000') });
  assert.notEqual(r.code, 0);
  assert.doesNotMatch(r.err, /as it was/);
  assert.match(r.err, /rollback did not finish/);
  assert.equal(existsSync(path.join(live, '.restore.lock')), true);
  const previous = leftovers(live).find((n) => n.startsWith('.previous-'));
  assert.deepEqual(readFileSync(path.join(live, previous, 'hidoki.db')), db);
});

// Compat: installs and backups from before the rename hold filo.db and set FILO_DATA_DIR.
test('a pre-rename data directory (filo.db, FILO_DATA_DIR) backs up as hidoki.db', () => {
  const data = tmp();
  makeData(data, { db: 'filo.db' });
  const r = sh('backup.sh', [tmp()], { FILO_DATA_DIR: data });
  assert.equal(r.code, 0, r.err);
  const dir = r.out.split('\n').pop();
  assert.match(path.basename(dir), /^hidoki-/);
  assert.equal(existsSync(path.join(dir, 'hidoki.db')), true);
  assert.equal(existsSync(path.join(dir, 'filo.db')), false);
  assert.equal(existsSync(path.join(data, 'filo.db')), true, 'the live file is left where it is');
  assert.equal(existsSync(path.join(data, 'hidoki.db')), false);
});

test('a pre-rename backup restores as hidoki.db and moves the live filo.db aside', () => {
  const old = tmp();
  makeData(old, { db: 'filo.db' });
  const backupDir = tmp();
  execFileSync('cp', ['-pR', path.join(old, 'filo.db'), path.join(old, 'files'), backupDir]);
  const live = tmp();
  makeData(live, { db: 'filo.db' });
  const r = sh('restore.sh', [backupDir], { HIDOKI_DATA_DIR: live });
  assert.equal(r.code, 0, r.err);
  assert.equal(existsSync(path.join(live, 'hidoki.db')), true);
  assert.equal(existsSync(path.join(live, 'filo.db')), false, 'no stale filo.db beside the restored hidoki.db');
  const previous = readdirSync(live).find((n) => n.startsWith('.previous-'));
  assert.equal(existsSync(path.join(live, previous, 'filo.db')), true);
  execFileSync('node', [path.join(scripts, 'hidoki-backup.mjs'), 'verify', live]);
});
