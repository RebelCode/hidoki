import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { all, nextId, one, openDb, run, tx, type DB, type Param } from '../../db/db.ts';
import { migrate } from '../../db/migrate.ts';
import { insertUser } from '../../services/users.ts';
import { createWorkspace } from '../../services/workspaces.ts';
import { exportConversations } from './export-conversations.ts';
import { exportWorkspace } from './export.ts';
import { loadTwistDump, type LoadOptions } from './load.ts';
import { missingComments } from './shortage.ts';
import { sampleDump, type Dump } from './testdump.ts';
import { fakeTwist, noDownloads } from './testtwist.ts';

const WS = 900;
const [ADA, BOB, GINA, CLEO] = [501, 502, 503, 504];
const CREW = 3003;
const DAY = 86_400;
const T0 = 1_700_000_000;
type Row = Record<string, any>;

let db: DB;
let root: string;
beforeEach(() => {
  db = openDb(':memory:');
  migrate(db);
  root = mkdtempSync(path.join(tmpdir(), 'twist-history-'));
});
afterEach(() => {
  db.close();
  rmSync(root, { recursive: true, force: true });
});

const get = (sql: string, ...params: Param[]) => ({ ...one<any>(db, sql, ...params) });
const rows = (sql: string, ...params: Param[]) => all<any>(db, sql, ...params).map((r) => ({ ...r }));
const idsOf = (sql: string, ...params: Param[]) => rows(sql, ...params).map((r) => r.id);
const people = (conversation: number) => idsOf('SELECT user_id AS id FROM conversation_users WHERE conversation_id = ? ORDER BY user_id', conversation);
const messages = (conversation: number) => rows('SELECT id, content, deleted, obj_index FROM conversation_messages WHERE conversation_id = ? ORDER BY obj_index', conversation);
const liveThreads = () => idsOf('SELECT id FROM threads WHERE deleted = 0 ORDER BY id');
const liveConversations = () => idsOf('SELECT DISTINCT conversation_id AS id FROM conversation_users ORDER BY id');

const common = () => ({ dataDir: path.join(root, 'data'), publicUrl: 'https://chat.example.com' });
type Twist = { since?: number; unlisted?: Row[]; inbox?: Row[]; unread?: Row[]; calls?: string[]; status?: Record<number, number> };

// fakeTwist, plus threads its listings leave out but a direct fetch still returns.
function twist(d: Dump, me: number, o: Twist = {}) {
  const { fetch } = fakeTwist(d, { me, since: o.since });
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
    if (url.pathname.endsWith('/threads/getone')) {
      const id = Number(url.searchParams.get('id'));
      o.calls?.push('getone ' + id);
      if (o.status?.[id]) return json({}, o.status[id]);
      const t = [...(o.unlisted ?? []), ...Object.values(d.threads).flat()].find((x) => x.id === id);
      return t ? json(t) : json({}, 404);
    }
    if (url.pathname.endsWith('/inbox/get')) return json(url.searchParams.get('archive_filter') === 'active' && !url.searchParams.get('older_than_ts') ? o.inbox ?? [] : []);
    if (url.pathname.endsWith('/threads/get_unread')) return json(o.unread ?? []);
    return fetch(input, init);
  }) as typeof globalThis.fetch;
}

async function adminImport(d: Dump, o: Twist & { outDir?: string; delta?: number; load?: Partial<LoadOptions> } = {}) {
  const outDir = o.outDir ?? mkdtempSync(path.join(root, 'all-'));
  await exportWorkspace({ token: 't', outDir, since: o.delta, fetch: twist(d, ADA, o), baseDelayMs: 1, downloadOptions: noDownloads });
  return loadTwistDump(db, { ...common(), dumpDir: outDir, ...o.load });
}

async function memberImport(d: Dump, me = BOB, o: Twist & { load?: Partial<LoadOptions> } = {}) {
  const outDir = mkdtempSync(path.join(root, 'own-'));
  await exportConversations({ token: 't', outDir, privateChannels: true, fetch: twist(d, me, o) });
  return loadTwistDump(db, { ...common(), dumpDir: outDir, workspaceId: WS, memberId: me, ...o.load });
}

