import assert from 'node:assert/strict';
import { test } from 'node:test';
import { one, run, tx } from '../../db/db.ts';
import { codeMigrations } from '../../db/migrations/code.ts';
import { twistParts } from '../../importers/twist/files-backfill.ts';
import { localHash } from './hash.ts';
import { enqueueTwist } from './outbox.ts';
import { syncPair } from './testkit.ts';

// The fake Twist is a second app behind routeFetch; nothing leaves the process.

const LABELLED = '> Ada Admin via Hidoki: > the plan\n\nsounds good';
const CLEAN = '> the plan\n\nsounds good';
const migration89 = codeMigrations.find((m) => m.version === 89)!;

// A Twist quote reply pulled before labels were stripped: the stored text and its baseline both carry the label.
async function pulledBeforeTheFix() {
  const calls: string[] = [];
  const p = await syncPair({ hook: async (path, init, send) => (calls.push(path), send()) });
  const thread = (await p.B.admin.post(`/channels/${p.chB.id}/threads`, { title: 'Plan', content: 'x' })).json.thread;
  const posted = await Promise.all([1, 2].map(async () => (await p.B.admin.post(`/threads/${thread.id}/comments`, { content: LABELLED })).json.comment.id as number));
  await p.cycle();
  const local = posted.map((twistId) => one<{ local_id: number }>(p.a.db, "SELECT local_id FROM import_id_map WHERE kind = 'comment' AND source_id = ?", twistId)!.local_id);
  for (const id of local) {
    assert.equal(one<{ content: string }>(p.a.db, 'SELECT content FROM comments WHERE id = ?', id)!.content, CLEAN, 'a pull today strips the label');
    run(p.a.db, 'UPDATE comments SET content = ? WHERE id = ?', LABELLED, id);
    const row = one<Record<string, unknown>>(p.a.db, 'SELECT * FROM comments WHERE id = ?', id)!;
    run(p.a.db, "UPDATE import_id_map SET local_hash = ? WHERE kind = 'comment' AND local_id = ?", localHash(row), id);
  }
  return { p, calls, local, posted };
}

const twistText = (p: Awaited<ReturnType<typeof syncPair>>, id: number) => one<{ content: string }>(p.b.db, 'SELECT content FROM comments WHERE id = ?', id)!.content;

const parts = (p: Awaited<ReturnType<typeof syncPair>>, id: number) =>
  twistParts(p.a.db, p.ws, 'comment', one<Record<string, unknown>>(p.a.db, 'SELECT * FROM comments WHERE id = ?', id)!);

test('migration 89 cleans pulled quote replies, keeps their text counted as what Twist sent, and the next sync cycles send nothing to Twist', async () => {
  const { p, calls, local, posted } = await pulledBeforeTheFix();
  try {
    tx(p.a.db, () => migration89.up!(p.a.db, {}));
    for (const id of local) {
      assert.equal(one<{ content: string }>(p.a.db, 'SELECT content FROM comments WHERE id = ?', id)!.content, CLEAN);
      assert.equal(parts(p, id).text, true, 'the baseline moved with the text');
    }
    assert.equal(one<{ n: number }>(p.a.db, "SELECT count(*) AS n FROM twist_outbox WHERE kind = 'comment'")!.n, 0, 'nothing queued for Twist');
    calls.length = 0;
    await p.cycle();
    await p.cycle();
    assert.ok(calls.length > 0, 'the cycles did talk to Twist');
    assert.deepEqual(calls.filter((c) => !/\/get[a-z_]*$/.test(c)), [], 'only reads went to Twist');
    for (const id of posted) assert.equal(twistText(p, id), LABELLED, 'the Twist message is as its author wrote it');
  } finally {
    p.cleanup();
  }
});

test('control: the same checks see a write when one happens, and a cleanup that left the baseline behind reads as a local edit', async () => {
  const { p, calls, local, posted } = await pulledBeforeTheFix();
  try {
    run(p.a.db, 'UPDATE comments SET content = ? WHERE id = ?', CLEAN, local[0]!);
    assert.equal(parts(p, local[0]!).text, false);
    enqueueTwist(p.a.db, p.ws, { kind: 'comment', localId: local[0]!, op: 'update', userId: p.A.user.id });
    calls.length = 0;
    await p.cycle();
    assert.equal(calls.filter((c) => c.endsWith('comments/update')).length, 1);
    assert.notEqual(twistText(p, posted[0]!), LABELLED);
  } finally {
    p.cleanup();
  }
});

test('migration 89 leaves posts written here, and posts with an edit still to push, as they are', async () => {
  const { p, local } = await pulledBeforeTheFix();
  try {
    // One with a local edit waiting: its baseline no longer matches the stored text.
    run(p.a.db, 'UPDATE comments SET content = ? WHERE id = ?', LABELLED + ' (edited)', local[0]!);
    // One written here and pushed: its map row's origin is this app.
    run(p.a.db, "UPDATE import_id_map SET origin = 'hidoki' WHERE kind = 'comment' AND local_id = ?", local[1]!);
    const own = (await p.A.admin.post(`/threads/${one<{ thread_id: number }>(p.a.db, 'SELECT thread_id FROM comments WHERE id = ?', local[0]!)!.thread_id}/comments`, { content: LABELLED })).json.comment.id as number;
    tx(p.a.db, () => migration89.up!(p.a.db, {}));
    const content = (id: number) => one<{ content: string }>(p.a.db, 'SELECT content FROM comments WHERE id = ?', id)!.content;
    assert.equal(content(local[0]!), LABELLED + ' (edited)');
    assert.equal(content(local[1]!), LABELLED);
    assert.equal(content(own), LABELLED, 'a post never synced is not touched');
  } finally {
    p.cleanup();
  }
});
