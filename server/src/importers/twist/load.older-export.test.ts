import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { all, one, openDb, run, type DB } from '../../db/db.ts';
import { migrate } from '../../db/migrate.ts';
import { loadTwistDump } from './load.ts';
import { sampleDump, writeDump, type Dump } from './testdump.ts';

// An export made before a post was written doesn't have it, which says nothing about the post.

let db: DB;
let root: string;
// Whose agents and connected apps an import ended.
let released: number[];
beforeEach(() => {
  released = [];
  db = openDb(':memory:');
  migrate(db);
  root = mkdtempSync(path.join(tmpdir(), 'twist-older-'));
});
afterEach(() => {
  db.close();
  rmSync(root, { recursive: true, force: true });
});

const NEWER = 1_700_100_000;
const iso = (at: number) => new Date(at * 1000).toISOString();
const load = (d: Dump) => {
  const dumpDir = mkdtempSync(path.join(root, 'dump-'));
  writeDump(dumpDir, d);
  return loadTwistDump(db, { dumpDir, dataDir: path.join(root, 'data'), publicUrl: 'https://chat.example.com', onReleased: (r) => void released.push(r.userId) });
};
const live = (table: string) => all<{ id: number }>(db, 'SELECT id FROM ' + table + ' WHERE deleted = 0 ORDER BY id').map((r) => r.id);
const inChats = () => all<{ id: number }>(db, 'SELECT DISTINCT conversation_id AS id FROM conversation_users ORDER BY 1').map((r) => r.id);
const here = () => ({ threads: live('threads'), comments: live('comments'), messages: live('conversation_messages'), chats: inChats() });

// The sample with a new thread, a reply, a message and a chat, all posted at NEWER.
function later(): Dump {
  const d = sampleDump();
  const [first] = d.threads[700]!;
  d.threads[700]!.push({ ...first!, id: 1900, title: 'New', posted_ts: NEWER, last_updated_ts: NEWER, comment_count: 0, last_obj_index: -1 });
  d.comments[1900] = [];
  const replies = d.comments[1000]!;
  const next = Math.max(...replies.map((c) => c.obj_index)) + 1;
  replies.push({ ...replies[0]!, id: 2900, obj_index: next, posted_ts: NEWER });
  Object.assign(first!, { comment_count: replies.length, last_obj_index: next, last_updated_ts: NEWER });
  d.messages[3000]!.push({ ...d.messages[3000]![0]!, id: 4900, obj_index: 2, posted_ts: NEWER });
  Object.assign(d.conversations[0]!, { last_obj_index: 2, last_active_ts: NEWER });
  d.conversations.push({ ...d.conversations[0]!, id: 3900, last_obj_index: 0 });
  d.messages[3900] = [{ ...d.messages[3000]![0]!, id: 4901, conversation_id: 3900, obj_index: 0, posted_ts: NEWER }];
  return d;
}

for (const [name, startedAt] of [['its start time', iso(NEWER - 1000)], ['its newest post, when it has no time', undefined]] as const) {
  test('an older export deletes nothing posted after it, going by ' + name, async () => {
    assert.equal((await load(later())).complete, true);
    const before = here();
    assert.ok(before.threads.includes(1900) && before.comments.includes(2900) && before.messages.includes(4900) && before.chats.includes(3900), 'control');
    const older = sampleDump();
    older.manifest.startedAt = startedAt;
    const r = await load(older);
    assert.deepEqual(here(), before);
    assert.deepEqual([r.counts.threads.deleted, r.counts.comments.deleted, r.counts.messages.deleted, r.counts.conversations.deleted], [0, 0, 0, 0]);
    assert.equal(r.complete, true, r.incomplete.join());
  });
}

test('an export made after them still takes them out', async () => {
  await load(later());
  const r = await load(sampleDump());
  assert.deepEqual([r.counts.threads.deleted, r.counts.comments.deleted, r.counts.messages.deleted, r.counts.conversations.deleted], [1, 1, 1, 1]);
  assert.deepEqual([live('threads').includes(1900), live('comments').includes(2900), live('conversation_messages').includes(4900), inChats().includes(3900)], [false, false, false, false]);
});

test("a thread Twist deleted before the export goes, unless it has a reply from after it", async () => {
  for (const at of [NEWER + 1000, NEWER - 1000]) {
    db.close();
    db = openDb(':memory:');
    migrate(db);
    await load(later());
    const d = sampleDump();
    d.manifest.startedAt = iso(at);
    Object.assign(d.threads[700]!.find((x) => x.id === 1000)!, { deleted: true });
    await load(d);
    assert.equal(live('threads').includes(1000), at < NEWER);
  }
});

