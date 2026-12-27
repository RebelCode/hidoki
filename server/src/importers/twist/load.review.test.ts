import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { hashPassword } from '../../auth/crypto.ts';
import { all as allRows, nextId, now, one, openDb, run, tx, type DB, type Param } from '../../db/db.ts';
import { migrate } from '../../db/migrate.ts';
import { insertUser } from '../../services/users.ts';
import { addWorkspaceMember, createWorkspace } from '../../services/workspaces.ts';
import { loadTwistDump } from './load.ts';
import { sampleDump, writeDump } from './testdump.ts';

const PUBLIC = 'https://chat.example.com';
let db: DB;
let root: string;
let dumpDir: string;
let dataDir: string;
const all = (sql: string, ...params: Param[]) => allRows<any>(db, sql, ...params).map((r) => ({ ...r }));
const get = (sql: string, ...params: Param[]) => {
  const r = one<any>(db, sql, ...params);
  return r && { ...r };
};
const load = (extra: Record<string, unknown> = {}) => loadTwistDump(db, { dumpDir, dataDir, publicUrl: PUBLIC, ...extra } as any) as Promise<any>;

beforeEach(() => {
  db = openDb(':memory:');
  migrate(db);
  root = mkdtempSync(path.join(tmpdir(), 'twist-review-'));
  dumpDir = path.join(root, 'dump');
  dataDir = path.join(root, 'data');
});
afterEach(() => {
  db.close();
  rmSync(root, { recursive: true, force: true });
});

const localUser = (email: string, id?: number) => tx(db, () => {
  if (id === undefined) return insertUser(db, { email, name: email, passwordHash: 'x' });
  run(db, 'INSERT INTO users (id, email, name, short_name, password_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)', id, email, email, email, 'x', now());
  return id;
});

test('F1: an unmatched Twist user never binds to a local account that happens to share its id', async () => {
  localUser('stranger@example.com', 503);
  const d = sampleDump();
  writeDump(dumpDir, d);
  await load();
  const stranger = get('SELECT * FROM users WHERE id = 503');
  assert.equal(stranger.email, 'stranger@example.com');
  assert.equal(get('SELECT 1 FROM workspace_users WHERE user_id = 503'), undefined);
  assert.equal(get('SELECT 1 FROM channel_members WHERE channel_id = 701 AND user_id = 503'), undefined);
  const gina = get("SELECT * FROM users WHERE claim_email = 'gina@example.com'");
  assert.notEqual(gina.id, 503);
  assert.ok(get('SELECT 1 FROM channel_members WHERE channel_id = 701 AND user_id = ?', gina.id));
});

test('F1: matched members keep their password, role and membership state on rerun; import-created users follow Twist', async () => {
  const hash = await hashPassword('correct horse');
  const owner = localUser('owner@example.com');
  const wsId = createWorkspace(db, 'Mine', owner);
  const bob = tx(db, () => insertUser(db, { email: ' BOB@example.com ', name: 'Local Bob', passwordHash: hash }));
  addWorkspaceMember(db, wsId, bob, 'GUEST');
  const d = sampleDump();
  d.users[1]!.email = 'Bob@Example.com';
  writeDump(dumpDir, d);
  await load({ workspaceId: wsId });
  d.users[1]!.user_type = 'ADMIN';
  d.users[1]!.removed = true;
  d.users[3]!.user_type = 'ADMIN';
  writeDump(dumpDir, d);
  await load({ workspaceId: wsId });
  assert.equal(get('SELECT password_hash FROM users WHERE id = ?', bob).password_hash, hash);
  assert.deepEqual(get('SELECT role, removed FROM workspace_users WHERE workspace_id = ? AND user_id = ?', wsId, bob), { role: 'GUEST', removed: 0 });
  const botId = get("SELECT id FROM users WHERE claim_email = 'bot@example.com'").id;
  assert.equal(get('SELECT role FROM workspace_users WHERE workspace_id = ? AND user_id = ?', wsId, botId).role, 'ADMIN');
});

