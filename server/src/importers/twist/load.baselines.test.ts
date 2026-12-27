import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { all, now, one, openDb, run, type DB } from '../../db/db.ts';
import { migrate } from '../../db/migrate.ts';
import { codeMigrations } from '../../db/migrations/code.ts';
import { userBaseline, WHOLE_THREAD_UNREAD } from '../../sync/twist/store.ts';
import { loadTwistDump } from './load.ts';
import { sampleDump, writeDump } from './testdump.ts';

let db: DB;
let root: string;
let dumpDir: string;
let dataDir: string;
const load = () => loadTwistDump(db, { dumpDir, dataDir, publicUrl: 'https://chat.example.com' });
const localOf = (kind: string, sourceId: number) => one<{ id: number }>(db, 'SELECT local_id AS id FROM import_id_map WHERE kind = ? AND source_id = ?', kind, sourceId)!.id;
const baselines = () => all<any>(db, 'SELECT workspace_id, user_id, kind, local_id, state FROM twist_user_state ORDER BY kind, local_id, user_id').map((r) => ({ ...r }));
const backfill = () => codeMigrations.find((m) => m.name === 'twist_import_state_baselines')!.up(db, {});
const readState = (threadId: number, userId: number) => one<{ r: number }>(db, 'SELECT last_read_obj_index AS r FROM thread_user_state WHERE thread_id = ? AND user_id = ?', threadId, userId)!.r;

beforeEach(() => {
  db = openDb(':memory:');
  migrate(db);
  root = mkdtempSync(path.join(tmpdir(), 'twist-baselines-'));
  dumpDir = path.join(root, 'dump');
  dataDir = path.join(root, 'data');
});
afterEach(() => {
  db.close();
  rmSync(root, { recursive: true, force: true });
});

test('the import records the exporter\'s Twist read, done, saved and muted state as sync baselines, and only theirs', async () => {
  const d = sampleDump();
  d.threads[700]![1] = { ...d.threads[700]![1]!, starred: true, muted_until_ts: 1_900_000_000, is_archived: true };
  writeDump(dumpDir, d);
  const r = await load();
  const ws = r.workspaceId;
  const ada = r.ownerUserId!;
  assert.deepEqual(userBaseline(db, ws, ada, 'thread', localOf('thread', 1000)), { read: 1, done: false, starred: false, muted: null });
  assert.deepEqual(userBaseline(db, ws, ada, 'thread', localOf('thread', 1001)), { read: -1, done: true, starred: true, muted: 1_900_000_000 });
  assert.deepEqual(userBaseline(db, ws, ada, 'conversation', localOf('conversation', 3000)), { read: 0, archived: false });
  const bob = localOf('user', 502);
  assert.equal(one(db, 'SELECT 1 FROM twist_user_state WHERE user_id = ?', bob), undefined, 'no baseline for a user whose state the dump lacks');
  assert.equal(baselines().length, 4);
});

test('a per-user DM import records that user\'s conversation baseline', async () => {
  writeDump(dumpDir, sampleDump());
  await load();
  const bobs = sampleDump();
  bobs.manifest = { ...bobs.manifest, scope: 'conversations', exportedByUserId: 502 };
  bobs.inbox = { userId: 502, unreadConversations: [] };
  bobs.conversations[0] = { ...bobs.conversations[0]!, archived: true };
  rmSync(dumpDir, { recursive: true });
  writeDump(dumpDir, bobs);
  const r = await load();
  assert.deepEqual(userBaseline(db, r.workspaceId, localOf('user', 502), 'conversation', localOf('conversation', 3000)), { read: 1, archived: true });
});

test('the backfill rebuilds the import baselines from the imported state, keeps existing values and skips queued fields', async () => {
  const d = sampleDump();
  d.threads[700]![1] = { ...d.threads[700]![1]!, starred: true, muted_until_ts: 1_900_000_000, is_archived: true };
  writeDump(dumpDir, d);
  const r = await load();
  const recorded = baselines();
  assert.equal(recorded.length, 4, 'control: the import recorded baselines');
  run(db, 'DELETE FROM twist_user_state');
  backfill();
  assert.deepEqual(baselines(), recorded);

  const ws = r.workspaceId;
  const ada = r.ownerUserId!;
  const t = localOf('thread', 1000);
  run(db, 'DELETE FROM twist_user_state');
  run(db, 'INSERT INTO twist_user_state (workspace_id, user_id, kind, local_id, state) VALUES (?, ?, ?, ?, ?)', ws, ada, 'thread', t, JSON.stringify({ done: true }));
  run(db, "INSERT INTO twist_outbox (workspace_id, kind, local_id, op, user_id, payload, status, next_at, created_at) VALUES (?, 'thread_state', ?, 'set', ?, ?, 'pending', 0, ?)",
    ws, t, ada, JSON.stringify({ starred: true, read: true, objIndex: 3 }), now());
  backfill();
  assert.deepEqual(userBaseline(db, ws, ada, 'thread', t), { done: true, muted: null });
});