// A group conversation between Ada, Bob and Cleo with three messages a day apart.
function crewDump(): Dump {
  const d = sampleDump();
  d.users[2]!.removed = false;
  const m = d.messages[3000]![0]!;
  d.conversations.push({ ...d.conversations[0]!, id: CREW, title: 'Crew', private: false, user_ids: [ADA, BOB, CLEO], created_ts: T0, last_active_ts: T0 + 2 * DAY, last_obj_index: 2 });
  d.messages[CREW] = [0, 1, 2].map((i) => ({ ...m, id: 4300 + i, conversation_id: CREW, obj_index: i, content: 'crew ' + i, posted_ts: T0 + i * DAY, reactions: {}, direct_mentions: [] }));
  return d;
}

function localMessage(conversation: number, objIndex: number, postedAt: number, by = CLEO) {
  return tx(db, () => {
    const id = nextId(db, 'conversation_messages');
    run(db, "INSERT INTO conversation_messages (id, conversation_id, workspace_id, creator, content, posted_at, obj_index) VALUES (?, ?, ?, ?, 'written here', ?, ?)", id, conversation, WS, by, postedAt, objIndex);
    run(db, 'UPDATE conversations SET last_obj_index = ?, last_active_at = ? WHERE id = ?', objIndex, postedAt, conversation);
    return id;
  });
}

function localReply(thread: number, objIndex: number, postedAt: number) {
  return tx(db, () => {
    const id = nextId(db, 'comments');
    run(db, "INSERT INTO comments (id, thread_id, channel_id, workspace_id, creator, content, posted_at, obj_index) SELECT ?, id, channel_id, workspace_id, ?, 'written here', ?, ? FROM threads WHERE id = ?", id, BOB, postedAt, objIndex, thread);
    run(db, 'UPDATE threads SET comment_count = comment_count + 1, last_obj_index = ?, last_updated_at = ? WHERE id = ?', objIndex, postedAt, thread);
    return id;
  });
}

test("someone removed from a conversation here doesn't get back in through their own import or anyone else's", async () => {
  await adminImport(crewDump());
  assert.deepEqual(people(CREW), [ADA, BOB, CLEO], 'control');
  run(db, 'DELETE FROM conversation_users WHERE conversation_id = ? AND user_id = ?', CREW, BOB);
  const own = await memberImport(crewDump());
  assert.deepEqual(people(CREW), [ADA, CLEO]);
  assert.equal(own.complete, false);
  assert.deepEqual(own.incomplete, ["you aren't a member here of 1 conversation, so nothing was added there"]);
  const other = await memberImport(crewDump(), CLEO);
  assert.deepEqual(people(CREW), [ADA, CLEO]);
  assert.deepEqual(other.incomplete, []);
});

test("older messages aren't added to a conversation someone Twist doesn't list can read here", async () => {
  await adminImport(crewDump(), { since: T0 + DAY });
  assert.deepEqual(messages(CREW).map((m) => m.id), [4301, 4302], 'control: the oldest message is missing');
  run(db, 'INSERT INTO conversation_users (conversation_id, user_id, last_read_obj_index) VALUES (?, ?, 2)', CREW, GINA);
  const before = messages(CREW);
  const held = await memberImport(crewDump());
  assert.deepEqual(messages(CREW), before);
  assert.deepEqual(held.incomplete, ["1 conversation can be read here by people Twist doesn't list in it, so nothing was added there"]);
  assert.equal(held.counts.messages.skipped, 3);
  run(db, 'DELETE FROM conversation_users WHERE conversation_id = ? AND user_id = ?', CREW, GINA);
  const free = await memberImport(crewDump());
  assert.deepEqual([messages(CREW).map((m) => m.id), free.complete], [[4300, 4301, 4302], true]);
  assert.equal(get('SELECT last_obj_index AS i FROM conversations WHERE id = ?', CREW).i, 2);
});