test('F2: colliding ids get fresh local ids; existing rows elsewhere are untouched and references follow the map', async () => {
  const other = localUser('other@example.com');
  const otherWs = createWorkspace(db, 'Other', other);
  const ch = get('SELECT default_channel_id AS c FROM workspaces WHERE id = ?', otherWs).c;
  tx(db, () => {
    run(db, "INSERT INTO threads (id, workspace_id, channel_id, creator, title, content, posted_at, last_updated_at) VALUES (1000, ?, ?, ?, 'Native', 'native body', 1, 1)", otherWs, ch, other);
    run(db, "INSERT INTO conversations (id, workspace_id, creator, created_at, last_active_at) VALUES (3000, ?, ?, 1, 1)", otherWs, other);
    run(db, "INSERT INTO conversation_messages (id, conversation_id, workspace_id, creator, content, posted_at, obj_index) VALUES (4000, 3000, ?, ?, 'native message', 1, 0)", otherWs, other);
  });
  writeDump(dumpDir, sampleDump());
  await load();
  assert.deepEqual(get('SELECT workspace_id, title, content FROM threads WHERE id = 1000'), { workspace_id: otherWs, title: 'Native', content: 'native body' });
  assert.deepEqual(get('SELECT conversation_id, content FROM conversation_messages WHERE id = 4000'), { conversation_id: 3000, content: 'native message' });
  const t = get("SELECT * FROM threads WHERE title = 'Launch plan'");
  assert.notEqual(t.id, 1000);
  assert.equal(get('SELECT count(*) AS n FROM comments WHERE thread_id = ?', t.id).n, 3);
  assert.equal(get("SELECT count(*) AS n FROM reactions WHERE target_type = 'thread' AND target_id = 1000").n, 0);
  assert.equal(get("SELECT count(*) AS n FROM reactions WHERE target_type = 'thread' AND target_id = ?", t.id).n, 2);
  const msg = get("SELECT * FROM conversation_messages WHERE content LIKE 'Hey %'");
  assert.notEqual(msg.id, 4000);
  assert.ok(get("SELECT content FROM conversation_messages WHERE content LIKE 'See %'").content.includes('#m' + msg.id));
  assert.ok(get("SELECT content FROM threads WHERE title = 'Archived topic'").content.includes('/t/' + t.id));
});

test('F3: tombstones apply, absent children reconcile only in complete units, native rows survive', async () => {
  const d = sampleDump();
  d.threads[700]!.push({ ...d.threads[700]![1]!, id: 1003, title: 'Doomed', system_message: null });
  d.comments[1003] = [];
  writeDump(dumpDir, d);
  await load();
  tx(db, () => run(db, "INSERT INTO comments (id, thread_id, channel_id, workspace_id, creator, content, posted_at, obj_index) VALUES (?, 1000, 700, 900, 502, 'native reply', 2, 10)", nextId(db, 'comments')));
  d.threads[700]![2]!.deleted = true;
  d.conversations[0]!.deleted = true;
  d.comments[1000] = d.comments[1000]!.filter((c) => c.id !== 2000);
  d.threads[700]![0]!.comment_count = 2;
  d.comments[1002] = [];
  writeDump(dumpDir, d);
  await load();
  assert.equal(get('SELECT deleted FROM threads WHERE id = 1003').deleted, 1);
  assert.equal(get('SELECT deleted FROM comments WHERE id = 2000').deleted, 1);
  assert.equal(get("SELECT deleted FROM comments WHERE content = 'native reply'").deleted, 0);
  assert.equal(get('SELECT count(*) AS n FROM conversation_users WHERE conversation_id = 3000').n, 0);
  assert.equal(get('SELECT count(*) AS n FROM conversation_messages WHERE conversation_id = 3000 AND deleted = 0').n, 0);

  d.comments[1000] = d.comments[1000]!.filter((c) => c.id !== 2002);
  d.manifest.incomplete = { comments: { 1000: 'rows sharing a timestamp fill a page' } };
  writeDump(dumpDir, d);
  await load();
  assert.equal(get('SELECT deleted FROM comments WHERE id = 2002').deleted, 0);
});

