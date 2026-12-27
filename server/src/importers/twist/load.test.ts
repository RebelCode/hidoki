import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { hashPassword } from '../../auth/crypto.ts';
import { all as allRows, one, openDb, tx, type DB, type Param } from '../../db/db.ts';
import { migrate } from '../../db/migrate.ts';
import { insertUser } from '../../services/users.ts';
import { createWorkspace } from '../../services/workspaces.ts';
import { loadTwistDump, rewriteContent } from './load.ts';
import { sampleDump, writeDump } from './testdump.ts';

let db: DB;
const all = (d: DB, sql: string, ...params: Param[]) => allRows<object>(d, sql, ...params).map((r) => ({ ...r }));
let root: string;
let dumpDir: string;
let dataDir: string;

beforeEach(() => {
  db = openDb(':memory:');
  migrate(db);
  root = mkdtempSync(path.join(tmpdir(), 'twist-load-'));
  dumpDir = path.join(root, 'dump');
  dataDir = path.join(root, 'data');
});
afterEach(() => {
  db.close();
  rmSync(root, { recursive: true, force: true });
});

const TABLES = ['users', 'workspace_users', 'groups', 'group_members', 'channels', 'channel_members', 'threads', 'comments', 'thread_participants',
  'thread_user_state', 'conversations', 'conversation_users', 'conversation_messages', 'reactions', 'mentions', 'files', 'search'];
const counts = () => Object.fromEntries(TABLES.map((t) => [t, one<{ n: number }>(db, 'SELECT count(*) AS n FROM ' + t)!.n]));
const twistLeft = () => one<{ n: number }>(db,
  "SELECT (SELECT count(*) FROM threads WHERE content LIKE '%twist-mention://%' OR content LIKE '%twist.com/a/%') + " +
  "(SELECT count(*) FROM comments WHERE content LIKE '%twist-mention://%') + (SELECT count(*) FROM conversation_messages WHERE content LIKE '%twist-mention://%' OR content LIKE '%twist.com/a/%') AS n")!.n;

