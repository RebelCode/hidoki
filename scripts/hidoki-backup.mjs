import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, createReadStream, existsSync, linkSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { LEGACY_DB_FILE } from '../server/src/legacy.ts';

const DB = 'hidoki.db';

// The database in a data or backup directory: hidoki.db, else one under the pre-rename name.
function dbIn(dir) {
  const current = path.join(dir, DB);
  const legacy = path.join(dir, LEGACY_DB_FILE);
  return !existsSync(current) && existsSync(legacy) ? legacy : current;
}

const REQUIRED_TABLES = ['settings', 'users', 'workspaces', 'channels', 'threads', 'comments', 'files'];

async function latestVersion() {
  const { listMigrations } = await import('../server/src/db/migrate.ts');
  return Math.max(1, ...listMigrations().map((m) => m.version));
}

function sha256(file) {
  return new Promise((resolve, reject) => {
    const h = createHash('sha256');
    createReadStream(file).on('data', (d) => h.update(d)).on('error', reject).on('end', () => resolve(h.digest('hex')));
  });
}

function inspect(dbFile) {
  if (!existsSync(dbFile)) throw new Error(`${dbFile} does not exist`);
  const db = new DatabaseSync(dbFile, { readOnly: true });
  try {
    const integrity = db.prepare('PRAGMA integrity_check').get().integrity_check;
    if (integrity !== 'ok') throw new Error(`database failed its integrity check: ${integrity}`);
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name));
    const missing = REQUIRED_TABLES.filter((t) => !tables.has(t));
    if (missing.length) throw new Error(`not a Hidoki database, missing tables: ${missing.join(', ')}`);
    const version = Number(db.prepare("SELECT value FROM settings WHERE key = 'schema_version'").get()?.value ?? 0);
    if (version < 1) throw new Error('database has no schema version');
    return { version, files: db.prepare('SELECT id, path, size, sha256 FROM files').all() };
  } finally {
    db.close();
  }
}

function resolveInside(base, rel) {
  const abs = path.resolve(base, rel);
  if (!abs.startsWith(path.resolve(base) + path.sep)) throw new Error(`file path escapes the data directory: ${rel}`);
  return abs;
}

async function checkFiles(base, rows) {
  const problems = [];
  for (const row of rows) {
    const abs = resolveInside(base, row.path);
    if (!existsSync(abs)) {
      problems.push(`missing: ${row.path}`);
      continue;
    }
    if (statSync(abs).size !== Number(row.size)) problems.push(`size mismatch: ${row.path}`);
    else if ((await sha256(abs)) !== row.sha256) problems.push(`hash mismatch: ${row.path}`);
  }
  if (problems.length) throw new Error(`${problems.length} attachment problem(s): ${problems.slice(0, 5).join('; ')}`);
}

export async function verify(dir) {
  const { version, files } = inspect(dbIn(dir));
  const latest = await latestVersion();
  if (version > latest) throw new Error(`backup has schema version ${version}, this build only knows ${latest}`);
  await checkFiles(dir, files);
  return { version, files: files.length };
}

// afterCopy lets a test change the live data between the database copy and the files.
export async function snapshot(dataDir, outDir, { afterCopy } = {}) {
  const source = dbIn(dataDir);
  if (!existsSync(source)) throw new Error(`${source} does not exist; refusing to create an empty backup`);
  mkdirSync(outDir, { recursive: true, mode: 0o700 });
  chmodSync(outDir, 0o700);
  const target = path.join(outDir, DB);
  const db = new DatabaseSync(source);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    await backup(db, target);
  } finally {
    db.close();
  }
  const copy = new DatabaseSync(target);
  copy.exec('PRAGMA journal_mode = DELETE');
  copy.close();
  chmodSync(target, 0o600);
  await afterCopy?.();
  const { files } = inspect(target);
  for (const row of files) {
    const from = resolveInside(dataDir, row.path);
    if (!existsSync(from)) {
      // The server erased this file after the database was copied: the backup leaves it out too.
      if (inspect(source).files.some((f) => f.id === row.id)) throw new Error(`missing: ${row.path}`);
      const pruned = new DatabaseSync(target);
      pruned.prepare('DELETE FROM files WHERE id = ?').run(row.id);
      pruned.close();
      continue;
    }
    const to = resolveInside(outDir, row.path);
    mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 });
    // Stored files never change after upload, so a hard link is a full copy that costs no space.
    // Across filesystems, or where links aren't allowed, copy instead.
    try {
      linkSync(from, to);
    } catch {
      copyFileSync(from, to);
      chmodSync(to, 0o600);
    }
  }
  mkdirSync(path.join(outDir, 'files'), { recursive: true, mode: 0o700 });
  const result = await verify(outDir);
  writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify({ createdAt: Math.floor(Date.now() / 1000), ...result }) + '\n', { mode: 0o600 });
  return result;
}

if (import.meta.main) {
  const [cmd, a, b] = process.argv.slice(2);
  try {
    const result = cmd === 'snapshot' && a && b ? await snapshot(a, b) : cmd === 'verify' && a ? await verify(a) : null;
    if (!result) throw new Error('usage: hidoki-backup.mjs snapshot <data-dir> <out-dir> | verify <backup-dir>');
    console.error(`ok: schema ${result.version}, ${result.files} attachment(s)`);
  } catch (err) {
    console.error(`error: ${err.message}`);
    process.exit(1);
  }
}
