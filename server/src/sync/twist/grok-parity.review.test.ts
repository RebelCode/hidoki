import assert from 'node:assert/strict';
import { test } from 'node:test';
import { all, now, one, run } from '../../db/db.ts';
import { syncPair } from './testkit.ts';

const remoteOf = (p: any, local: number) => one<any>(p.a.db, "SELECT source_id FROM import_id_map WHERE kind = 'thread' AND local_id = ?", local).source_id as number;
const mappedTo = (p: any, local: number) => one<any>(p.a.db, "SELECT source_id FROM import_id_map WHERE kind = 'comment' AND local_id = ?", local)?.source_id ?? null;
const holdOutbox = (p: any) => run(p.a.db, "UPDATE twist_outbox SET status = 'done' WHERE status IN ('pending', 'paused')");

function twistSystemRow(p: any, remoteThread: number, sm: Record<string, unknown>): number {
  const th = one<any>(p.b.db, 'SELECT * FROM threads WHERE id = ?', remoteThread);
  const id = one<any>(p.b.db, 'SELECT coalesce(max(id), 0) + 1 AS id FROM comments').id as number;
  run(p.b.db,
    "INSERT INTO comments (id, thread_id, channel_id, workspace_id, creator, content, posted_at, obj_index, system_message) VALUES (?, ?, ?, ?, ?, '', ?, ?, ?)",
    id, remoteThread, th.channel_id, th.workspace_id, p.B.user.id, now(), th.last_obj_index + 1, JSON.stringify(sm));
  run(p.b.db, 'UPDATE threads SET last_obj_index = ?, last_updated_at = ? WHERE id = ?', th.last_obj_index + 1, now() + 5, remoteThread);
  return id;
}

test('a Twist reference pairs with the native reference from the same source thread, not the newest one', async () => {
  const p: any = await syncPair();
  const mk = async (title: string) => (await p.A.admin.post(`/channels/${p.chA.id}/threads`, { title, content: 'x' })).json.thread;
  const target = await mk('Target');
  const one1 = await mk('One');
  const two = await mk('Two');
  await p.cycle();
  const url = `http://localhost:8080/w/${p.ws}/ch/${p.chA.id}/t/${target.id}`;
  await p.A.admin.post(`/threads/${one1.id}/comments`, { content: 'see ' + url });
  await p.A.admin.post(`/threads/${two.id}/comments`, { content: 'see ' + url });
  holdOutbox(p);
  const refs = all<any>(p.a.db, "SELECT id, json_extract(system_message, '$.threadId') AS src FROM comments WHERE thread_id = ? AND json_extract(system_message, '$.type') = 'REFERENCE' ORDER BY obj_index", target.id);
  assert.deepEqual(refs.map((r) => r.src), [one1.id, two.id], 'control: two native references');

  const remote = twistSystemRow(p, remoteOf(p, target.id),
    { type: 'REFERENCE', threadId: remoteOf(p, one1.id), channelId: p.chB.id, initiatorId: p.B.user.id, initiatorName: 'admin' });
  await p.cycle();
  await p.cycle();
  assert.equal(mappedTo(p, refs[0].id), remote, 'paired with the reference from thread One');
  assert.equal(mappedTo(p, refs[1].id), null, 'the reference from thread Two stays unpaired');
  p.cleanup();
});

test('pairing a Twist system row with its native twin brings its reactions along', async () => {
  const p: any = await syncPair();
  const t = (await p.A.admin.post(`/channels/${p.chA.id}/threads`, { title: 'Plan', content: 'x' })).json.thread;
  await p.cycle();
  assert.equal((await p.A.admin.patch(`/threads/${t.id}`, { title: 'Plan v2' })).status, 200);
  holdOutbox(p);
  const native = one<any>(p.a.db, "SELECT id FROM comments WHERE thread_id = ? AND json_extract(system_message, '$.type') = 'THREAD_TITLE_UPDATED'", t.id);
  const rt = remoteOf(p, t.id);
  run(p.b.db, 'UPDATE threads SET title = ? WHERE id = ?', 'Plan v2', rt);
  const remote = twistSystemRow(p, rt, { type: 'THREAD_TITLE_UPDATED', oldTitle: 'Plan', newTitle: 'Plan v2', initiatorId: p.B.user.id, initiatorName: 'admin' });
  run(p.b.db, "INSERT INTO reactions (target_type, target_id, user_id, emoji, created_at) VALUES ('comment', ?, ?, ?, ?)", remote, p.B.user.id, '👍', now());
  await p.cycle();
  await p.cycle();
  assert.equal(mappedTo(p, native.id), remote, 'control: paired');
  const reactions = all<any>(p.a.db, "SELECT user_id, emoji FROM reactions WHERE target_type = 'comment' AND target_id = ?", native.id);
  assert.deepEqual(reactions.map((r) => [r.user_id, r.emoji]), [[p.A.user.id, '👍']]);
  p.cleanup();
});
