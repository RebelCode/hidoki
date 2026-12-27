import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { all, openDb, tx, type DB } from '../../db/db.ts';
import { migrate } from '../../db/migrate.ts';
import { insertUser } from '../../services/users.ts';
import { createWorkspace } from '../../services/workspaces.ts';
import { loadTwistDump } from './load.ts';
import { sampleDump, writeDump } from './testdump.ts';

let db: DB;
let root: string;
let dumpDir: string;
let dataDir: string;
const load = (workspaceId?: number | 'new') => loadTwistDump(db, { dumpDir, dataDir, publicUrl: 'https://chat.example.com', workspaceId });

beforeEach(() => {
  db = openDb(':memory:');
  migrate(db);
  root = mkdtempSync(path.join(tmpdir(), 'twist-two-ws-'));
  dumpDir = path.join(root, 'dump');
  dataDir = path.join(root, 'data');
});
afterEach(() => {
  db.close();
  rmSync(root, { recursive: true, force: true });
});

const snapshot = (wsId: number) => JSON.stringify({
  map: all(db, "SELECT kind, source_id, local_id, created, exporter FROM import_id_map WHERE workspace_id = ? ORDER BY kind, source_id", wsId).map((r) => ({ ...(r as object) })),
  threads: all(db, 'SELECT id, channel_id, title, content, deleted, last_updated_at FROM threads WHERE workspace_id = ? ORDER BY id', wsId).map((r) => ({ ...(r as object) })),
  comments: all(db, 'SELECT id, thread_id, content, deleted FROM comments WHERE workspace_id = ? ORDER BY id', wsId).map((r) => ({ ...(r as object) })),
  messages: all(db, 'SELECT id, conversation_id, content, deleted FROM conversation_messages WHERE workspace_id = ? ORDER BY id', wsId).map((r) => ({ ...(r as object) })),
  members: all(db, 'SELECT conversation_id, user_id, last_read_obj_index FROM conversation_users cu JOIN conversations c ON c.id = cu.conversation_id WHERE c.workspace_id = ? ORDER BY 1, 2', wsId).map((r) => ({ ...(r as object) })),
});

test('the same dump imported into two workspaces keeps each workspace\'s mappings and rows separate', async () => {
  const d = sampleDump();
  writeDump(dumpDir, d);
  const a = (await load('new')).workspaceId;
  const owner = tx(db, () => insertUser(db, { email: 'owner@example.com', name: 'Owner', passwordHash: null }));
  const b = createWorkspace(db, 'Second', owner);
  await load(b);
  assert.notEqual(a, b);
  const beforeA = snapshot(a);
  assert.ok(JSON.parse(beforeA).map.length > 10);
  assert.ok(JSON.parse(snapshot(b)).map.length > 10);

  d.threads[700]![0]!.title = 'Launch plan v2';
  d.comments[1000] = d.comments[1000]!.filter((c) => c.id !== 2000);
  d.threads[700]![0]!.comment_count = 2;
  d.conversations[0]!.deleted = true;
  writeDump(dumpDir, d);
  await load(b);

  assert.equal(snapshot(a), beforeA);
  const titles = all<{ title: string }>(db, "SELECT title FROM threads WHERE workspace_id = ? AND title LIKE 'Launch plan%'", b).map((r) => r.title);
  assert.deepEqual(titles, ['Launch plan v2']);

  const beforeB = snapshot(b);
  writeDump(dumpDir, sampleDump());
  assert.equal((await load('new')).workspaceId, a);
  assert.equal(snapshot(b), beforeB);
  assert.equal(snapshot(a), beforeA);
});