test("a member's rerun keeps messages edited or deleted here, names and read state", async () => {
  await adminImport(crewDump());
  await memberImport(crewDump());
  run(db, "UPDATE conversation_messages SET content = 'edited here' WHERE id = 4300");
  run(db, 'UPDATE conversation_messages SET deleted = 1 WHERE id = 4301');
  run(db, "UPDATE conversations SET title = 'Our crew' WHERE id = ?", CREW);
  run(db, 'UPDATE conversation_users SET last_read_obj_index = 0, archived = 1 WHERE conversation_id = ? AND user_id = ?', CREW, BOB);
  run(db, "INSERT INTO reactions (target_type, target_id, user_id, emoji, created_at) VALUES ('message', 4302, ?, '🎉', 1)", ADA);
  const state = () => ({
    messages: messages(CREW), title: get('SELECT title FROM conversations WHERE id = ?', CREW).title,
    readers: rows('SELECT * FROM conversation_users WHERE conversation_id = ? ORDER BY user_id', CREW),
    reactions: rows("SELECT target_id, user_id, emoji FROM reactions WHERE target_type = 'message' ORDER BY target_id, user_id"),
  });
  const before = state();
  const r = await memberImport(crewDump());
  assert.deepEqual(state(), before);
  assert.equal(r.complete, true);
});

test("a member's import never hides a conversation the export marks as deleted", async () => {
  await adminImport(crewDump());
  const d = crewDump();
  d.conversations[1]!.deleted = true;
  await memberImport(d);
  assert.deepEqual(people(CREW), [ADA, BOB, CLEO]);
});

// Three plain threads and three conversations, a day apart, oldest first.
function threeOfEach(): Dump {
  const d = sampleDump();
  const at = (i: number) => T0 + i * DAY;
  d.threads[700] = [0, 1, 2].map((i) => ({ ...d.threads[700]![1]!, id: 1100 + i, posted_ts: at(i), last_updated_ts: at(i), system_message: null }));
  d.comments = { 1100: [], 1101: [], 1102: [], 1002: [] };
  d.conversations = [0, 1, 2].map((i) => ({ ...d.conversations[0]!, id: 3100 + i, last_active_ts: at(i), last_obj_index: 0 }));
  d.messages = Object.fromEntries([0, 1, 2].map((i) => [3100 + i, [{ ...sampleDump().messages[3000]![0]!, id: 4100 + i, conversation_id: 3100 + i, posted_ts: at(i) }]]));
  return d;
}
const ALL_THREADS = [1002, 1100, 1101, 1102];
const ALL_CONVERSATIONS = [3100, 3101, 3102];

function without(d: Dump, i: number): Dump {
  d.threads[700] = d.threads[700]!.filter((t) => t.id !== 1100 + i);
  d.conversations = d.conversations.filter((c) => c.id !== 3100 + i);
  return d;
}

test('an old thread and conversation with new activity here survive a rerun that no longer lists them', async () => {
  await adminImport(threeOfEach());
  // The replies are gone again, so only the time of last activity says something happened here.
  const reply = localReply(1100, 1, T0 + 30 * DAY);
  const message = localMessage(3100, 1, T0 + 30 * DAY, BOB);
  run(db, 'UPDATE comments SET deleted = 1 WHERE id = ?', reply);
  run(db, 'UPDATE conversation_messages SET deleted = 1 WHERE id = ?', message);
  const r = await adminImport(without(threeOfEach(), 0));
  assert.deepEqual([liveThreads(), liveConversations()], [ALL_THREADS, ALL_CONVERSATIONS]);
  assert.deepEqual([r.counts.threads.deleted, r.counts.conversations.deleted], [0, 0]);
});

test('a thread or conversation with something written here is never hidden, even if Twist deleted it', async () => {
  await adminImport(threeOfEach());
  localReply(1101, 1, T0 + DAY + 60);
  const message = localMessage(3101, 1, T0 + DAY + 60, BOB);
  const r = await adminImport(without(threeOfEach(), 1));
  assert.deepEqual([liveThreads(), liveConversations()], [ALL_THREADS, ALL_CONVERSATIONS]);
  assert.equal(get('SELECT deleted FROM conversation_messages WHERE id = ?', message).deleted, 0);
  assert.deepEqual(r.notListed, { threads: 1, conversations: 1 });
});