test('F4: incomplete content units and missing child files are reported, attachment failures separately', async () => {
  const d = sampleDump();
  d.manifest.incomplete = { comments: { 1000: 'partial' } };
  d.manifest.status = 'partial';
  writeDump(dumpDir, d);
  unlinkSync(path.join(dumpDir, 'messages', '3000.json'));
  const r = await load();
  assert.equal(r.complete, false);
  assert.ok(r.incomplete.some((s: string) => s.includes('comments')));
  assert.ok(r.incomplete.some((s: string) => s.includes('messages')));

  const ok = sampleDump();
  ok.manifest.status = 'partial';
  ok.manifest.steps.files.status = 'partial';
  ok.manifest.files = { failures: { needsSession: 4 } };
  rmSync(dumpDir, { recursive: true });
  writeDump(dumpDir, ok);
  const r2 = await load();
  assert.equal(r2.complete, true);
  assert.deepEqual(r2.attachments.downloadFailures, { needsSession: 4 });
});

test('F5: edits reconcile file refs, mentions and participants', async () => {
  const d = sampleDump();
  writeDump(dumpDir, d);
  await load();
  const fileId = get("SELECT file_id FROM file_refs WHERE target_type = 'thread' AND target_id = 1000").file_id;
  d.threads[700]![0]!.attachments = [];
  d.threads[700]![0]!.direct_mentions = [];
  d.threads[700]![0]!.content = 'No more mentions';
  d.threads[700]![0]!.reactions = {};
  writeDump(dumpDir, d);
  await load();
  assert.equal(get("SELECT 1 FROM file_refs WHERE file_id = ? AND target_type = 'thread' AND target_id = 1000", fileId), undefined);
  assert.equal(get("SELECT 1 FROM mentions WHERE target_type = 'thread' AND target_id = 1000"), undefined);
  const gina = get("SELECT id FROM users WHERE claim_email = 'gina@example.com'").id;
  assert.equal(get('SELECT 1 FROM thread_participants WHERE thread_id = 1000 AND user_id = ?', gina), undefined);
});

test('F6: source activity time advances on edit-only reruns and new messages stay unread for other members', async () => {
  const d = sampleDump();
  writeDump(dumpDir, d);
  await load();
  d.threads[700]![1]!.last_updated_ts = 1_800_000_000;
  d.threads[700]![1]!.content = 'Build #12 passed (edited)';
  d.messages[3000]!.push({ ...d.messages[3000]![1]!, id: 4002, obj_index: 2, content: 'new one', posted_ts: 1_800_000_100 });
  d.conversations[0]!.last_obj_index = 2;
  writeDump(dumpDir, d);
  await load();
  assert.equal(get('SELECT last_updated_at FROM threads WHERE id = 1001').last_updated_at, 1_800_000_000);
  assert.equal(get('SELECT last_read_obj_index FROM conversation_users WHERE conversation_id = 3000 AND user_id = 502').last_read_obj_index, 1);
});

test('F7: bare Twist URLs become absolute links, Markdown destinations app paths, previews too', async () => {
  const d = sampleDump();
  d.threads[700]![0]!.content = 'bare https://twist.com/a/900/ch/700/t/1000/c/2000/ and [md](https://twist.com/a/900/ch/700/)';
  d.threads[700]![0]!.attachments.push({ attachment_id: 'a4', url: 'https://twist.com/a/900/ch/700/t/1001/', url_type: 'website', title: 'Build passed' });
  writeDump(dumpDir, d);
  await load();
  const t = get('SELECT content, attachments FROM threads WHERE id = 1000');
  assert.equal(t.content, 'bare ' + PUBLIC + '/w/900/ch/700/t/1000#c2000 and [md](/w/900/ch/700)');
  assert.equal(JSON.parse(t.attachments).at(-1).url, PUBLIC + '/w/900/ch/700/t/1001');
});

test('F8: completion counts separate source, applied, deleted and destination totals, including messages', async () => {
  const d = sampleDump();
  writeDump(dumpDir, d);
  await load();
  tx(db, () => run(db, "INSERT INTO comments (id, thread_id, channel_id, workspace_id, creator, content, posted_at, obj_index) VALUES (?, 1000, 700, 900, 502, 'native', 2, 10)", nextId(db, 'comments')));
  const r = await load();
  assert.deepEqual(r.counts.comments, { source: 3, applied: 3, deleted: 0, skipped: 0, total: 4 });
  assert.deepEqual(r.counts.messages, { source: 2, applied: 2, deleted: 0, skipped: 0, total: 2 });
  assert.equal(r.counts.threads.source, 3);
});
