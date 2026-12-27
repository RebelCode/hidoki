import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { one, openDb, type DB } from '../../db/db.ts';
import { migrate } from '../../db/migrate.ts';
import { exportConversations } from './export-conversations.ts';
import { exportWorkspace } from './export.ts';
import { loadTwistDump } from './load.ts';
import { sampleDump, type Dump } from './testdump.ts';
import { fakeTwist, noDownloads } from './testtwist.ts';

const DAY = 86_400;
const JAN = Date.UTC(2026, 0, 10) / 1000;
const CUT = Date.UTC(2026, 10, 22) / 1000;

let db: DB;
let root: string;
beforeEach(() => {
  db = openDb(':memory:');
  migrate(db);
  root = mkdtempSync(path.join(tmpdir(), 'twist-short-'));
});
afterEach(() => {
  db.close();
  rmSync(root, { recursive: true, force: true });
});

// A year of posts: one thread and one conversation each run from January past the cutoff, and one of
// each went quiet in spring.
function yearDump(): Dump {
  const d = sampleDump();
  const thread = { ...d.threads[700]![1]!, system_message: null };
  const comment = d.comments[1000]![0]!;
  const message = d.messages[3000]![0]!;
  const at = [JAN + DAY, JAN + 60 * DAY, JAN + 120 * DAY, CUT, CUT + 5 * DAY];
  const replies = (threadId: number, first: number, times: number[]) =>
    times.map((posted_ts, i) => ({ ...comment, id: first + i, thread_id: threadId, obj_index: i, posted_ts, reactions: {} }));
  const messages = (convId: number, first: number, times: number[]) =>
    times.map((posted_ts, i) => ({ ...message, id: first + i, conversation_id: convId, obj_index: i, posted_ts, reactions: {} }));
  const early = at.slice(0, 2);
  d.threads = {
    700: [
      { ...thread, id: 1000, posted_ts: JAN, last_updated_ts: at[4], comment_count: 5, last_obj_index: 4 },
      { ...thread, id: 1001, posted_ts: JAN, last_updated_ts: early[1], comment_count: 2, last_obj_index: 1 },
    ],
    701: [],
  };
  d.comments = { 1000: replies(1000, 2000, at), 1001: replies(1001, 2100, early) };
  d.conversations = [
    { ...d.conversations[0]!, id: 3000, created_ts: JAN, last_active_ts: at[4], last_obj_index: 4 },
    { ...d.conversations[0]!, id: 3001, created_ts: JAN, last_active_ts: early[1], last_obj_index: 1 },
  ];
  d.messages = { 3000: messages(3000, 4000, at), 3001: messages(3001, 4100, early) };
  return d;
}

async function importAll(d: Dump, since?: number, outDir = mkdtempSync(path.join(root, 'dump-'))) {
  const twist = fakeTwist(d, { me: 501, since });
  const manifest = await exportWorkspace({ token: 't', outDir, fetch: twist.fetch, baseDelayMs: 1, pageSize: 3, downloadOptions: noDownloads });
  const result = await loadTwistDump(db, { dumpDir: outDir, dataDir: path.join(root, 'data'), publicUrl: 'https://chat.example.com' });
  return { manifest, result, outDir, twist };
}

async function importMine(d: Dump, since?: number) {
  const outDir = mkdtempSync(path.join(root, 'mine-'));
  const exported = await exportConversations({ token: 't', outDir, fetch: fakeTwist(d, { me: 501, since }).fetch, pageSize: 3 });
  const result = await loadTwistDump(db, { dumpDir: outDir, dataDir: path.join(root, 'data'), publicUrl: 'https://chat.example.com', workspaceId: 900 });
  return { exported, result };
}

test('control: a Twist that returns everything imports as complete, for the workspace and for one member', async () => {
  const { manifest, result } = await importAll(yearDump());
  assert.deepEqual([result.counts.comments.applied, result.counts.messages.applied], [7, 7]);
  assert.deepEqual([result.complete, result.incomplete], [true, []]);
  assert.deepEqual([manifest.verification.comments.missing, manifest.verification.messages.missing], [0, 0]);
  const mine = await importMine(yearDump());
  assert.deepEqual([mine.exported.complete, mine.result.complete, mine.result.counts.messages.applied], [true, true, 7]);
});

