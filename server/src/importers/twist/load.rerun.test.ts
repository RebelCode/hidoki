import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { all, openDb, type DB } from '../../db/db.ts';
import { migrate } from '../../db/migrate.ts';
import { loadTwistDump } from './load.ts';
import { sampleDump, writeDump, type Dump } from './testdump.ts';

let db: DB;
let root: string;
beforeEach(() => {
  db = openDb(':memory:');
  migrate(db);
  root = mkdtempSync(path.join(tmpdir(), 'twist-rerun-'));
});
afterEach(() => {
  db.close();
  rmSync(root, { recursive: true, force: true });
});

const load = (d: Dump) => {
  const dumpDir = mkdtempSync(path.join(root, 'dump-'));
  writeDump(dumpDir, d);
  return loadTwistDump(db, { dumpDir, dataDir: path.join(root, 'data'), publicUrl: 'https://chat.example.com' });
};
const liveThreads = () => all<{ id: number }>(db, 'SELECT id FROM threads WHERE deleted = 0 ORDER BY id').map((r) => r.id);
const liveConversations = () => all<{ id: number }>(db, 'SELECT DISTINCT conversation_id AS id FROM conversation_users ORDER BY id').map((r) => r.id);

// Three plain threads and three conversations, a day apart, oldest first.
function threeOfEach(): Dump {
  const d = sampleDump();
  const at = (i: number) => 1_700_000_000 + i * 86_400;
  d.threads[700] = [0, 1, 2].map((i) => ({ ...d.threads[700]![1]!, id: 1100 + i, posted_ts: at(i), last_updated_ts: at(i), system_message: null }));
  d.comments = { 1100: [], 1101: [], 1102: [], 1002: [] };
  d.conversations = [0, 1, 2].map((i) => ({ ...d.conversations[0]!, id: 3100 + i, last_active_ts: at(i), last_obj_index: 0 }));
  d.messages = Object.fromEntries([0, 1, 2].map((i) => [3100 + i, [{ ...sampleDump().messages[3000]![0]!, id: 4100 + i, conversation_id: 3100 + i, posted_ts: at(i) }]]));
  return d;
}

test('a rerun with an account that no longer lists older threads and conversations keeps the ones here', async () => {
  await load(threeOfEach());
  assert.deepEqual([liveThreads(), liveConversations()], [[1002, 1100, 1101, 1102], [3100, 3101, 3102]]);
  const d = threeOfEach();
  d.threads[700] = d.threads[700]!.slice(2);
  d.threads[701] = [];
  d.conversations = d.conversations.slice(2);
  await load(d);
  assert.deepEqual([liveThreads(), liveConversations()], [[1002, 1100, 1101, 1102], [3100, 3101, 3102]]);
});

test('control: one missing between others that are listed was deleted in Twist, and goes here too', async () => {
  await load(threeOfEach());
  const d = threeOfEach();
  d.threads[700]!.splice(1, 1);
  d.conversations.splice(1, 1);
  await load(d);
  assert.deepEqual([liveThreads(), liveConversations()], [[1002, 1100, 1102], [3100, 3102]]);
});
