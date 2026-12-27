import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { all, one, openDb, run, type DB } from '../db/db.ts';
import { migrate } from '../db/migrate.ts';
import { isClaimable, pendingAccountCounts } from './users.ts';

let dir: string;
beforeEach(() => (dir = mkdtempSync(path.join(tmpdir(), 'hidoki-pending-'))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const dbFile = () => path.join(dir, 'hidoki.db');
const cli = (...a: string[]) => spawnSync(process.execPath, ['server/src/cli.ts', ...a], {
  env: { PATH: process.env.PATH ?? '', HIDOKI_DATA_DIR: dir }, encoding: 'utf8', cwd: path.resolve(import.meta.dirname, '../../..'),
});

// A database as an install has it before migration 110: two people waiting who are current, one who
// left, a bot, someone in no workspace, and a person who claimed their account.
function beforeUpgrade(): DB {
  const db = openDb(dbFile());
  migrate(db);
  for (const c of all<{ name: string }>(db, 'PRAGMA table_info(workspace_users)')) {
    if (c.name === 'twist_status' || c.name === 'removed_here') db.exec('ALTER TABLE workspace_users DROP COLUMN ' + c.name);
  }
  run(db, 'DELETE FROM schema_migrations WHERE version = 110');
  run(db, "INSERT INTO workspaces (id, name, created_at) VALUES (1, 'Acme', 0)");
  const add = (id: number, pending: number, removed: number | null, bot = 0) => {
    run(db, 'INSERT INTO users (id, email, claim_email, claim_legacy, name, pending, bot, password_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)',
      id, pending ? `twist-user-${id}-w1@import.invalid` : `p${id}@example.com`, pending ? `p${id}@example.com` : null, pending, 'P' + id, pending, bot, pending ? null : 'hash');
    if (removed !== null) run(db, "INSERT INTO workspace_users (workspace_id, user_id, role, joined_at, removed) VALUES (1, ?, 'USER', 0, ?)", id, removed);
  };
  add(10, 1, 0);
  add(11, 1, 0);
  add(12, 1, 1);
  add(13, 1, 0, 1);
  add(14, 1, null);
  add(15, 0, 0);
  return db;
}
const EXPECTED = { current: 0, removed: 1, unknown: 3, bots: 1 };

test("migration 110 leaves waiting people unconfirmed until an import or sync says, and claimed accounts alone", () => {
  const db = beforeUpgrade();
  const claimed = one(db, 'SELECT * FROM users WHERE id = 15');
  assert.deepEqual(pendingAccountCounts(db), EXPECTED, 'the counts before the upgrade');
  assert.deepEqual(migrate(db).applied, [110]);
  assert.deepEqual(pendingAccountCounts(db), EXPECTED, 'and after it');
  assert.deepEqual([10, 11, 12, 13, 14, 15].map((id) => isClaimable(db, id)), [false, false, false, false, false, false]);
  assert.deepEqual([10, 12].map((id) => one<any>(db, 'SELECT removed_here AS h FROM workspace_users WHERE user_id = ?', id).h), [0, 1], 'who removed someone earlier is unknown, so that stands');
  assert.deepEqual(one(db, 'SELECT * FROM users WHERE id = 15'), claimed);
  assert.equal(one<{ s: string | null }>(db, 'SELECT twist_status AS s FROM workspace_users WHERE user_id = 15')!.s, null);
  run(db, 'DELETE FROM schema_migrations WHERE version = 110');
  assert.deepEqual(migrate(db).applied, [110], 'it can run twice');
  db.close();
});

test('pending-accounts prints the counts and writes nothing, not even a migration', () => {
  beforeUpgrade().close();
  const hash = () => createHash('sha256').update(readFileSync(dbFile())).digest('hex');
  const before = hash();
  const res = cli('pending-accounts');
  assert.equal(res.status, 0, res.stderr);
  assert.deepEqual([...res.stdout.matchAll(/^(\w+)\s+(\d+)/gm)].map((m) => [m[1], Number(m[2])]), Object.entries(EXPECTED));
  assert.ok(!res.stdout.includes('@'), 'no addresses');
  assert.equal(hash(), before);
});

test('the operator commands leave a former member alone, and a claim by create-admin is audited', () => {
  const old = beforeUpgrade();
  migrate(old);
  old.close();
  const waiting = cli('create-admin', '--email', 'twist-user-10-w1@import.invalid', '--name', 'Ten');
  assert.equal(waiting.status, 1);
  assert.match(waiting.stderr, /import again/);
  const confirmed = openDb(dbFile());
  run(confirmed, "UPDATE workspace_users SET twist_status = 'current' WHERE user_id = 10");
  confirmed.close();
  const former = 'twist-user-12-w1@import.invalid';
  for (const args of [
    ['reset-password', 'p12@example.com'], ['reset-password', former], ['create-admin', '--email', former, '--name', 'X'],
    ['create-token', '--email', former, '--name', 'k', '--scopes', 'threads:read'],
  ]) assert.equal(cli(...args).status, 1, args.join(' '));
  assert.equal(cli('create-admin', '--email', 'p12@example.com', '--name', 'New').status, 0);
  assert.equal(cli('create-admin', '--email', 'p10@example.com', '--name', 'Ten').status, 0);
  const db = openDb(dbFile());
  assert.deepEqual({ ...one<any>(db, 'SELECT pending, password_hash FROM users WHERE id = 12') }, { pending: 1, password_hash: null });
  assert.notEqual(one<{ id: number }>(db, "SELECT id FROM users WHERE email = 'p12@example.com'")!.id, 12);
  assert.equal(one<{ id: number }>(db, "SELECT id FROM users WHERE email = 'p10@example.com'")!.id, 10);
  assert.deepEqual(all<any>(db, 'SELECT workspace_id, operation_id, target_id, detail FROM audit_log').map((r) => ({ ...r })),
    [{ workspace_id: 1, operation_id: 'createAdmin', target_id: 10, detail: '{"importedAccount":10,"claimed":true}' }]);
  db.close();
});
