import assert from 'node:assert/strict';
import { test } from 'node:test';
import { now, one, run, tx } from '../../db/db.ts';
import { syncPair } from './testkit.ts';

const DENSE = 520;

async function denseConversation() {
  const p: any = await syncPair();
  const conv = (await p.B.admin.post(`/workspaces/${p.B.workspace.id}/conversations`, { userIds: [p.benB.user.id] })).json.conversation;
  const t0 = now() - 50_000;
  const t1 = now() - 100;
  tx(p.b.db, () => {
    let id = (one<any>(p.b.db, 'SELECT coalesce(max(id), 0) AS id FROM conversation_messages').id as number);
    const add = (at: number, obj: number) => run(p.b.db,
      "INSERT INTO conversation_messages (id, conversation_id, workspace_id, creator, content, posted_at, obj_index) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ++id, conv.id, p.B.workspace.id, p.B.user.id, 'm' + obj, at, obj);
    for (let i = 0; i < DENSE; i++) add(t0, i);
    for (let i = 0; i < 3; i++) add(t1 - 2 + i, DENSE + i);
    run(p.b.db, 'UPDATE conversations SET last_obj_index = ?, last_active_at = ? WHERE id = ?', DENSE + 2, t1 + 1, conv.id);
  });
  let calls = 0;
  const fetch = p.engine.options.fetch;
  p.engine.options.fetch = (url: any, init: any) => {
    if (String(url).includes('conversation_messages/get')) calls++;
    return fetch(url, init);
  };
  const state = () => ({
    seen: one<any>(p.a.db, "SELECT remote_updated_at AS t FROM import_id_map WHERE kind = 'conversation' AND source_id = ?", conv.id)?.t as number,
    cursor: one<any>(p.a.db, 'SELECT conversations_cursor AS c FROM twist_sync WHERE workspace_id = ?', p.ws).c as number,
  });
  const cycle = async () => {
    calls = 0;
    await p.cycle();
    return calls;
  };
  return { p, conv, t0, t1, state, cycle };
}

test('a dense second deep in a conversation and a one-second last_active skew never move its cursor back', async () => {
  const { p, conv, t0, t1, state, cycle } = await denseConversation();
  await cycle();
  assert.ok(one(p.a.db, "SELECT 1 FROM import_id_map WHERE kind = 'conversation' AND source_id = ?", conv.id), 'control: imported');
  run(p.a.db, "UPDATE import_id_map SET remote_updated_at = ? WHERE kind = 'conversation' AND source_id = ?", t1 - 1, conv.id);
  await cycle();
  assert.ok(state().seen >= t1, 'the skew does not trigger a history re-read that lands in the dense second: ' + (state().seen - t0));
  assert.ok(state().cursor >= t1, 'the conversations cursor is not pinned in the dense second');
  assert.ok(await cycle() <= 1, 'a quiet conversation costs at most one page');
  p.cleanup();
});

test('a conversation cursor already stuck in the dense second heals without a manual edit', async () => {
  const { p, conv, t0, t1, state, cycle } = await denseConversation();
  await cycle();
  run(p.a.db, "UPDATE import_id_map SET remote_updated_at = ? WHERE kind = 'conversation' AND source_id = ?", t0 - 1, conv.id);
  run(p.a.db, 'UPDATE twist_sync SET conversations_cursor = ? WHERE workspace_id = ?', t0 - 1, p.ws);
  await cycle();
  assert.ok(state().seen >= t1, 'cursor healed forward: ' + (state().seen - t0));
  assert.ok(state().cursor >= t1, 'workspace cursor healed forward: ' + (state().cursor - t0));
  const mark = one<any>(p.a.db, 'SELECT coalesce(max(id), 0) AS id FROM twist_sync_log').id;
  assert.ok(await cycle() <= 1, 'and the next cycle reads at most one page');
  assert.equal(one<any>(p.a.db, "SELECT count(*) AS n FROM twist_sync_log WHERE id > ? AND message LIKE 'More Twist messages share one second%'", mark).n, 0, 'no dense-second log once healed');
  p.cleanup();
});

test('a dense second of thread updates inside the sweep window does not pull the thread cursor back', async () => {
  const p: any = await syncPair();
  p.engine.options.sweepEvery = 1;
  await p.cycle();
  const before = one<any>(p.a.db, 'SELECT threads_cursor AS c FROM twist_sync WHERE workspace_id = ?', p.ws).c as number;
  const t0 = now() - 3600;
  tx(p.b.db, () => {
    let id = one<any>(p.b.db, 'SELECT coalesce(max(id), 0) AS id FROM threads').id as number;
    for (let i = 0; i < DENSE; i++) {
      run(p.b.db, 'INSERT INTO threads (id, workspace_id, channel_id, creator, title, content, posted_at, last_updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        ++id, p.B.workspace.id, p.chB.id, p.B.user.id, 't' + i, 'x', t0, t0);
    }
  });
  await p.cycle();
  const after = one<any>(p.a.db, 'SELECT threads_cursor AS c FROM twist_sync WHERE workspace_id = ?', p.ws).c as number;
  assert.ok(after >= before, 'thread cursor kept: ' + (after - before));
  p.cleanup();
});
