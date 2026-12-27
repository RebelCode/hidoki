import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { hashPassword } from '../../auth/crypto.ts';
import { all, one, openDb, run, tx, type DB } from '../../db/db.ts';
import { migrate } from '../../db/migrate.ts';
import { insertUser } from '../../services/users.ts';
import { createWorkspace } from '../../services/workspaces.ts';
import { loadTwistDump } from './load.ts';
import { sampleDump, writeDump } from './testdump.ts';

let db: DB;
let root: string;
let dataDir: string;
const load = (dump: ReturnType<typeof sampleDump>, extra: Record<string, unknown> = {}) => {
  const dumpDir = mkdtempSync(path.join(root, 'dump-'));
  writeDump(dumpDir, dump);
  return loadTwistDump(db, { dumpDir, dataDir, publicUrl: 'https://chat.example.com', ...extra } as any) as Promise<any>;
};
const mapped = (ws: number, src: number) =>
  one<{ local_id: number }>(db, "SELECT local_id FROM import_id_map WHERE kind = 'user' AND workspace_id = ? AND source_id = ?", ws, src)!.local_id;
const memberships = (userId: number) => all<{ workspace_id: number }>(db, 'SELECT workspace_id FROM workspace_users WHERE user_id = ? ORDER BY workspace_id', userId).map((r) => r.workspace_id);

beforeEach(() => {
  db = openDb(':memory:');
  migrate(db);
  root = mkdtempSync(path.join(tmpdir(), 'twist-pending-'));
  dataDir = path.join(root, 'data');
});
afterEach(() => {
  db.close();
  rmSync(root, { recursive: true, force: true });
});

async function tenantB() {
  const owner = tx(db, () => insertUser(db, { email: 'owner@corp-b.example', name: 'B Owner', passwordHash: null }));
  run(db, 'UPDATE users SET password_hash = ? WHERE id = ?', await hashPassword('their own password'), owner);
  const ws = createWorkspace(db, 'Corp B', owner);
  return { owner, ws };
}

test("an import doesn't capture another workspace's pending user", async () => {
  const b = await tenantB();
  const victim = tx(db, () => insertUser(db, { email: 'bob@example.com', name: 'Bob at B', passwordHash: null, pending: true }));
  run(db, "INSERT INTO workspace_users (workspace_id, user_id, role, joined_at) VALUES (?, ?, 'USER', 0)", b.ws, victim);
  const r = await load(sampleDump());
  assert.notEqual(mapped(r.workspaceId, 502), victim);
  assert.deepEqual(memberships(victim), [b.ws]);
  assert.equal(one<{ name: string }>(db, 'SELECT name FROM users WHERE id = ?', victim)!.name, 'Bob at B');
});

test("a later import doesn't link to a placeholder another tenant's import created", async () => {
  const attacker = sampleDump();
  attacker.users.find((u: any) => u.id === 502)!.name = 'IT Desk: verify at evil.example';
  const a = await load(attacker);
  const poisoned = mapped(a.workspaceId, 502);

  const b = await tenantB();
  const real = sampleDump();
  real.workspace.id = 901;
  real.manifest.sourceWorkspaceId = 901;
  await load(real, { workspaceId: b.ws });
  const bobInB = mapped(b.ws, 502);
  assert.notEqual(bobInB, poisoned);
  assert.equal(one<{ name: string }>(db, 'SELECT name FROM users WHERE id = ?', bobInB)!.name, 'Bob Builder');
  assert.deepEqual(memberships(bobInB), [b.ws]);
});

test("two tenants' email-less Twist users with the same id stay apart", async () => {
  const first = sampleDump();
  first.users.find((u: any) => u.id === 504)!.email = '';
  const a = await load(first);
  const b = await tenantB();
  const second = sampleDump();
  second.workspace.id = 901;
  second.manifest.sourceWorkspaceId = 901;
  second.users.find((u: any) => u.id === 504)!.email = '';
  await load(second, { workspaceId: b.ws });
  assert.notEqual(mapped(b.ws, 504), mapped(a.workspaceId, 504));
});