test('a reply written here and sent to Twist by the sync counts as written here', async () => {
  await adminImport(threeOfEach());
  const reply = localReply(1101, 1, T0 + DAY + 60);
  run(db, "INSERT INTO import_id_map (source, workspace_id, kind, source_id, local_id, origin) VALUES ('twist', ?, 'comment', 2950, ?, 'hidoki')", WS, reply);
  await adminImport(threeOfEach());
  assert.equal(get('SELECT deleted FROM comments WHERE id = ?', reply).deleted, 0);
  await adminImport(without(threeOfEach(), 1));
  assert.deepEqual(liveThreads(), ALL_THREADS);
});

test('an empty conversation list hides nothing', async () => {
  await adminImport(threeOfEach());
  const r = await adminImport({ ...threeOfEach(), conversations: [] });
  assert.deepEqual(liveConversations(), ALL_CONVERSATIONS);
  assert.equal(get('SELECT count(*) AS n FROM conversation_messages WHERE deleted = 0').n, 3);
  assert.deepEqual(r.notListed, { threads: 0, conversations: 3 });
});

test('a delta run whose lists got shorter or empty deletes nothing older than what it lists', async () => {
  const outDir = mkdtempSync(path.join(root, 'delta-'));
  await adminImport(threeOfEach(), { outDir });
  const shorter = await adminImport(without(threeOfEach(), 0), { outDir, delta: T0 + 10 * DAY });
  assert.deepEqual([liveThreads(), liveConversations()], [ALL_THREADS, ALL_CONVERSATIONS]);
  assert.deepEqual(shorter.notListed, { threads: 1, conversations: 1 });
  const empty = threeOfEach();
  empty.threads[700] = [];
  empty.conversations = [];
  await adminImport(empty, { outDir, delta: T0 + 10 * DAY });
  assert.deepEqual([liveThreads(), liveConversations()], [ALL_THREADS, ALL_CONVERSATIONS]);
});

test('control: a delta run still removes one missing between others that are listed', async () => {
  const outDir = mkdtempSync(path.join(root, 'delta-'));
  await adminImport(threeOfEach(), { outDir });
  const r = await adminImport(without(threeOfEach(), 1), { outDir, delta: T0 + 10 * DAY });
  assert.deepEqual([liveThreads(), liveConversations()], [[1002, 1100, 1102], [3100, 3102]]);
  assert.deepEqual(r.notListed, { threads: 0, conversations: 0 });
});

test('older comments and messages stay when Twist returns only newer ones with a count to match', async () => {
  await adminImport(crewDump());
  const d = crewDump();
  d.comments[1000] = d.comments[1000]!.slice(2);
  Object.assign(d.threads[700]![0]!, { comment_count: 1 });
  d.comments[1000]![0]!.obj_index = 2;
  const r = await adminImport(d);
  assert.deepEqual(idsOf('SELECT id FROM comments WHERE thread_id = 1000 AND deleted = 0 ORDER BY id'), [2000, 2002]);
  assert.deepEqual(r.missing.comments, 2);
  assert.equal(r.complete, false);
});

test('a rerun that no longer lists earlier threads and conversations says how many, and still counts as done', async () => {
  const first = await adminImport(threeOfEach());
  assert.deepEqual(first.notListed, { threads: 0, conversations: 0 }, 'control');
  const r = await adminImport(without(without(threeOfEach(), 0), 1));
  assert.deepEqual([r.complete, r.notListed], [true, { threads: 2, conversations: 2 }]);
  const own = await memberImport(without(threeOfEach(), 0));
  assert.deepEqual([own.complete, own.notListed.conversations], [true, 1]);
  const admins = await memberImport(threeOfEach(), ADA);
  assert.deepEqual(admins.notListed, { threads: 0, conversations: 0 }, "an admin's own import doesn't list public channels, so says nothing about them");
});

test('a delta run deletes nothing from a list Twist is known to leave threads out of', async () => {
  const outDir = mkdtempSync(path.join(root, 'delta-'));
  await adminImport(threeOfEach(), { outDir });
  const found = { ...threeOfEach().threads[700]![0]!, id: 1301, title: 'Unlisted 1301' };
  const r = await adminImport(without(threeOfEach(), 1), { outDir, delta: T0 + 10 * DAY, unlisted: [found], inbox: [{ id: 1301, channel_id: 700, last_updated_ts: T0 }] });
  assert.deepEqual(liveThreads(), [...ALL_THREADS, 1301]);
  assert.deepEqual([r.complete, r.notListed.threads], [false, 1]);
});