test('loads a dump preserving ids, matching users by email and rewriting content', async () => {
  const hash = await hashPassword('correct horse');
  const existing = tx(db, () => insertUser(db, { email: 'Admin@Example.com', name: 'Local Admin', passwordHash: hash }));
  const d = sampleDump();
  writeDump(dumpDir, d);
  const result = await loadTwistDump(db, { dumpDir, dataDir, publicUrl: 'http://localhost:8080', linkExistingUsers: true });

  assert.equal(result.workspaceId, 900);
  assert.equal(result.ownerUserId, existing);
  const admin = one<any>(db, 'SELECT * FROM users WHERE id = ?', existing);
  assert.equal(admin.password_hash, hash);
  assert.equal(admin.name, 'Local Admin');
  assert.equal(admin.pending, 0);
  const bob = one<any>(db, 'SELECT * FROM users WHERE id = 502');
  assert.equal(bob.pending, 1);
  assert.equal(bob.password_hash, null);
  assert.equal(bob.profession, 'Builder');
  assert.equal(one<any>(db, 'SELECT bot FROM users WHERE id = 504').bot, 1);
  assert.deepEqual(all(db, 'SELECT user_id, role, removed FROM workspace_users WHERE workspace_id = 900 ORDER BY user_id'), [
    { user_id: existing, role: 'ADMIN', removed: 0 },
    { user_id: 502, role: 'USER', removed: 0 },
    { user_id: 503, role: 'GUEST', removed: 1 },
    { user_id: 504, role: 'USER', removed: 0 },
  ]);
  assert.equal(admin.avatar_file_id, null);

  const ws = one<any>(db, 'SELECT * FROM workspaces WHERE id = 900');
  assert.equal(ws.creator, existing);
  assert.equal(ws.default_channel_id, 700);
  assert.deepEqual(all(db, 'SELECT user_id FROM group_members WHERE group_id = 800 ORDER BY user_id').map((r: any) => r.user_id), [502, existing].sort((a, b) => a - b));
  const archived = one<any>(db, 'SELECT * FROM channels WHERE id = 701');
  assert.equal(archived.archived, 1);
  assert.equal(archived.public, 0);
  assert.equal(one<any>(db, 'SELECT favorited FROM channel_members WHERE channel_id = 700 AND user_id = ?', existing).favorited, 1);

  const t = one<any>(db, 'SELECT * FROM threads WHERE id = 1000');
  assert.equal(t.content, 'Hi [Bob Builder](mention://user/502), see http://localhost:8080/w/900/ch/700/t/1000#c2000 and [Team](mention://group/800)');
  assert.equal(t.comment_count, 2);
  assert.equal(t.last_obj_index, 3);
  assert.deepEqual(JSON.parse(t.recipients), [502]);
  const atts = JSON.parse(t.attachments);
  assert.ok(atts[0].fileId);
  assert.equal(atts[0].width, 2);
  assert.ok(existsSync(path.join(dataDir, one<any>(db, 'SELECT path FROM files WHERE id = ?', atts[0].fileId).path)));
  assert.ok(one(db, "SELECT 1 FROM file_refs WHERE file_id = ? AND target_type = 'thread' AND target_id = 1000", atts[0].fileId));
  assert.ok(one(db, "SELECT 1 FROM file_refs r JOIN files f ON f.id = r.file_id WHERE f.file_name = 'ada.png' AND r.target_type = 'workspace' AND r.target_id = 900"));
  assert.equal(atts[1].remote, true);
  assert.equal(atts[1].url, 'https://files.example.com/spec.pdf');
  assert.equal(atts[1].mime, 'application/pdf');
  assert.equal(atts[2].description, 'About things');
  assert.equal(atts[2].remote, undefined);

  assert.deepEqual(JSON.parse(one<any>(db, 'SELECT mask FROM threads WHERE id = 1001').mask), { name: 'CI', avatarUrl: 'https://example.com/ci.png' });
  assert.equal(one<any>(db, 'SELECT content FROM threads WHERE id = 1002').content,
    'Ping [Gina Guest](mention://user/503) in /w/900/ch/700 about /w/900/ch/700/t/1000');
  assert.deepEqual(all(db, 'SELECT id, obj_index, deleted FROM comments WHERE thread_id = 1000 ORDER BY obj_index'), [
    { id: 2000, obj_index: 1, deleted: 0 }, { id: 2001, obj_index: 2, deleted: 1 }, { id: 2002, obj_index: 3, deleted: 0 },
  ]);
  assert.equal(JSON.parse(one<any>(db, 'SELECT system_message FROM comments WHERE id = 2002').system_message).initiatorId, existing);
  assert.deepEqual(all(db, 'SELECT user_id FROM thread_participants WHERE thread_id = 1000 ORDER BY user_id').map((r: any) => r.user_id),
    [502, 503, existing].sort((a, b) => a - b));
  assert.equal(one<any>(db, "SELECT count(*) AS n FROM reactions").n, 4);

  const state = one<any>(db, 'SELECT * FROM thread_user_state WHERE thread_id = 1000 AND user_id = ?', existing);
  assert.deepEqual([state.in_inbox, state.done, state.last_read_obj_index], [1, 0, 2]);
  assert.equal(one<any>(db, 'SELECT last_read_obj_index FROM thread_user_state WHERE thread_id = 1001 AND user_id = ?', existing).last_read_obj_index, 0);

  assert.equal(one<any>(db, 'SELECT last_read_obj_index FROM thread_user_state WHERE thread_id = 1000 AND user_id = 502').last_read_obj_index, 3);
  assert.equal(one(db, 'SELECT 1 FROM thread_user_state WHERE thread_id = 1002 AND user_id = 502'), undefined);
  const conv = one<any>(db, 'SELECT * FROM conversations WHERE id = 3000');
  assert.equal(conv.last_obj_index, 1);
  assert.equal(conv.title, null);
  assert.equal(one<any>(db, 'SELECT last_read_obj_index FROM conversation_users WHERE conversation_id = 3000 AND user_id = ?', existing).last_read_obj_index, 0);
  assert.equal(one<any>(db, 'SELECT last_read_obj_index FROM conversation_users WHERE conversation_id = 3000 AND user_id = 502').last_read_obj_index, 1);
  assert.equal(one<any>(db, 'SELECT content FROM conversation_messages WHERE id = 4001').content, 'See http://localhost:8080/w/900/msg/3000#m4000');
  assert.deepEqual(all(db, "SELECT user_id, target_type, target_id FROM mentions ORDER BY target_type"), [
    { user_id: existing, target_type: 'message', target_id: 4000 },
    { user_id: 502, target_type: 'thread', target_id: 1000 },
  ]);

  assert.deepEqual(all(db, "SELECT kind, ref_id FROM search WHERE search MATCH 'banana'"), [{ kind: 'comment', ref_id: 2000 }]);
  assert.deepEqual(all(db, "SELECT kind, ref_id, scope_id FROM search WHERE search MATCH 'mango'"), [{ kind: 'message', ref_id: 4000, scope_id: 3000 }]);
  assert.equal(one<any>(db, "SELECT count(*) AS n FROM search WHERE kind = 'comment' AND ref_id = 2001").n, 0);
  assert.equal(twistLeft(), 0);
});

