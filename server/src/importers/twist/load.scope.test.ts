import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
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
const get = (sql: string, ...params: Param[]) => {
  const r = one<any>(db, sql, ...params);
  return r && { ...r };
};
const load = () => loadTwistDump(db, { dumpDir, dataDir, publicUrl: 'https://chat.example.com' });

beforeEach(() => {
  db = openDb(':memory:');
  migrate(db);
  root = mkdtempSync(path.join(tmpdir(), 'twist-scope-'));
  dumpDir = path.join(root, 'dump');
  dataDir = path.join(root, 'data');
});
afterEach(() => {
  db.close();
  rmSync(root, { recursive: true, force: true });
});

test('conversations the current exporter is not in are left alone; ones they are in reconcile', async () => {
  const bobs = sampleDump();
  bobs.inbox.userId = 502;
  bobs.manifest.exportedByUserId = 502;
  bobs.conversations.push({ ...bobs.conversations[0]!, id: 3001, user_ids: [502, 504], last_obj_index: 0 });
  bobs.messages[3001] = [{ ...bobs.messages[3000]![0]!, id: 4100, conversation_id: 3001, obj_index: 0, content: 'between bob and the bot' }];
  writeDump(dumpDir, bobs);
  await load();
  assert.equal(get('SELECT count(*) AS n FROM conversation_users WHERE conversation_id = 3001').n, 2);
  assert.equal(get("SELECT exporter FROM import_id_map WHERE kind = 'conversation' AND source_id = 3001").exporter, 502);

  const adas = sampleDump();
  const conv = adas.conversations[0]!;
  const msg = adas.messages[3000]![0]!;
  adas.conversations = [];
  adas.messages = {};
  rmSync(dumpDir, { recursive: true });
  writeDump(dumpDir, adas);
  await load();
  assert.notEqual(get('SELECT count(*) AS n FROM conversation_users WHERE conversation_id = 3000').n, 0, 'an empty list removes nothing');

  // Twist still lists an older conversation, so 3000 missing from the list means it's gone there.
  adas.conversations = [{ ...conv, id: 3002, last_obj_index: 0, last_active_ts: conv.last_active_ts - 100000 }];
  adas.messages = { 3002: [{ ...msg, id: 4200, conversation_id: 3002, obj_index: 0, posted_ts: msg.posted_ts - 100000 }] };
  rmSync(dumpDir, { recursive: true });
  writeDump(dumpDir, adas);
  await load();
  assert.equal(get('SELECT count(*) AS n FROM conversation_users WHERE conversation_id = 3001').n, 2);
  assert.equal(get('SELECT deleted FROM conversation_messages WHERE id = 4100').deleted, 0);
  assert.equal(get('SELECT count(*) AS n FROM conversation_users WHERE conversation_id = 3000').n, 0);
});

test('a mapping whose local row lives in another workspace is dropped, not reused', async () => {
  const owner = tx(db, () => insertUser(db, { email: 'other@example.com', name: 'Other', passwordHash: null }));
  const otherWs = createWorkspace(db, 'Other', owner);
  const ch = get('SELECT default_channel_id AS c FROM workspaces WHERE id = ?', otherWs).c;
  tx(db, () => {
    run(db, "INSERT INTO threads (id, workspace_id, channel_id, creator, title, content, posted_at, last_updated_at) VALUES (5000, ?, ?, ?, 'Native', 'native body', 1, 1)", otherWs, ch, owner);
    run(db, "INSERT INTO import_id_map (source, workspace_id, kind, source_id, local_id) VALUES ('twist', 900, 'thread', 1000, 5000)");
  });
  writeDump(dumpDir, sampleDump());
  await load();
  assert.deepEqual(get('SELECT workspace_id, title, content FROM threads WHERE id = 5000'), { workspace_id: otherWs, title: 'Native', content: 'native body' });
  assert.deepEqual(get("SELECT local_id, workspace_id FROM import_id_map WHERE kind = 'thread' AND source_id = 1000"), { local_id: 1000, workspace_id: 900 });
  assert.equal(get('SELECT title FROM threads WHERE id = 1000').title, 'Launch plan');
});

test('deleting a local row deletes its mapping', async () => {
  writeDump(dumpDir, sampleDump());
  await load();
  assert.ok(get("SELECT 1 AS x FROM import_id_map WHERE kind = 'group' AND source_id = 800"));
  run(db, 'DELETE FROM groups WHERE id = 800');
  assert.equal(get("SELECT 1 AS x FROM import_id_map WHERE kind = 'group' AND source_id = 800"), undefined);
  run(db, 'DELETE FROM workspaces WHERE id = 900');
  assert.equal(get("SELECT count(*) AS n FROM import_id_map WHERE kind IN ('workspace', 'channel', 'thread', 'comment', 'conversation', 'message')").n, 0);
});