// Threads 1301 (in the inbox), 1302 (unread) and 1303 (linked) exist, but no listing has them. 1304 was
// deleted, 1305 is in a channel that isn't exported, and 1306 is only linked from 1303.
function hiding(d: Dump, channel: number, body: Row) {
  const t = { ...d.threads[700]![1]!, channel_id: channel, system_message: null };
  const unlisted = [1301, 1302, 1303, 1305, 1306].map((id) => ({ ...t, id, title: 'Unlisted ' + id, posted_ts: T0 - DAY, last_updated_ts: T0 - DAY, ...(id === 1305 ? { channel_id: 799 } : {}) }));
  Object.assign(unlisted[2]!, { comment_count: 1, last_obj_index: 0 });
  d.comments[1303] = [{ ...d.comments[1000]![0]!, id: 2300, thread_id: 1303, channel_id: channel, obj_index: 0, posted_ts: T0 - DAY, reactions: {}, content: 'see twist-thread://1306' }];
  const link = (id: number) => 'https://twist.com/a/900/ch/' + channel + '/t/' + id + '/';
  body.content = [link(1303), link(1303), link(1304), 'https://twist.com/a/900/inbox/t/1305/', 'https://twist.com/a/1/ch/' + channel + '/t/1399/', 'https://twist.com/a/900/ch/799/t/1398/'].join(' ');
  return { unlisted, inbox: [{ id: 1301, channel_id: channel, last_updated_ts: T0 }], unread: [{ thread_id: 1302, channel_id: channel, obj_index: 0 }], calls: [] as string[] };
}

test('threads Twist leaves out of its list are found through the inbox, unread threads and links, and imported', async () => {
  const d = sampleDump();
  const o = hiding(d, 700, d.messages[3000]![0]!);
  const r = await adminImport(d, o);
  assert.deepEqual(idsOf("SELECT id FROM threads WHERE title LIKE 'Unlisted%' ORDER BY id"), [1301, 1302, 1303, 1306]);
  assert.equal(get('SELECT count(*) AS n FROM comments WHERE thread_id = 1303').n, 1);
  assert.deepEqual(o.calls.sort(), ['getone 1301', 'getone 1302', 'getone 1303', 'getone 1304', 'getone 1305', 'getone 1306'], 'each is fetched once');
  assert.equal(r.complete, false);
  assert.deepEqual(r.incomplete, ['1 channels have incomplete thread lists']);
  const again = await adminImport(sampleDump());
  assert.deepEqual([again.complete, again.notListed], [true, { threads: 4, conversations: 0 }]);
  assert.equal(liveThreads().length, 7);
});

test("a member's own import finds them in the private channels it brings, and nowhere else", async () => {
  const d = sampleDump();
  d.users[2]!.removed = false;
  await adminImport(d);
  d.channels.push({ ...d.channels[1]!, id: 710, name: 'Secret', creator: BOB, archived: false, user_ids: [BOB, GINA] });
  d.threads[710] = [];
  const o = hiding(d, 710, d.messages[3000]![0]!);
  o.unlisted[3]!.channel_id = 701;
  const r = await memberImport(d, BOB, o);
  assert.deepEqual(rows("SELECT id, channel_id FROM threads WHERE title LIKE 'Unlisted%' ORDER BY id"), [1301, 1302, 1303, 1306].map((id) => ({ id, channel_id: 710 })));
  assert.equal(o.calls.length, 6);
  assert.deepEqual(r.incomplete, ['1 channels have incomplete thread lists']);
});

test('control: links to deleted threads leave the import complete, and one Twist cannot check does not', async () => {
  const d = sampleDump();
  d.messages[3000]![0]!.content = 'https://twist.com/a/900/ch/700/t/1304/';
  const calls: string[] = [];
  assert.deepEqual([(await adminImport(d, { calls })).incomplete, calls], [[], ['getone 1304']]);
  assert.match((await adminImport(d, { status: { 1304: 401 } })).incomplete.join(), /unlistedThreads is partial/);
});

