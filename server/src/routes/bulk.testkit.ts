import { all, one, tx, type DB } from '../db/db.ts';

// Clones a template row n times with fresh ids, fast enough to build inboxes of thousands.
function cloneRows(db: DB, table: string, templateId: number, n: number, override: Record<string, unknown>): number[] {
  const cols = all<{ name: string }>(db, `PRAGMA table_info(${table})`).map((c) => c.name).filter((c) => c !== 'id');
  const base = one<{ m: number }>(db, `SELECT coalesce(max(id), 0) AS m FROM ${table}`)!.m;
  const select = cols.map((c) => (c in override ? '?' : c)).join(', ');
  const values = cols.filter((c) => c in override).map((c) => override[c]);
  tx(db, () => db.prepare(
    `WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < ?)
     INSERT INTO ${table} (id, ${cols.join(', ')}) SELECT ? + n, ${select} FROM seq, ${table} WHERE id = ?`,
  ).run(n, base, ...(values as never[]), templateId));
  return Array.from({ length: n }, (_, i) => base + i + 1);
}

// n unread threads in a channel, each in the user's inbox.
export function seedInbox(db: DB, templateThreadId: number, channelId: number, userId: number, n: number): number[] {
  const ids = cloneRows(db, 'threads', templateThreadId, n, { channel_id: channelId, last_obj_index: 1 });
  tx(db, () => {
    const add = db.prepare('INSERT INTO thread_user_state (thread_id, user_id, in_inbox, done, last_read_obj_index, updated_at) VALUES (?, ?, 1, 0, -1, 0)');
    for (const id of ids) add.run(id, userId);
  });
  return ids;
}

// n conversations the user is in, each unread.
export function seedConversations(db: DB, templateConversationId: number, userId: number, n: number): number[] {
  const ids = cloneRows(db, 'conversations', templateConversationId, n, { last_obj_index: 1 });
  tx(db, () => {
    const add = db.prepare('INSERT INTO conversation_users (conversation_id, user_id, last_read_obj_index) VALUES (?, ?, -1)');
    for (const id of ids) add.run(id, userId);
  });
  return ids;
}

// The longest stretch the event loop was blocked while fn ran, next to fn's total time.
export async function loopLag<T>(fn: () => Promise<T>): Promise<{ result: T; maxBlockMs: number; totalMs: number; ticks: number }> {
  let last = performance.now();
  let maxBlockMs = 0;
  let ticks = 0;
  let running = true;
  const tick = () => {
    const t = performance.now();
    maxBlockMs = Math.max(maxBlockMs, t - last);
    last = t;
    ticks++;
    if (running) setImmediate(tick);
  };
  setImmediate(tick);
  const start = performance.now();
  const result = await fn();
  const totalMs = performance.now() - start;
  running = false;
  // The turn that ends the last block, so a run that never yielded reports its whole length.
  await new Promise((r) => setImmediate(r));
  maxBlockMs = Math.max(maxBlockMs, performance.now() - last);
  return { result, maxBlockMs, totalMs, ticks };
}