test('a whole thread unread in Twist is recorded apart from a thread read through its root, with and without replies', async () => {
  const d = sampleDump();
  d.inbox = { ...d.inbox, unreadThreads: [{ thread_id: 1000, channel_id: 700, obj_index: -1, direct_mention: false }, { thread_id: 1001, channel_id: 700, obj_index: -1, direct_mention: false }] };
  writeDump(dumpDir, d);
  const r = await load();
  const ws = r.workspaceId;
  const ada = r.ownerUserId!;
  for (const id of [1000, 1001]) {
    assert.equal(readState(localOf('thread', id), ada), -1, 'nothing read here: ' + id);
    assert.equal(userBaseline(db, ws, ada, 'thread', localOf('thread', id)).read, WHOLE_THREAD_UNREAD, 'whole-thread unread baseline: ' + id);
  }
  run(db, 'DELETE FROM twist_user_state');
  backfill();
  for (const id of [1000, 1001]) assert.equal(userBaseline(db, ws, ada, 'thread', localOf('thread', id)).read, WHOLE_THREAD_UNREAD, 'backfill: ' + id);

  writeDump(dumpDir, sampleDump());
  await load();
  assert.equal(readState(localOf('thread', 1001), ada), 0, 'control: read through the root here');
  assert.equal(userBaseline(db, ws, ada, 'thread', localOf('thread', 1001)).read, -1, 'read through the root, no replies');
  run(db, 'DELETE FROM twist_user_state');
  backfill();
  assert.equal(userBaseline(db, ws, ada, 'thread', localOf('thread', 1001)).read, -1, 'backfill: read through the root');
});

test('only the first reply unread in Twist (0) keeps the root read here', async () => {
  const d = sampleDump();
  d.inbox = { ...d.inbox, unreadThreads: [{ thread_id: 1000, channel_id: 700, obj_index: 0, direct_mention: false }] };
  writeDump(dumpDir, d);
  const r = await load();
  const t = localOf('thread', 1000);
  assert.equal(readState(t, r.ownerUserId!), 0, 'root read, first reply unread');
  assert.equal(userBaseline(db, r.workspaceId, r.ownerUserId!, 'thread', t).read, -1);
  run(db, 'DELETE FROM twist_user_state');
  backfill();
  assert.equal(userBaseline(db, r.workspaceId, r.ownerUserId!, 'thread', t).read, -1, 'backfill');
});

test('whole-thread unread baselines on threads with replies, which a first-reply unread could have produced, are dropped so the next pull applies Twist', async () => {
  writeDump(dumpDir, sampleDump());
  const r = await load();
  const withReplies = localOf('thread', 1000);
  const noReplies = localOf('thread', 1001);
  run(db, 'DELETE FROM twist_user_state');
  const put = (localId: number, state: object) =>
    run(db, "INSERT INTO twist_user_state (workspace_id, user_id, kind, local_id, state) VALUES (?, ?, 'thread', ?, ?)", r.workspaceId, r.ownerUserId, localId, JSON.stringify(state));
  put(withReplies, { read: WHOLE_THREAD_UNREAD, done: false });
  put(noReplies, { read: WHOLE_THREAD_UNREAD });
  codeMigrations.find((m) => m.name === 'twist_first_reply_unread_baselines')!.up(db, {});
  assert.deepEqual(userBaseline(db, r.workspaceId, r.ownerUserId!, 'thread', withReplies), { done: false });
  assert.deepEqual(userBaseline(db, r.workspaceId, r.ownerUserId!, 'thread', noReplies), { read: WHOLE_THREAD_UNREAD });
});

test('the ambiguous -1 thread read baselines left by the earlier backfill are dropped so the next pull applies Twist', () => {
  const put = (kind: string, localId: number, state: object) =>
    run(db, 'INSERT INTO twist_user_state (workspace_id, user_id, kind, local_id, state) VALUES (1, 1, ?, ?, ?)', kind, localId, JSON.stringify(state));
  put('thread', 1, { read: -1, done: true });
  put('thread', 2, { read: WHOLE_THREAD_UNREAD });
  put('thread', 3, { read: 3, starred: true });
  put('conversation', 4, { read: -1, archived: false });
  codeMigrations.find((m) => m.name === 'twist_ambiguous_thread_read_baselines')!.up(db, {});
  assert.deepEqual(baselines().map((b) => [b.kind, b.local_id, JSON.parse(b.state)]), [
    ['conversation', 4, { read: -1, archived: false }],
    ['thread', 1, { done: true }],
    ['thread', 2, { read: WHOLE_THREAD_UNREAD }],
    ['thread', 3, { read: 3, starred: true }],
  ]);
});
