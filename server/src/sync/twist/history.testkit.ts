import assert from 'node:assert/strict';
import type { Config } from '../../config.ts';
import { all, now, one, run, tx, type DB } from '../../db/db.ts';
import { syncPair } from './testkit.ts';

type Send = () => Promise<Response>;

export const count = (db: DB, sql: string, ...p: (string | number)[]) => one<{ n: number }>(db, sql, ...p)!.n;

// Ben is connected and has a direct chat with Cat of `size` messages, all here. The admin's account isn't in it.
export async function syncedChat(size: number, opts: { skip?: (i: number) => boolean; config?: Partial<Config> } = {}) {
  const p = await syncPair({ config: opts.config });
  p.connect(p.benA.user.id, p.benB.user.id, p.benToken);
  const conv = (await p.benB.client.post(`/workspaces/${p.B.workspace.id}/conversations`, { userIds: [p.catB.user.id] })).json.conversation.id as number;
  const end = now() - 60;
  run(p.b.db, 'UPDATE conversations SET created_at = ? WHERE id = ?', end - 400 * 86400, conv);
  tx(p.b.db, () => {
    let id = count(p.b.db, 'SELECT coalesce(max(id), 0) AS n FROM conversation_messages');
    const insert = p.b.db.prepare('INSERT INTO conversation_messages (id, conversation_id, workspace_id, creator, content, posted_at, obj_index) VALUES (?, ?, ?, ?, ?, ?, ?)');
    for (let i = 0; i < size; i++) {
      if (!opts.skip?.(i)) insert.run(++id, conv, p.B.workspace.id, i % 2 ? p.benB.user.id : p.catB.user.id, 'm' + i, end - (size - i) * 60, i);
    }
    run(p.b.db, 'UPDATE conversations SET last_obj_index = ?, last_active_at = ? WHERE id = ?', size - 1, end, conv);
  });
  const asked: [number, number][] = [];
  const state = { hook: null as ((from: number, to: number, send: Send) => Promise<Response>) | null };
  const inner = p.engine.options.fetch!;
  p.engine.options.fetch = (async (input: any, init?: RequestInit) => {
    const url = new URL(String(input));
    const send = () => inner(input, init) as Promise<Response>;
    if (!url.searchParams.has('from_obj_index')) return send();
    const range: [number, number] = [Number(url.searchParams.get('from_obj_index')), Number(url.searchParams.get('to_obj_index'))];
    asked.push(range);
    return state.hook ? state.hook(...range, send) : send();
  }) as typeof fetch;
  const { db } = p.a;
  const local = () => one<{ id: number }>(db, "SELECT local_id AS id FROM import_id_map WHERE kind = 'conversation' AND source_id = ?", conv)!.id;
  const contents = () => all<{ content: string }>(db, 'SELECT content FROM conversation_messages WHERE conversation_id = ? ORDER BY obj_index', local()).map((r) => r.content);
  const history = () => one<any>(db, "SELECT * FROM twist_history WHERE kind = 'message' AND local_id = ?", local());
  const cycle = async (times = 1) => {
    for (let i = 0; i < times; i++) {
      const r = await p.cycle();
      assert.equal(r.ok, true, r.error ?? '');
    }
  };
  const due = () => run(db, 'UPDATE twist_history SET next_at = 0');
  for (let i = 0; i < 30 && (i < 2 || history()?.status === 'open'); i++) await cycle();
  const missing = async () => [(await p.benA.client.get(`/workspaces/${p.ws}/sync/twist/me`)).json.history.missing,
    (await p.A.admin.get(`/workspaces/${p.ws}/sync/twist`)).json.status.history.missing];
  // Takes posts away here as if they had never come over, positions closed up, and looks for holes again.
  const lose = (from: number, to: number) => {
    tx(db, () => {
      const id = local();
      run(db, "DELETE FROM conversation_messages WHERE id IN (SELECT x.id FROM conversation_messages x JOIN import_id_map m ON m.kind = 'message' AND m.local_id = x.id WHERE x.conversation_id = ? AND m.remote_index BETWEEN ? AND ?)", id, from, to);
      all<{ id: number }>(db, 'SELECT id FROM conversation_messages WHERE conversation_id = ? ORDER BY obj_index', id)
        .forEach((r, i) => run(db, 'UPDATE conversation_messages SET obj_index = ? WHERE id = ?', i, r.id));
      run(db, 'UPDATE conversations SET last_obj_index = (SELECT max(obj_index) FROM conversation_messages WHERE conversation_id = ?1) WHERE id = ?1', id);
      run(db, 'UPDATE conversation_users SET last_read_obj_index = (SELECT last_obj_index FROM conversations WHERE id = ?1) WHERE conversation_id = ?1', id);
      run(db, 'DELETE FROM twist_history');
      run(db, 'UPDATE twist_sync SET history_checked_at = NULL');
    });
    asked.length = 0;
  };
  return { p, db, conv, state, asked, local, contents, history, cycle, due, missing, lose };
}