test('control: a thread started while the export ran is not one Twist left out', async () => {
  const d = sampleDump();
  const now = Math.floor(Date.now() / 1000);
  const fresh = { ...d.threads[700]![1]!, id: 1301, posted_ts: now + 5, last_updated_ts: now + 5 };
  const r = await adminImport(d, { unlisted: [fresh], unread: [{ thread_id: 1301, channel_id: 700, obj_index: -1 }] });
  assert.deepEqual([r.complete, r.incomplete], [true, []]);
});

test('a found thread survives a delta run and keeps the import incomplete', async () => {
  const outDir = mkdtempSync(path.join(root, 'delta-'));
  const d = sampleDump();
  const o = hiding(d, 700, d.messages[3000]![0]!);
  await adminImport(d, { ...o, outDir });
  const r = await adminImport(d, { ...o, inbox: [], unread: [], outDir, delta: T0 + 10 * DAY });
  assert.deepEqual(idsOf("SELECT id FROM threads WHERE title LIKE 'Unlisted%' AND deleted = 0 ORDER BY id"), [1301, 1302, 1303, 1306]);
  assert.equal(r.complete, false);
});

test('a delta run checks a found thread again even when nothing mentions it any more', async () => {
  const outDir = mkdtempSync(path.join(root, 'delta-'));
  const found = { ...threeOfEach().threads[700]![2]!, id: 1301 };
  const calls: string[] = [];
  await adminImport(threeOfEach(), { outDir, unlisted: [found], inbox: [{ id: 1301, channel_id: 700, last_updated_ts: T0 }] });
  const r = await adminImport(threeOfEach(), { outDir, delta: T0 + 10 * DAY, unlisted: [found], calls });
  assert.deepEqual([calls.includes('getone 1301'), r.complete, liveThreads()], [true, false, [...ALL_THREADS, 1301]]);
  await adminImport(threeOfEach(), { outDir, delta: T0 + 10 * DAY });
  assert.deepEqual(liveThreads(), ALL_THREADS, 'control: once Twist says it is gone, it goes here too');
});

test('a low or absent comment count hides no missing comments', () => {
  const at = (...i: number[]) => i.map((obj_index) => ({ obj_index }));
  const cases: [Row, Row[], number][] = [
    [{ comment_count: 2, last_obj_index: 9 }, at(8, 9), 8],
    [{ last_obj_index: 9 }, at(8, 9), 8],
    [{ comment_count: 0, last_obj_index: 9 }, [], 10],
    [{ comment_count: null, last_obj_index: 2 }, [], 3],
    [{ comment_count: 5, last_obj_index: 9 }, at(8, 9), 8],
    [{ comment_count: 2, last_obj_index: 1 }, at(0, 1), 0],
    [{ comment_count: 0, last_obj_index: -1 }, [], 0],
    [{ comment_count: 10, last_obj_index: 9 }, at(0, 1), 8],
  ];
  assert.deepEqual(cases.map(([t, r]) => missingComments(t, r)), cases.map((c) => c[2]));
});

test('comments stay when a rerun returns none of them and Twist gives no count', async () => {
  await adminImport(sampleDump());
  const d = sampleDump();
  delete d.threads[700]![0]!.comment_count;
  d.comments[1000] = [];
  const r = await adminImport(d);
  assert.equal(get('SELECT count(*) AS n FROM comments WHERE thread_id = 1000 AND deleted = 0').n, 2);
  assert.equal(r.missing.comments, 3);
  Object.assign(d.threads[700]![0]!, { comment_count: 0, last_obj_index: -1 });
  await adminImport(d);
  assert.equal(get('SELECT count(*) AS n FROM comments WHERE thread_id = 1000 AND deleted = 0').n, 2, 'an empty list deletes nothing');
});

