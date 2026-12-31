import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

export type DB = DatabaseSync;
export type Param = SQLInputValue;

export function openDb(file: string): DB {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = NORMAL');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA busy_timeout = 5000');
  // What's deleted or overwritten is zeroed in the file, not left on a free page.
  db.exec('PRAGMA secure_delete = ON');
  return db;
}

export function now(): number {
  return Math.floor(Date.now() / 1000);
}

const cache = new WeakMap<DB, Map<string, ReturnType<DB['prepare']>>>();

function stmt(db: DB, sql: string) {
  let m = cache.get(db);
  if (!m) cache.set(db, (m = new Map()));
  let s = m.get(sql);
  if (!s) m.set(sql, (s = db.prepare(sql)));
  return s;
}

// node:sqlite keeps the column names a statement had when it was prepared, so a cached
// `SELECT *` read after ALTER TABLE ADD COLUMN names its values wrongly. Migrations drop the cache.
export function forgetStatements(db: DB): void {
  cache.delete(db);
}

export function one<T>(db: DB, sql: string, ...params: Param[]): T | undefined {
  return stmt(db, sql).get(...params) as T | undefined;
}

export function all<T>(db: DB, sql: string, ...params: Param[]): T[] {
  return stmt(db, sql).all(...params) as T[];
}

export function run(db: DB, sql: string, ...params: Param[]) {
  return stmt(db, sql).run(...params);
}

// Waiters for the outermost open transaction, settled true on COMMIT and false on ROLLBACK.
const outcomes = new WeakMap<DB, ((ok: boolean) => void)[]>();

function settle(db: DB, ok: boolean): void {
  const waiters = outcomes.get(db);
  if (!waiters) return;
  outcomes.delete(db);
  for (const w of waiters) w(ok);
}

// Outbound I/O (push, webhooks) waits on this: true once the current write has committed, false if
// it rolled back, and true at once outside a transaction.
export function committed(db: DB): Promise<boolean> {
  if (!db.isTransaction) return Promise.resolve(true);
  let waiters = outcomes.get(db);
  if (!waiters) outcomes.set(db, (waiters = []));
  return new Promise((resolve) => waiters.push(resolve));
}

export function tx<T>(db: DB, fn: () => T): T {
  if (db.isTransaction) return fn();
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    if (result instanceof Promise) throw new Error('tx callback must be synchronous');
    db.exec('COMMIT');
    settle(db, true);
    return result;
  } catch (err) {
    if (db.isTransaction) db.exec('ROLLBACK');
    settle(db, false);
    throw err;
  }
}

const ID_TABLES = new Set([
  'users', 'api_tokens', 'workspaces', 'invites', 'groups', 'channels', 'threads', 'comments',
  'conversations', 'conversation_messages', 'mentions', 'incoming_webhooks', 'outgoing_webhooks',
  'push_subscriptions', 'import_jobs',
]);

// An id from elsewhere is taken only up to here, far above any of Twist's and far below the highest whole
// number JavaScript holds exactly, so one absurd number in an export can't use up the ids there are.
const MAX_OUTSIDE_ID = 2 ** 40;

// The highest id a row of this table has or had: migration 132 keeps the highest of the deleted ones.
export function highestId(db: DB, table: string): number {
  return one<{ id: number }>(db,
    `SELECT max(coalesce((SELECT max(id) FROM ${table}), 0), highest_deleted) AS id FROM id_marks WHERE table_name = ?`, table)!.id;
}

// Whether an id from elsewhere can be a new row's. One below a deleted row's may have been used too.
export function isUnusedId(db: DB, table: string, id: number): boolean {
  return Number.isSafeInteger(id) && id > 0 && id <= MAX_OUTSIDE_ID
    && !one(db, `SELECT 1 FROM ${table} WHERE id = ? UNION ALL SELECT 1 FROM id_marks WHERE table_name = ? AND highest_deleted >= ?`, id, table, id);
}

// An id no row of the table has or had. preferred, an id from elsewhere, is used if it's one of those.
export function nextId(db: DB, table: string, preferred?: number): number {
  if (!ID_TABLES.has(table)) throw new Error(`nextId: unknown table ${table}`);
  if (!db.isTransaction) throw new Error('nextId must run inside a write transaction');
  return preferred !== undefined && isUnusedId(db, table, preferred) ? preferred : highestId(db, table) + 1;
}

export function getSetting(db: DB, key: string): string | null {
  return one<{ value: string | null }>(db, 'SELECT value FROM settings WHERE key = ?', key)?.value ?? null;
}

export function setSetting(db: DB, key: string, value: string): void {
  run(db, 'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, value);
}

export function jsonParse<T>(value: string | null | undefined, fallback: T): T {
  if (value == null || value === '') return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}
