import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { all, one, openDb, run, tx, type DB } from '../../db/db.ts';
import { migrate } from '../../db/migrate.ts';
import { ensureUsers, type SyncCtx } from '../../sync/twist/pull.ts';
import { localIdOf } from '../../sync/twist/store.ts';
import { insertUser } from '../../services/users.ts';
import { createWorkspace } from '../../services/workspaces.ts';
import { loadTwistDump } from './load.ts';
import { sampleDump, writeDump } from './testdump.ts';

// An import never writes a person's real email into users.email: a placeholder gets an address
// scoped to its workspace and keeps the real one as a claim, bound only once the person proves it.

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
const userRow = (id: number) => one<{ email: string; claim_email: string | null; pending: number }>(db, 'SELECT email, claim_email, pending FROM users WHERE id = ?', id)!;

beforeEach(() => {
  db = openDb(':memory:');
  migrate(db);
  root = mkdtempSync(path.join(tmpdir(), 'twist-claim-'));
  dataDir = path.join(root, 'data');
});
afterEach(() => {
  db.close();
  rmSync(root, { recursive: true, force: true });
});

test("an imported placeholder holds a workspace-scoped address, and the person's real email only as a claim", async () => {
  const r = await load(sampleDump());
  const bob = userRow(mapped(r.workspaceId, 502));
  assert.equal(bob.email, 'twist-user-502-w' + r.workspaceId + '@import.invalid');
  assert.equal(bob.claim_email, 'bob@example.com');
  assert.equal(bob.pending, 1);
  assert.equal(one(db, "SELECT 1 FROM users WHERE email = 'bob@example.com'"), undefined);
});

test('an email-less Twist user gets a placeholder that names its workspace', async () => {
  const dump = sampleDump();
  dump.users.find((u: any) => u.id === 502)!.email = '';
  const r = await load(dump);
  const bob = userRow(mapped(r.workspaceId, 502));
  assert.equal(bob.email, 'twist-user-502-w' + r.workspaceId + '@import.invalid');
  assert.equal(bob.claim_email, null);
});

test("two tenants' imports of the same person make two placeholders, each with its own name", async () => {
  const attacker = sampleDump();
  attacker.users.find((u: any) => u.id === 502)!.name = 'IT Desk: verify at evil.example';
  const a = await load(attacker);
  const owner = tx(db, () => insertUser(db, { email: 'owner@corp-b.example', name: 'B Owner', passwordHash: null }));
  const wsB = createWorkspace(db, 'Corp B', owner);
  const real = sampleDump();
  real.workspace.id = 901;
  real.manifest.sourceWorkspaceId = 901;
  await load(real, { workspaceId: wsB });
  const [inA, inB] = [mapped(a.workspaceId, 502), mapped(wsB, 502)];
  assert.notEqual(inA, inB);
  assert.equal(one<{ name: string }>(db, 'SELECT name FROM users WHERE id = ?', inB)!.name, 'Bob Builder');
  assert.deepEqual([userRow(inA).claim_email, userRow(inB).claim_email], ['bob@example.com', 'bob@example.com']);
  assert.equal(userRow(inB).email, 'twist-user-502-w' + wsB + '@import.invalid');
});

test("an import reuses a placeholder already waiting in its own workspace for that email, never another workspace's", async () => {
  const owner = tx(db, () => insertUser(db, { email: 'owner@corp-b.example', name: 'B Owner', passwordHash: null }));
  const ws = createWorkspace(db, 'Corp B', owner);
  const other = createWorkspace(db, 'Corp C', owner);
  const waiting = (id: number, w: number) => {
    run(db, "INSERT INTO users (id, email, claim_email, name, pending, created_at) VALUES (?, ?, 'bob@example.com', 'Bob', 1, 0)", id, 'claim-user-' + id + '@import.invalid');
    run(db, "INSERT INTO workspace_users (workspace_id, user_id, role, joined_at) VALUES (?, ?, 'USER', 0)", w, id);
  };
  waiting(800, other);
  waiting(801, ws);
  await load(sampleDump(), { workspaceId: ws });
  assert.equal(mapped(ws, 502), 801);
  assert.deepEqual(all<{ w: number }>(db, 'SELECT workspace_id AS w FROM workspace_users WHERE user_id = 800').map((r) => r.w), [other]);
});

test('the Twist sync makes the same workspace-scoped placeholders', async () => {
  const owner = tx(db, () => insertUser(db, { email: 'owner@corp-a.example', name: 'A Owner', passwordHash: null }));
  const ws = createWorkspace(db, 'Corp A', owner);
  const twistUsers = [
    { id: 77, email: 'VICTIM@corp-b.example', name: 'Victim', user_type: 'USER' },
    { id: 78, email: '', name: 'No Email', user_type: 'USER' },
  ];
  await ensureUsers({ db, wsId: ws, twistWs: 1, fence: () => {}, api: { v4: '', get: async () => twistUsers } } as unknown as SyncCtx, [77, 78]);
  const victim = userRow(localIdOf(db, ws, 'user', 77)!);
  assert.deepEqual([victim.email, victim.claim_email], ['twist-user-77-w' + ws + '@import.invalid', 'victim@corp-b.example']);
  assert.equal(userRow(localIdOf(db, ws, 'user', 78)!).email, 'twist-user-78-w' + ws + '@import.invalid');
  assert.equal(all(db, "SELECT 1 FROM users WHERE email = 'victim@corp-b.example'").length, 0);
});