test('an admin rerun works around a reply or message written here in the position a new Twist one has', async () => {
  await adminImport(crewDump());
  const reply = localReply(1000, 4, T0 + 5 * DAY);
  const message = localMessage(CREW, 3, T0 + 5 * DAY);
  const d = crewDump();
  d.comments[1000]!.push({ ...d.comments[1000]![0]!, id: 2900, obj_index: 3, content: 'later', reactions: {}, posted_ts: T0 + DAY });
  Object.assign(d.threads[700]![0]!, { comment_count: 4, last_obj_index: 3 });
  d.messages[CREW]!.push({ ...d.messages[CREW]![0]!, id: 4900, obj_index: 3, content: 'crew 3', posted_ts: T0 + 6 * DAY });
  d.conversations[1]!.last_obj_index = 3;
  for (const pass of ['first', 'second']) {
    const r = await adminImport(d);
    assert.equal(r.complete, true, pass);
    assert.deepEqual(rows('SELECT id, obj_index FROM comments WHERE thread_id = 1000 ORDER BY obj_index'), [
      { id: 2000, obj_index: 1 }, { id: 2001, obj_index: 2 }, { id: 2002, obj_index: 3 }, { id: reply, obj_index: 4 }, { id: 2900, obj_index: 5 },
    ], pass);
    assert.deepEqual(messages(CREW).map((m) => [m.id, m.obj_index]), [[4300, 0], [4301, 1], [4302, 2], [message, 3], [4900, 4]], pass);
  }
  assert.equal(get("SELECT remote_index AS i FROM import_id_map WHERE kind = 'comment' AND source_id = 2900").i, 3, "Twist's own position is kept for sync");
});

test("a member's import does the same in a conversation", async () => {
  await adminImport(crewDump());
  const message = localMessage(CREW, 3, T0 + 5 * DAY);
  const d = crewDump();
  d.messages[CREW]!.push({ ...d.messages[CREW]![0]!, id: 4900, obj_index: 3, content: 'crew 3', posted_ts: T0 + 6 * DAY });
  d.conversations[1]!.last_obj_index = 3;
  await memberImport(d);
  assert.deepEqual(messages(CREW).map((m) => [m.id, m.obj_index]), [[4300, 0], [4301, 1], [4302, 2], [message, 3], [4900, 4]]);
});

test('posts written here while an import runs never take its ids, and its links still point at the right thread', async () => {
  // Another workspace already uses Twist's ids, so the import needs new ones.
  const owner = tx(db, () => insertUser(db, { email: 'other@example.com', name: 'Other', passwordHash: null }));
  const other = createWorkspace(db, 'Other', owner);
  const channel = get('SELECT default_channel_id AS id FROM workspaces WHERE id = ?', other).id;
  const thread = (id?: number) => tx(db, () => run(db, "INSERT INTO threads (id, workspace_id, channel_id, creator, title, content, posted_at, last_updated_at) VALUES (?, ?, ?, ?, 'Native', '', 1, 1)", id ?? nextId(db, 'threads'), other, channel, owner));
  const comment = (id?: number) => tx(db, () => run(db, "INSERT INTO comments (id, thread_id, channel_id, workspace_id, creator, content, posted_at, obj_index) SELECT ?, 1000, ?, ?, ?, 'native', 1, coalesce(max(obj_index), 0) + 1 FROM comments WHERE thread_id = 1000", id ?? nextId(db, 'comments'), channel, other, owner));
  const conversation = (id?: number) => tx(db, () => run(db, 'INSERT INTO conversations (id, workspace_id, creator, created_at, last_active_at) VALUES (?, ?, ?, 1, 1)', id ?? nextId(db, 'conversations'), other, owner));
  const message = (id?: number) => tx(db, () => run(db, "INSERT INTO conversation_messages (id, conversation_id, workspace_id, creator, content, posted_at, obj_index) SELECT ?, 3000, ?, ?, 'native', 1, coalesce(max(obj_index), -1) + 1 FROM conversation_messages WHERE conversation_id = 3000", id ?? nextId(db, 'conversation_messages'), other, owner));
  for (const id of [1000, 1001, 1002]) thread(id);
  for (const id of [2000, 2001, 2002]) comment(id);
  conversation(3000);
  for (const id of [4000, 4001]) message(id);
  const d = sampleDump();
  // Written before the thread it links to.
  d.threads[700]![0]!.content = 'see twist-thread://1002';
  const busy = () => {
    for (let i = 0; i < 5; i++) {
      thread();
      comment();
      conversation();
      message();
    }
  };
  const r = await adminImport(d, { load: { onProgress: (p) => void (['channels', 'threads', 'conversations'].includes(p.step) && busy()) } });
  assert.deepEqual([r.counts.threads.applied, r.counts.comments.applied, r.counts.messages.applied], [3, 3, 2]);
  const target = get("SELECT id, channel_id FROM threads WHERE title = 'Archived topic'");
  assert.equal(get("SELECT content FROM threads WHERE title = 'Launch plan'").content, 'see /w/900/ch/' + target.channel_id + '/t/' + target.id);
  const first = get("SELECT id, conversation_id FROM conversation_messages WHERE content LIKE 'Hey %'");
  assert.equal(get("SELECT content FROM conversation_messages WHERE content LIKE 'See %'").content, 'See https://chat.example.com/w/900/msg/' + first.conversation_id + '#m' + first.id);
  assert.ok(rows("SELECT * FROM threads WHERE title = 'Native'").length > 3, 'control: threads were added while it ran');
});

