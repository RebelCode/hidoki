import { existsSync, statfsSync, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const mb = (n: number) => Math.ceil(n / 1048576);

// Rewrites the database file without the space deleted rows left behind, which in a database from
// before openDb set secure_delete still holds their text. VACUUM blocks every write while it runs, so
// this wants the database to itself. A run cut short leaves the file as it was.
export function compactDatabase(file: string, dataDir: string): { before: number; after: number; ms: number } {
  if (!existsSync(file)) throw new Error(`No database in ${dataDir}`);
  // Leaving WAL first writes the log into the file, which can grow by as much.
  const before = statSync(file).size + (statSync(file + '-wal', { throwIfNoEntry: false })?.size ?? 0);
  // One copy in a temporary file and one of the pages it replaces, so a cut can be undone.
  const disk = statfsSync(dataDir);
  const free = disk.bavail * disk.bsize;
  if (free < before * 2.2) throw new Error(`Compacting needs ${mb(before * 2.2)} MB free in ${dataDir}; there are ${mb(free)} MB`);
  // The temporary copy holds everything the database does, so it stays on the data disk too.
  process.env.SQLITE_TMPDIR = dataDir;
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA secure_delete = ON');
    try {
      // Leaving WAL needs every other connection closed, an idle one too. openDb turns it back on.
      db.exec('PRAGMA journal_mode = DELETE');
    } catch (err) {
      if (!/locked|busy/i.test((err as Error).message)) throw err;
      throw new Error('The database is in use. Stop the server first, then run this again');
    }
    const started = performance.now();
    db.exec('VACUUM');
    const ms = Math.round(performance.now() - started);
    db.exec('PRAGMA journal_mode = WAL');
    return { before, after: statSync(file).size, ms };
  } finally {
    db.close();
  }
}
