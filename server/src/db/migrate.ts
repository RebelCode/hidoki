import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { all, forgetStatements, getSetting, now, one, run, setSetting, tx, type DB } from './db.ts';
import { codeMigrations, type CodeMigration } from './migrations/code.ts';

const SCHEMA_FILE = path.join(import.meta.dirname, 'schema.sql');
const MIGRATIONS_DIR = path.join(import.meta.dirname, 'migrations');

type Migration = { version: number; file?: string; up?: CodeMigration['up'] };

export function listMigrations(dir?: string): Migration[] {
  const sqlDir = dir ?? MIGRATIONS_DIR;
  const sql: Migration[] = existsSync(sqlDir)
    ? readdirSync(sqlDir)
      .map((name) => ({ name, m: /^(\d+)_.*\.sql$/.exec(name) }))
      .filter((x) => x.m)
      .map((x) => ({ version: Number(x.m![1]), file: path.join(sqlDir, x.name) }))
    : [];
  const code: Migration[] = dir === undefined ? codeMigrations.map((m) => ({ version: m.version, up: m.up })) : [];
  const all = [...sql, ...code].sort((a, b) => a.version - b.version);
  for (let i = 1; i < all.length; i++) {
    if (all[i]!.version === all[i - 1]!.version) throw new Error(`Two migrations share version ${all[i]!.version}`);
  }
  return all;
}

// The highest migration number applied. Health compares it with the newest migration shipped.
export function schemaVersion(db: DB): number {
  const hasSettings = one(db, "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'settings'");
  if (!hasSettings) return 0;
  return Number(getSetting(db, 'schema_version') ?? 0);
}

// Which numbers have run. Branches land out of order (0032 after 0040, 0038 after 0043), so a
// migration is applied because its number is missing here, never because it's above the version.
function appliedVersions(db: DB, version: number): Set<number> {
  const existed = !!one(db, "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'");
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)');
  if (!existed) {
    // A database from before this table ran everything up to its version, so backfill all of it.
    for (let v = 1; v <= version; v++) run(db, 'INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (?, ?)', v, now());
  } else {
    // The version is the high-water mark: rewinding it by hand (as the rerun tests do) forgets
    // what's recorded above it, so those migrations run again.
    run(db, 'DELETE FROM schema_migrations WHERE version > ?', version);
  }
  return new Set(all<{ version: number }>(db, 'SELECT version FROM schema_migrations').map((r) => r.version));
}

export function migrate(db: DB, opts: { migrationsDir?: string; dataDir?: string } = {}): { from: number; to: number; applied: number[] } {
  const migrations = listMigrations(opts.migrationsDir);
  const from = schemaVersion(db);
  const applied: number[] = [];
  if (from === 0) {
    tx(db, () => {
      db.exec(readFileSync(SCHEMA_FILE, 'utf8'));
      setSetting(db, 'schema_version', '1');
    });
  }
  const done = tx(db, () => appliedVersions(db, Math.max(from, 1)));
  for (const m of migrations) {
    if (m.version <= 1 || done.has(m.version)) continue;
    tx(db, () => {
      if (m.file) db.exec(readFileSync(m.file, 'utf8'));
      else m.up!(db, { dataDir: opts.dataDir });
      run(db, 'INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)', m.version, now());
      if (m.version > schemaVersion(db)) setSetting(db, 'schema_version', String(m.version));
    });
    // A migration may have changed a table that a cached statement selects * from.
    forgetStatements(db);
    applied.push(m.version);
  }
  return { from, to: schemaVersion(db), applied };
}
