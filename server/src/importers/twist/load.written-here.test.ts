import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { now, one, openDb, run } from '../../db/db.ts';
import { migrate } from '../../db/migrate.ts';
import { LOCAL_ORIGIN, putMap } from '../../sync/twist/store.ts';
import { exportWorkspace } from './export.ts';
import { loadTwistDump } from './load.ts';
import { sampleDump, type Dump } from './testdump.ts';
import { fakeTwist, noDownloads } from './testtwist.ts';

const WS = 900;
const [ADA, BOB] = [501, 502];

test('a rerun after two-way sync keeps posts written here, polls included, as they are', async () => {
  const db = openDb(':memory:');
  migrate(db);
  const root = mkdtempSync(path.join(tmpdir(), 'twist-written-'));
  const load = async (d: Dump) => {
    const outDir = mkdtempSync(path.join(root, 'all-'));
    await exportWorkspace({ token: 't', outDir, fetch: fakeTwist(d, { me: ADA }).fetch, baseDelayMs: 1, downloadOptions: noDownloads });
    return loadTwistDump(db, { dataDir: path.join(root, 'data'), publicUrl: 'https://chat.example.com', dumpDir: outDir });
  };
  try {
    await load(sampleDump());
    const at = now() - 60;
    const POLL = 'Poll: Which day?\n- Tuesday\n- Friday';
    const content = 'Pick a day\n\n' + POLL;
    const parts = (id: number) => JSON.stringify([{ type: 'poll', pollId: id, question: 'Which day?', options: ['Tuesday', 'Friday'], text: 'Pick a day' }]);
    run(db, "INSERT INTO threads (id, workspace_id, channel_id, creator, title, content, posted_at, last_updated_at, parts) VALUES (9000, ?, 700, ?, 'Offsite', ?, ?, ?, ?)", WS, BOB, content, at, at, parts(1));
    run(db, 'INSERT INTO comments (id, thread_id, channel_id, workspace_id, creator, content, posted_at, obj_index, parts) VALUES (9001, 9000, 700, ?, ?, ?, ?, 1, ?)', WS, BOB, content, at, parts(2));
    const conversation = one<{ id: number; last: number }>(db, 'SELECT id, last_obj_index AS last FROM conversations WHERE id = 3000')!;
    run(db, 'INSERT INTO conversation_messages (id, conversation_id, workspace_id, creator, content, posted_at, obj_index, parts) VALUES (9002, 3000, ?, ?, ?, ?, ?, ?)', WS, BOB, content, at, conversation.last + 1, parts(3));
    for (const [kind, source, local] of [['thread', 1900, 9000], ['comment', 2900, 9001], ['message', 4900, 9002]] as const) putMap(db, WS, kind, source, local, { origin: LOCAL_ORIGIN });

    // In Twist they were posted by the account the sync runs as, with the author's name in front.
    const d = sampleDump();
    const sent = { content: '**Bob:** ' + content, creator: ADA, posted_ts: at, reactions: {}, direct_mentions: [], system_message: null };
    d.threads[700]!.push({ ...d.threads[700]![1]!, ...sent, id: 1900, title: 'Offsite', last_updated_ts: at, comment_count: 2, last_obj_index: 1, closed: true });
    const comment = { ...d.comments[1000]![0]!, thread_id: 1900, channel_id: 700 };
    d.comments[1900] = [{ ...comment, ...sent, id: 2900, obj_index: 0 }, { ...comment, id: 2901, obj_index: 1, posted_ts: at + 1, content: 'Written in Twist', reactions: {}, direct_mentions: [] }];
    d.messages[3000]!.push({ ...d.messages[3000]![0]!, ...sent, id: 4900, obj_index: conversation.last + 1 });
    d.conversations[0]!.last_obj_index = conversation.last + 1;
    await load(d);

    for (const [table, id] of [['threads', 9000], ['comments', 9001], ['conversation_messages', 9002]] as const) {
      const row = one<{ creator: number; content: string; parts: string; deleted: number }>(db, `SELECT creator, content, parts, deleted FROM ${table} WHERE id = ?`, id)!;
      assert.deepEqual([row.creator, row.content, JSON.parse(row.parts)[0].text, row.deleted], [BOB, content, 'Pick a day', 0], table);
    }
    assert.deepEqual({ ...one<object>(db, 'SELECT closed, comment_count, last_obj_index FROM threads WHERE id = 9000') }, { closed: 1, comment_count: 2, last_obj_index: 2 });
    assert.equal(one<{ content: string }>(db, 'SELECT content FROM comments WHERE id = 2901 AND thread_id = 9000')?.content, 'Written in Twist', 'control: new replies from Twist still come in');
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});