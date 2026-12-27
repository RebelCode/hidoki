import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { all, one, openDb, run } from '../db/db.ts';
import { migrate } from '../db/migrate.ts';
import { loadTwistDump } from '../importers/twist/load.ts';
import { sampleDump, writeDump, type Dump } from '../importers/twist/testdump.ts';
import { syncPair } from '../sync/twist/testkit.ts';
import { testConfig } from '../testing.ts';
import { passDays } from './erase-deleted.testkit.ts';

test('messages Twist lists as deleted arrive with their text; it is erased, and no later import brings it back', async () => {
  const db = openDb(':memory:');
  migrate(db);
  const root = mkdtempSync(path.join(tmpdir(), 'erase-twist-'));
  const config = testConfig({ dataDir: path.join(root, 'data') });
  const load = (d: Dump) => {
    const dumpDir = mkdtempSync(path.join(root, 'dump-'));
    writeDump(dumpDir, d);
    return loadTwistDump(db, { dumpDir, dataDir: config.dataDir, publicUrl: 'https://chat.example.com' });
  };
  try {
    const dump = () => {
      const d = sampleDump();
      const m = d.messages[3000]![0]!;
      d.messages[3000]!.push({ ...m, id: 4900, obj_index: 90, content: 'pangolin message', deleted: true, system_message: null });
      return d;
    };
    await load(dump());
    const message = () => one<any>(db, 'SELECT * FROM conversation_messages WHERE id = 4900');
    assert.deepEqual([message().deleted, message().content], [1, 'pangolin message'], 'the import keeps the text of a deleted message');

    const withFile = one<any>(db, "SELECT r.file_id, r.target_id, f.path FROM file_refs r JOIN files f ON f.id = r.file_id WHERE r.target_type = 'thread'");
    const file = path.join(config.dataDir, withFile.path);
    assert.ok(existsSync(file), 'control: the thread has a file');
    const text = one<any>(db, 'SELECT title, content FROM threads WHERE id = ?', withFile.target_id);
    run(db, 'UPDATE threads SET deleted = 1 WHERE id = ?', withFile.target_id);
    const comments = one<any>(db, 'SELECT count(*) AS n FROM comments WHERE thread_id = ?', withFile.target_id).n;
    assert.ok(comments > 0, 'control: the thread has comments');

    const done = await passDays({ db, config }, 31);
    assert.equal(done.threads, 1);
    assert.ok(done.messages >= 1 && done.files >= 1);
    assert.equal(existsSync(file), false);
    const state = () => ({
      message: message(),
      thread: { ...one<any>(db, 'SELECT title, content, attachments, deleted FROM threads WHERE id = ?', withFile.target_id) },
      live: one<any>(db, "SELECT count(*) AS n FROM comments WHERE thread_id = ? AND (deleted = 0 OR content != '')", withFile.target_id).n,
      rows: one<any>(db, 'SELECT count(*) AS n FROM comments WHERE thread_id = ?', withFile.target_id).n,
      refs: one<any>(db, "SELECT count(*) AS n FROM file_refs WHERE target_type = 'thread' AND target_id = ?", withFile.target_id).n,
      found: all(db, "SELECT ref_id FROM search WHERE kind = 'thread' AND ref_id = ?", withFile.target_id).length,
    });
    const erased = state();
    assert.deepEqual([erased.message.content, erased.thread, erased.live, erased.rows, erased.refs], ['', { title: '', content: '', attachments: '[]', deleted: 1 }, 0, comments, 0]);

    // Twist still has all of it, the thread not even as deleted, plus a new comment in it.
    const again = dump();
    const source = one<any>(db, "SELECT source_id AS id FROM import_id_map WHERE kind = 'thread' AND local_id = ?", withFile.target_id).id;
    again.comments[source]!.push({ ...again.comments[source]![0]!, id: 2999, obj_index: 91, content: 'pangolin comment', system_message: null });
    await load(again);
    assert.ok(text.content, 'control: there was text to bring back');
    assert.deepEqual({ ...state(), message: { ...message(), version: 0 } }, { ...erased, rows: comments + 1, message: { ...erased.message, version: 0 } });
    // The import copied the file again for a post that can't show it, so it goes a day later.
    assert.equal((await passDays({ db, config }, 1)).files >= 1, true);
    assert.equal(existsSync(file), false);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('Twist sync after an erase: edits there stay out, a new reply too, and nothing is sent to Twist', async () => {
  const p: any = await syncPair();
  try {
    const t = (await p.twist('threads/add', { channel_id: p.chB.id, title: 'Tapir', content: 'tapir body' })).json;
    const c = (await p.twist('comments/add', { thread_id: t.id, content: 'tapir reply' })).json;
    await p.cycle();
    const local = one<any>(p.a.db, "SELECT local_id AS id FROM import_id_map WHERE kind = 'thread' AND source_id = ?", t.id).id;
    const reply = one<any>(p.a.db, "SELECT local_id AS id FROM import_id_map WHERE kind = 'comment' AND source_id = ?", c.id).id;
    // Deleted here in a way that never reached Twist, so Twist keeps sending it.
    run(p.a.db, 'UPDATE threads SET deleted = 1 WHERE id = ?', local);
    assert.equal((await passDays(p.a.deps, 31)).threads, 1);
    await p.twist('comments/update', { id: c.id, content: 'tapir reply edited' });
    await p.twist('threads/update', { id: t.id, title: 'Tapir two', content: 'tapir edited' });
    await p.twist('comments/add', { thread_id: t.id, content: 'tapir new' });
    p.engine.options.sweepEvery = 1;
    const r = await p.cycle();
    assert.equal(r.ok, true, r.error);
    assert.deepEqual({ ...one<any>(p.a.db, 'SELECT title, content, deleted FROM threads WHERE id = ?', local) }, { title: '', content: '', deleted: 1 });
    assert.equal(one<any>(p.a.db, 'SELECT content FROM comments WHERE id = ?', reply).content, '');
    assert.equal(one<any>(p.a.db, "SELECT count(*) AS n FROM comments WHERE content LIKE '%tapir%'").n, 0);
    assert.equal(one<any>(p.a.db, 'SELECT count(*) AS n FROM twist_outbox').n, 0);
    assert.equal(one<any>(p.b.db, 'SELECT content FROM threads WHERE id = ?', t.id).content, 'tapir edited', 'Twist keeps its own copy');
  } finally {
    p.cleanup();
  }
});