function secretDump(): Dump {
  const d = sampleDump();
  d.users[2]!.removed = false;
  d.channels.push({ ...d.channels[1]!, id: 710, name: 'Secret', creator: BOB, archived: false, user_ids: [BOB, GINA, CLEO] });
  d.threads[710] = [{ ...d.threads[700]![1]!, id: 1200, channel_id: 710, creator: BOB, title: 'Payroll', system_message: null, comment_count: 1, last_obj_index: 0 }];
  d.comments[1200] = [{ ...d.comments[1000]![0]!, id: 2200, thread_id: 1200, channel_id: 710, reactions: {} }];
  return d;
}

test('someone who has left the workspace is not put in a new private channel', async () => {
  await adminImport(secretDump());
  run(db, 'UPDATE workspace_users SET removed = 1 WHERE workspace_id = ? AND user_id = ?', WS, CLEO);
  await memberImport(secretDump());
  assert.deepEqual(idsOf('SELECT user_id AS id FROM channel_members WHERE channel_id = 710 ORDER BY user_id'), [BOB, GINA]);
});

test('a member removed from the workspace while their import runs gets nothing more', async () => {
  for (const step of ['channels', 'threads']) {
    db.close();
    db = openDb(':memory:');
    migrate(db);
    const d = secretDump();
    await adminImport(d);
    d.conversations.push({ ...d.conversations[0]!, id: 3500, user_ids: [BOB, GINA] });
    d.messages[3500] = [{ ...d.messages[3000]![0]!, id: 4500, conversation_id: 3500 }];
    await assert.rejects(memberImport(d, BOB, {
      load: { onProgress: (p) => void (p.step === step && run(db, 'UPDATE workspace_users SET removed = 1 WHERE workspace_id = ? AND user_id = ?', WS, BOB)) },
    }), /no longer in this workspace/, step);
    assert.equal(get('SELECT count(*) AS n FROM conversations WHERE id = 3500').n, 0, step);
    assert.equal(get('SELECT count(*) AS n FROM channels WHERE id = 710').n, step === 'channels' ? 0 : 1, step);
  }
});

test("someone removed from a private channel isn't told that others were added to it", async () => {
  await adminImport(secretDump());
  await memberImport(secretDump());
  run(db, 'DELETE FROM channel_members WHERE channel_id = 710 AND user_id = ?', BOB);
  run(db, 'INSERT INTO channel_members (channel_id, user_id, joined_at) VALUES (710, ?, 0)', ADA);
  const r = await memberImport(secretDump());
  assert.deepEqual(r.incomplete, ["you aren't a member here of 1 private channel, so nothing was added there"]);
});

test('a new conversation with someone who has no account here yet says so', async () => {
  await adminImport(sampleDump());
  const d = crewDump();
  d.conversations[1]!.user_ids = [ADA, BOB, 599];
  const r = await memberImport(d);
  assert.deepEqual(people(CREW), [ADA, BOB]);
  assert.match(r.incomplete.join('; '), /^1 person Twist lists in new conversations isn't in this workspace yet/);
});
