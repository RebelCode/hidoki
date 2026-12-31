import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { all, one, openDb, run, tx, type DB } from '../../db/db.ts';
import { migrate } from '../../db/migrate.ts';
import { deleteWorkspaceRows } from '../../services/deletion.ts';
import { syncedChat } from '../../sync/twist/history.testkit.ts';
import { ensureUsers, type SyncCtx } from '../../sync/twist/pull.ts';
import { localIdOf } from '../../sync/twist/store.ts';
import { loadTwistDump, type LoadOptions } from './load.ts';
import { sampleDump, writeDump } from './testdump.ts';

let db: DB;
let root: string;
beforeEach(() => {
  db = openDb(':memory:');
  migrate(db);
  root = mkdtempSync(path.join(tmpdir(), 'twist-deleted-ids-'));
});
afterEach(() => {
  db.close();
  rmSync(root, { recursive: true, force: true });
});

const TABLES = ['workspaces', 'groups', 'channels', 'threads', 'comments', 'conversations', 'conversation_messages', 'mentions'];
const idsIn = (table: string) => all<{ id: number }>(db, `SELECT id FROM ${table}`).map((r) => r.id);
const load = (dump = sampleDump(), extra: Partial<LoadOptions> = {}) => {
  const dumpDir = mkdtempSync(path.join(root, 'dump-'));
  writeDump(dumpDir, dump);
  return loadTwistDump(db, { dumpDir, dataDir: path.join(root, 'data'), publicUrl: 'https://chat.example.com', ...extra } as LoadOptions);
};

test('importing a workspace again after it was deleted reuses none of its ids', async () => {
  const first = await load();
  const before = new Map(TABLES.map((table) => [table, idsIn(table)]));
  assert.ok(before.get('threads')!.includes(1000), "control: an import keeps Twist's ids");
  for (const [table, ids] of before) assert.ok(ids.length > 0, `control: ${table}`);
  tx(db, () => deleteWorkspaceRows(db, first.workspaceId));
  await load();
  for (const [table, ids] of before) {
    const now = idsIn(table);
    assert.equal(now.length, ids.length, table);
    assert.deepEqual(now.filter((id) => ids.includes(id)), [], table);
  }
});

test('an id set aside by an import and used and deleted while it runs is not written', async () => {
  let used = false;
  await load(sampleDump(), {
    onProgress: (p) => {
      if (used || p.step !== 'channels') return;
      used = true;
      run(db, "INSERT INTO threads (id, workspace_id, channel_id, title, posted_at, last_updated_at) SELECT 1002, workspace_id, id, 'Native', 0, 0 FROM channels LIMIT 1");
      run(db, 'DELETE FROM threads WHERE id = 1002');
    },
  });
  assert.ok(used, 'control: the import reported its channels');
  assert.deepEqual(idsIn('threads').length, 3);
  assert.ok(!idsIn('threads').includes(1002));
});

test('an absurd id in an export is not taken, so the ids after it stay usable', async () => {
  const d = sampleDump();
  d.threads[701]![0]!.id = Number.MAX_SAFE_INTEGER;
  d.comments[Number.MAX_SAFE_INTEGER] = [];
  await load(d);
  assert.deepEqual(idsIn('threads'), [1000, 1001, 1002]);
});

test("a Twist member the sync adds gets no deleted user's id", async () => {
  const { workspaceId } = await load();
  run(db, "INSERT INTO users (id, email, name, created_at) VALUES (9000, 'gone@example.com', 'Gone', 0)");
  run(db, 'DELETE FROM users WHERE id = 9000');
  const users = [{ id: 9000, email: 'new@example.com', name: 'New', user_type: 'USER', removed: false }];
  const ctx = { db, wsId: workspaceId, fence: () => {}, api: { v4: '', get: async () => users } } as unknown as SyncCtx;
  await ensureUsers(ctx, [9000]);
  assert.equal(localIdOf(db, workspaceId, 'user', 9000), 9001);
});

test('history the sync puts back gets no id a deleted message had', async () => {
  const c = await syncedChat(12);
  try {
    const messages = () => all<{ id: number; content: string }>(c.db, 'SELECT id, content FROM conversation_messages WHERE conversation_id = ? ORDER BY obj_index', c.local());
    // The ones that will go have the highest ids.
    let newest = one<{ id: number }>(c.db, 'SELECT max(id) AS id FROM conversation_messages')!.id;
    for (const { id } of messages().slice(4, 8)) {
      run(c.db, 'UPDATE conversation_messages SET id = ? WHERE id = ?', ++newest, id);
      run(c.db, "UPDATE import_id_map SET local_id = ? WHERE kind = 'message' AND local_id = ?", newest, id);
    }
    const before = messages();
    c.lose(4, 7);
    const kept = messages().map((m) => m.id);
    const lost = before.map((m) => m.id).filter((id) => !kept.includes(id));
    assert.equal(lost.length, 4, 'control: they went');
    await c.cycle(3);
    assert.deepEqual(messages().map((m) => m.content), before.map((m) => m.content), 'control: they came back');
    assert.deepEqual(messages().filter((m) => lost.includes(m.id)), []);
  } finally {
    c.p.cleanup();
  }
});
