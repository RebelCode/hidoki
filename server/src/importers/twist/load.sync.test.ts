import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { now, one, openDb, run, tx, type DB } from '../../db/db.ts';
import { migrate } from '../../db/migrate.ts';
import { insertUser } from '../../services/users.ts';
import { createWorkspace } from '../../services/workspaces.ts';
import { importTwistCommand } from './command.ts';
import { loadTwistDump } from './load.ts';
import { sampleDump, writeDump } from './testdump.ts';

let db: DB;
let root: string;
let dumpDir: string;
let wsId: number;
const savedDataDir = process.env.HIDOKI_DATA_DIR;

beforeEach(() => {
  db = openDb(':memory:');
  migrate(db);
  root = mkdtempSync(path.join(tmpdir(), 'twist-sync-guard-'));
  dumpDir = path.join(root, 'dump');
  process.env.HIDOKI_DATA_DIR = path.join(root, 'data');
  writeDump(dumpDir, sampleDump());
  const owner = tx(db, () => insertUser(db, { email: 'owner@example.com', name: 'Owner', passwordHash: null }));
  wsId = createWorkspace(db, 'Synced', owner);
  run(db, 'INSERT INTO twist_sync (workspace_id, enabled, created_at, updated_at) VALUES (?, 1, ?, ?)', wsId, now(), now());
});
afterEach(() => {
  db.close();
  rmSync(root, { recursive: true, force: true });
  if (savedDataDir === undefined) delete process.env.HIDOKI_DATA_DIR;
  else process.env.HIDOKI_DATA_DIR = savedDataDir;
});

const nothingImported = () => assert.equal(one<{ n: number }>(db, 'SELECT count(*) AS n FROM threads')!.n, 0);

test('the loader refuses a workspace with Twist sync on, and runs once it is off', async () => {
  await assert.rejects(loadTwistDump(db, { dumpDir, dataDir: process.env.HIDOKI_DATA_DIR!, publicUrl: 'https://chat.example.com', workspaceId: wsId }), /Twist sync is on/);
  nothingImported();
  run(db, 'UPDATE twist_sync SET enabled = 0 WHERE workspace_id = ?', wsId);
  const r = await loadTwistDump(db, { dumpDir, dataDir: process.env.HIDOKI_DATA_DIR!, publicUrl: 'https://chat.example.com', workspaceId: wsId });
  assert.equal(r.counts.threads.applied, 3);
});

test('the import-twist CLI refuses a workspace with Twist sync on', async () => {
  await assert.rejects(importTwistCommand.run(db, ['--workspace', String(wsId), '--dump', dumpDir]), /Twist sync is on/);
  nothingImported();
});
