import assert from 'node:assert/strict';
import { test } from 'node:test';
import { all, now, one, run } from '../../db/db.ts';
import { syncPair } from './testkit.ts';

test('a Twist system event arrives as a system row, not a blank post', async () => {
  const p: any = await syncPair();
  const t = (await p.A.admin.post(`/channels/${p.chA.id}/threads`, { title: 'Synced', content: 'body' })).json.thread;
  await p.cycle();
  const rt = one<any>(p.a.db, "SELECT source_id FROM import_id_map WHERE kind = 'thread' AND local_id = ?", t.id).source_id;
  await p.B.admin.post(`/threads/${rt}/close`);
  run(p.b.db, 'UPDATE threads SET last_updated_at = ? WHERE id = ?', now() + 5, rt);
  const remote = all<any>(p.b.db, 'SELECT system_message FROM comments WHERE thread_id = ? AND system_message IS NOT NULL', rt);
  assert.equal(remote.length, 1, 'control: Twist wrote its close row');
  await p.cycle();
  await p.cycle();
  const rows = all<any>(p.a.db, 'SELECT content, system_message FROM comments WHERE thread_id = ?', t.id);
  const pulled = rows.find((r) => r.system_message && JSON.parse(r.system_message).type === 'THREAD_CLOSED');
  assert.ok(pulled, 'pulled with its system message: ' + JSON.stringify(rows));
  const sm = JSON.parse(pulled.system_message);
  assert.equal(sm.initiatorId, p.A.user.id, 'Twist user ids map to local ones');
  assert.equal(rows.filter((r) => !r.system_message && !r.content).length, 0, 'no blank posts');
  assert.equal(one<any>(p.a.db, 'SELECT comment_count AS n FROM threads WHERE id = ?', t.id).n, 0, 'system rows are not counted');
  p.cleanup();
});

test('Twist echoing a change made here pairs with the row already written, no second row', async () => {
  const p: any = await syncPair();
  const t = (await p.A.admin.post(`/channels/${p.chA.id}/threads`, { title: 'Synced', content: 'body' })).json.thread;
  await p.cycle();
  const rt = one<any>(p.a.db, "SELECT source_id FROM import_id_map WHERE kind = 'thread' AND local_id = ?", t.id).source_id;
  await p.A.admin.patch(`/threads/${t.id}`, { title: 'Renamed' });
  for (let i = 0; i < 3; i++) {
    await p.cycle();
    run(p.b.db, 'UPDATE threads SET last_updated_at = ? WHERE id = ?', now() + 5, rt);
  }
  assert.equal(all<any>(p.b.db, 'SELECT 1 FROM comments WHERE thread_id = ? AND system_message IS NOT NULL', rt).length, 1, 'control: Twist wrote its rename row');
  const renames = all<any>(p.a.db, "SELECT id FROM comments WHERE thread_id = ? AND json_extract(system_message, '$.type') = 'THREAD_TITLE_UPDATED'", t.id);
  assert.equal(renames.length, 1);
  assert.ok(one(p.a.db, "SELECT 1 FROM import_id_map WHERE kind = 'comment' AND local_id = ?", renames[0].id), 'the native row is paired with the Twist one');
  p.cleanup();
});