test('re-running converges: no duplicates, edits, deletions and reaction changes applied', async () => {
  const d = sampleDump();
  writeDump(dumpDir, d);
  await loadTwistDump(db, { dumpDir, dataDir, publicUrl: 'http://localhost:8080' });
  const first = counts();
  await loadTwistDump(db, { dumpDir, dataDir, publicUrl: 'http://localhost:8080' });
  assert.deepEqual(counts(), first);

  d.comments[1000]![0]!.content = 'Edited reply with kiwi';
  d.comments[1000]![0]!.last_edited_ts = 1_700_000_600;
  d.comments[1000]![0]!.reactions = {};
  d.comments[1000]![2]!.deleted = true;
  d.comments[1000]!.push({ ...d.comments[1000]![0]!, id: 2003, obj_index: 3, content: 'New one', posted_ts: 1_700_000_700, reactions: {} });
  d.threads[700]![0]!.title = 'Launch plan v2';
  d.messages[3000]![1]!.deleted = true;
  d.users[1]!.removed = true;
  writeDump(dumpDir, d);
  await loadTwistDump(db, { dumpDir, dataDir, publicUrl: 'http://localhost:8080' });

  const after = counts();
  assert.equal(after.comments, first.comments + 1);
  assert.equal(after.threads, first.threads);
  assert.equal(after.conversation_messages, first.conversation_messages);
  assert.equal(after.reactions, first.reactions - 1);
  assert.equal(one<any>(db, 'SELECT content FROM comments WHERE id = 2000').content, 'Edited reply with kiwi');
  assert.equal(one<any>(db, 'SELECT deleted FROM comments WHERE id = 2002').deleted, 1);
  const t = one<any>(db, 'SELECT * FROM threads WHERE id = 1000');
  assert.deepEqual([t.title, t.comment_count, t.last_obj_index, t.last_updated_at], ['Launch plan v2', 2, 4, 1_700_000_700]);
  assert.equal(one<any>(db, 'SELECT removed FROM workspace_users WHERE user_id = 502').removed, 1);
  assert.deepEqual(all(db, "SELECT ref_id FROM search WHERE search MATCH 'kiwi'"), [{ ref_id: 2000 }]);
  assert.equal(all(db, "SELECT 1 FROM search WHERE search MATCH 'banana'").length, 0);
  assert.equal(all(db, "SELECT 1 FROM search WHERE kind = 'message' AND ref_id = 4001").length, 0);
  assert.deepEqual(all(db, "SELECT kind, ref_id FROM search WHERE search MATCH 'v2'"), [{ kind: 'thread', ref_id: 1000 }]);
  assert.equal(one<any>(db, 'SELECT last_read_obj_index FROM thread_user_state WHERE thread_id = 1000 AND user_id = 504').last_read_obj_index, 3);
});

test('loads into an existing workspace and rewrites links to it', async () => {
  const owner = tx(db, () => insertUser(db, { email: 'owner@example.com', name: 'Owner', passwordHash: null }));
  const wsId = createWorkspace(db, 'Mine', owner);
  writeDump(dumpDir, sampleDump());
  const result = await loadTwistDump(db, { dumpDir, dataDir, publicUrl: 'http://localhost:8080', workspaceId: wsId });
  assert.equal(result.workspaceId, wsId);
  assert.equal(one(db, 'SELECT 1 FROM workspaces WHERE id = 900'), undefined);
  assert.equal(one<any>(db, 'SELECT workspace_id FROM channels WHERE id = 700').workspace_id, wsId);
  assert.match(one<any>(db, 'SELECT content FROM threads WHERE id = 1000').content, new RegExp('/w/' + wsId + '/ch/700/t/1000#c2000'));
  assert.equal(one<any>(db, "SELECT role FROM workspace_users WHERE workspace_id = ? AND user_id = ?", wsId, owner).role, 'ADMIN');
});

test('rewriteContent leaves links to other workspaces and unknown objects alone', () => {
  const maps: Record<string, Map<number, number>> = { user: new Map([[1, 7]]), thread: new Map([[5, 50]]), channel: new Map([[4, 40]]), comment: new Map([[6, 60]]), conversation: new Map([[3, 30]]) };
  const ctx = { lookup: (k: string, id: number) => maps[k]?.get(id), threadChannels: new Map([[5, 4]]), sourceWorkspaceId: 9, workspaceId: 2, publicUrl: 'https://chat.example.com' };
  assert.equal(rewriteContent('https://twist.com/a/8/ch/1/t/2/', ctx), 'https://twist.com/a/8/ch/1/t/2/');
  assert.equal(rewriteContent('twist-thread://99', ctx), 'twist-thread://99');
  assert.equal(rewriteContent('[x](https://twist.com/a/9/inbox/t/5/c/6)', ctx), '[x](/w/2/ch/40/t/50#c60)');
  assert.equal(rewriteContent('https://twist.com/a/9/msg/3/ and https://twist.com/a/9/ch/4/', ctx), 'https://chat.example.com/w/2/msg/30 and https://chat.example.com/w/2/ch/40');
  assert.equal(rewriteContent('[x](https://twist.com/a/9/ch/99/t/5/)', ctx), '[x](/w/2/ch/40/t/50)');
  assert.equal(rewriteContent('[A](twist-mention://1) [B](twist-mention://2)', ctx), '[A](mention://user/7) B');
});