test('a Twist that returns only the last month makes the workspace import incomplete, with counts and the date', async () => {
  const { manifest, result } = await importAll(yearDump(), CUT);
  assert.equal(manifest.status, 'partial');
  assert.deepEqual([result.counts.comments.applied, result.counts.messages.applied], [2, 2]);
  assert.equal(result.complete, false);
  assert.deepEqual(result.missing, { comments: 5, messages: 5, since: CUT });
  assert.deepEqual(result.incomplete, ['5 comments and 5 messages are missing; the Twist account only returned comments and messages posted since 22 November 2026']);
});

test("a member's own import says the same about their conversations", async () => {
  await importAll({ ...yearDump(), conversations: [], messages: {} });
  const { exported, result } = await importMine(yearDump(), CUT);
  assert.equal(exported.complete, false);
  assert.equal(result.complete, false);
  assert.deepEqual(result.incomplete, ['5 messages are missing; the Twist account only returned comments and messages posted since 22 November 2026']);
});

test('a run over the same export directory fetches the short units again and completes once Twist returns them', async () => {
  const first = await importAll(yearDump(), CUT);
  const second = await importAll(yearDump(), undefined, first.outDir);
  assert.equal(second.manifest.incomplete.comments?.[1000], undefined);
  assert.deepEqual([second.result.complete, second.result.incomplete], [true, []]);
  assert.equal(one<{ n: number }>(db, 'SELECT count(*) AS n FROM comments')!.n, 7);
  assert.equal(one<{ n: number }>(db, 'SELECT count(*) AS n FROM conversation_messages')!.n, 7);
});

test('deleted posts, late replies and stale counts are not a shortage', async () => {
  const d = yearDump();
  // Listed as tombstones, and counted.
  d.comments[1000]![0]!.deleted = true;
  d.messages[3000]![0]!.deleted = true;
  // No longer listed: Twist dropped it from the count, or left a hole between two messages.
  d.comments[1000]!.splice(1, 1);
  d.threads[700]![0]!.comment_count = 4;
  d.messages[3000]!.splice(2, 1);
  // A reply posted after the thread was listed, and a count that's one too high.
  d.comments[1001]!.push({ ...d.comments[1001]![1]!, id: 2199, obj_index: 2 });
  d.threads[700]!.push({ ...d.threads[700]![1]!, id: 1002, comment_count: 2, last_obj_index: 0 });
  d.comments[1002] = [{ ...d.comments[1001]![0]!, id: 2200, thread_id: 1002 }];
  const { manifest, result } = await importAll(d);
  assert.deepEqual([result.counts.comments.applied, result.counts.messages.applied], [8, 6]);
  assert.deepEqual([result.complete, result.incomplete, manifest.incomplete.comments, manifest.incomplete.messages], [true, [], {}, {}]);
});

test('posts missing from the middle of the history are counted, without claiming a date', async () => {
  const d = yearDump();
  d.comments[1000]!.splice(3, 2);
  d.threads[700]![0]!.last_updated_ts = CUT + 5 * DAY;
  const { result } = await importAll(d);
  assert.deepEqual(result.missing, { comments: 2, messages: 0, since: null });
  assert.deepEqual(result.incomplete, ['2 comments are missing']);
});

test('one unrelated short thread does not hide the date everything else points to', async () => {
  const d = yearDump();
  d.comments[1003] = [];
  for (let i = 0; i < 60; i++) d.comments[1003]!.push({ ...d.comments[1001]![0]!, id: 5000 + i, thread_id: 1003, obj_index: i, posted_ts: JAN + i * 3600 });
  d.threads[700]!.push({ ...d.threads[700]![1]!, id: 1003, comment_count: 60, last_obj_index: 59, last_updated_ts: JAN + 60 * 3600 });
  d.comments[1004] = [{ ...d.comments[1001]![0]!, id: 5100, thread_id: 1004, posted_ts: CUT + DAY }];
  d.threads[700]!.push({ ...d.threads[700]![1]!, id: 1004, posted_ts: CUT + DAY, last_updated_ts: CUT + 2 * DAY, comment_count: 2, last_obj_index: 1 });
  const { result } = await importAll(d, CUT);
  assert.deepEqual(result.missing, { comments: 66, messages: 5, since: CUT });
});