test("when nothing says how old an export is, nothing is deleted and the summary says so", async () => {
  await load(sampleDump());
  const before = here();
  const d = sampleDump();
  delete d.manifest.startedAt;
  // Not one post in it: the only thread listed was deleted, and there are no conversations left.
  d.threads = { 700: [{ ...d.threads[700]!.find((x) => x.id === 1000)!, deleted: true, posted_ts: null }], 701: [] };
  d.comments = {};
  d.conversations = d.conversations.map((c) => ({ ...c, deleted: true }));
  d.messages = {};
  const r = await load(d);
  assert.deepEqual(here(), before);
  assert.equal(r.complete, false);
  assert.match(r.incomplete.join('; '), /doesn't say when it was made, so 1 thread and 1 conversation it no longer has stayed here/);
});

const BOB = 502;
const GINA = 503;
const joined = (id: number) => run(db, "UPDATE users SET pending = 0 WHERE id = (SELECT local_id FROM import_id_map WHERE kind = 'user' AND source_id = ?)", id);
const member = (id: number) => ({ ...one<{ removed: number; status: string | null }>(db,
  "SELECT wu.removed, wu.twist_status AS status FROM workspace_users wu JOIN import_id_map m ON m.local_id = wu.user_id AND m.kind = 'user' WHERE m.source_id = ?", id)! });
// The sample as it was read then, with these people removed in Twist.
const listing = (at: number, removed: number[]) => {
  const d = sampleDump();
  d.manifest.startedAt = iso(at);
  for (const u of d.users) u.removed = removed.includes(u.id);
  return d;
};

test('an export older than the last import takes nobody out and lets nobody back in, and says so', async () => {
  await load(listing(NEWER, [GINA]));
  joined(BOB);
  const r = await load(listing(NEWER - 1000, [BOB]));
  assert.deepEqual(released, []);
  assert.deepEqual([member(BOB), member(GINA)], [{ removed: 0, status: 'current' }, { removed: 1, status: 'removed' }]);
  assert.equal(r.complete, false);
  assert.match(r.incomplete.join('; '), /member list is older than the last import or member check, so 1 person it lists as removed stayed in the workspace/);
  // Importing the old one didn't make it the latest: one from in between is still old.
  await load(listing(NEWER - 500, [BOB]));
  assert.equal(member(BOB).removed, 0);
});

test('an up-to-date export still takes out whoever Twist removed', async () => {
  await load(listing(NEWER, []));
  joined(BOB);
  for (const at of [NEWER, NEWER + 1000]) {
    const r = await load(listing(at, at === NEWER ? [GINA] : [GINA, BOB]));
    assert.equal(r.complete, true, r.incomplete.join());
    assert.deepEqual([member(GINA).removed, member(BOB).removed], [1, at === NEWER ? 0 : 1]);
  }
  assert.equal(released.length, 2);
});

test("an export older than sync's last member check takes nobody out, and one made after it does", async () => {
  const { workspaceId } = await load(listing(NEWER, []));
  run(db, 'INSERT INTO twist_sync (workspace_id, twist_workspace_id, enabled, members_checked_at, created_at, updated_at) VALUES (?, 900, 0, ?, 0, 0)', workspaceId, NEWER + 1000);
  assert.match((await load(listing(NEWER + 500, [BOB]))).incomplete.join('; '), /1 person it lists as removed stayed/);
  assert.equal(member(BOB).removed, 0);
  assert.equal((await load(listing(NEWER + 1500, [BOB]))).complete, true);
  assert.equal(member(BOB).removed, 1);
});

test('a rerun of an old export goes by when it read the member list again', async () => {
  await load(listing(NEWER, []));
  const d = listing(NEWER - 1000, [BOB]);
  d.manifest.steps.users.startedAt = iso(NEWER + 1000);
  await load(d);
  assert.equal(member(BOB).removed, 1);
});

test('an export dated in the future does not make later ones old', async () => {
  const ahead = Math.floor(Date.now() / 1000) + 90 * 86400;
  await load(listing(ahead, []));
  await load(listing(Math.floor(Date.now() / 1000) + 5, [BOB]));
  assert.equal(member(BOB).removed, 1);
});
