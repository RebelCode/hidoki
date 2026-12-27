import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { hashPassword } from '../../auth/crypto.ts';
import { one, openDb, run, tx, type DB, type Param } from '../../db/db.ts';
import { migrate } from '../../db/migrate.ts';
import { insertUser } from '../../services/users.ts';
import { createWorkspace } from '../../services/workspaces.ts';
import { loadTwistDump } from './load.ts';
import { sampleDump, writeDump } from './testdump.ts';

let db: DB;
let root: string;
let dumpDir: string;
let dataDir: string;
const n = (sql: string, ...params: Param[]) => one<{ n: number }>(db, sql, ...params)!.n;
const load = (extra: Record<string, unknown> = {}) =>
  loadTwistDump(db, { dumpDir, dataDir, publicUrl: 'https://chat.example.com', ...extra } as any) as Promise<any>;

beforeEach(() => {
  db = openDb(':memory:');
  migrate(db);
  root = mkdtempSync(path.join(tmpdir(), 'twist-tenancy-'));
  dumpDir = path.join(root, 'dump');
  dataDir = path.join(root, 'data');
  writeDump(dumpDir, sampleDump());
});
afterEach(() => {
  db.close();
  rmSync(root, { recursive: true, force: true });
});

const otherTenant = async (email: string) => {
  const hash = await hashPassword('their own password');
  const id = tx(db, () => insertUser(db, { email, name: 'Someone Else', passwordHash: hash }));
  createWorkspace(db, 'Their company', id);
  return { id, hash };
};

test('an active account from another tenant is never pulled into the import', async () => {
  const bob = await otherTenant('bob@example.com');
  const TABLES = ['channel_members', 'group_members', 'conversation_users', 'thread_participants', 'thread_user_state', 'reactions', 'mentions', 'workspace_users'];
  const footprint = () => TABLES.map((table) => n('SELECT count(*) AS n FROM ' + table + ' WHERE user_id = ?', bob.id));
  const before = footprint();
  const r = await load();
  const mapped = one<{ local_id: number }>(db, "SELECT local_id FROM import_id_map WHERE kind = 'user' AND source_id = 502")!.local_id;
  assert.notEqual(mapped, bob.id);
  const placeholder = one<any>(db, 'SELECT * FROM users WHERE id = ?', mapped);
  assert.deepEqual([placeholder.pending, placeholder.password_hash, placeholder.name], [1, null, 'Bob Builder']);
  assert.notEqual(placeholder.email.toLowerCase(), 'bob@example.com');
  assert.equal(n('SELECT count(*) AS n FROM workspace_users WHERE workspace_id = 900 AND user_id = ?', bob.id), 0);
  assert.deepEqual(footprint(), before);
  assert.deepEqual({ ...one<any>(db, 'SELECT name, password_hash FROM users WHERE id = ?', bob.id) }, { name: 'Someone Else', password_hash: bob.hash });
  assert.equal(r.unlinkedUsers, 1);
  await load();
  assert.equal(one<{ local_id: number }>(db, "SELECT local_id FROM import_id_map WHERE kind = 'user' AND source_id = 502")!.local_id, mapped);
  assert.equal(n('SELECT count(*) AS n FROM workspace_users WHERE user_id = ?', bob.id), 1);
});

test('placeholders and members of the target workspace are reused; operators can opt in to linking', async () => {
  const gina = tx(db, () => insertUser(db, { email: 'gina@example.com', name: 'Gina', passwordHash: null, pending: true }));
  const bob = await otherTenant('bob@example.com');
  const target = createWorkspace(db, 'Target', bob.id);
  const ada = await otherTenant('admin@example.com');
  await load({ workspaceId: target });
  const mapped = (src: number) => one<{ local_id: number }>(db, "SELECT local_id FROM import_id_map WHERE kind = 'user' AND source_id = ?", src)!.local_id;
  assert.equal(mapped(503), gina);
  assert.equal(mapped(502), bob.id);
  assert.notEqual(mapped(501), ada.id);

  rmSync(dumpDir, { recursive: true });
  const d = sampleDump();
  d.workspace.id = 901;
  d.manifest.sourceWorkspaceId = 901;
  writeDump(dumpDir, d);
  const r = await load({ linkExistingUsers: true });
  assert.equal(one<{ local_id: number }>(db, "SELECT local_id FROM import_id_map WHERE kind = 'user' AND source_id = 501 AND workspace_id = ?", r.workspaceId)!.local_id, ada.id);
  assert.equal(r.unlinkedUsers, 0);
});

test('imported files are stored under their workspace directory', async () => {
  await load();
  const paths = (db.prepare('SELECT path FROM files').all() as { path: string }[]).map((r) => r.path);
  assert.ok(paths.length > 0);
  for (const p of paths) assert.match(p, /^files\/900\/[A-Za-z0-9_-]{2}\/tw/);
});
