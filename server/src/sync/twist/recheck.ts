import { all, jsonParse, one, run } from '../../db/db.ts';
import { TwistFencedError } from './api.ts';
import {
  applyFresh, applyTx, ensureUsers, MISSING_THREAD, pullThreadObject, reactionUsers, readerFor, removeDeletedThread, settleMissingThread,
  threadDeletedInTwist, type SyncCtx,
} from './pull.ts';
import { inScope, mapBySource } from './store.ts';

type Any = Record<string, any>;

export type RecheckOptions = { threads: number; messagePages: number };

type Cursor = { recheckThread?: number; recheckConv?: number; recheckBefore?: number | null };

const PAGE = 100;
const BIG_PAGE = 500;
const HELD_BATCH = 10;

// Twist doesn't move a thread's last_updated_ts or a conversation's last_active_ts when a reply or
// message is edited or reacted to, or when a thread is deleted, so the cursor reads never see those
// changes on anything older than the sweep window. This walks every synced thread and conversation
// a batch at a time on sweep cycles and applies what Twist holds now: edits, reactions, and deletes.
export async function recheckRotating(ctx: SyncCtx, opts: RecheckOptions) {
  const saved = jsonParse<Cursor & Record<string, unknown>>(
    one<{ c: string | null }>(ctx.db, 'SELECT reconcile_cursor AS c FROM twist_sync WHERE workspace_id = ?', ctx.wsId)?.c ?? '{}', {});
  const cursor: Cursor = {};
  try {
    await recheckHeldMissing(ctx);
    if (opts.threads > 0) await recheckThreads(ctx, saved.recheckThread ?? 0, opts.threads, cursor);
    if (opts.messagePages > 0) await recheckMessages(ctx, saved, opts.messagePages, cursor);
  } finally {
    if (Object.keys(cursor).length) {
      const fresh = jsonParse<Record<string, unknown>>(
        one<{ c: string | null }>(ctx.db, 'SELECT reconcile_cursor AS c FROM twist_sync WHERE workspace_id = ?', ctx.wsId)?.c ?? '{}', {});
      applyTx(ctx, () => run(ctx.db, 'UPDATE twist_sync SET reconcile_cursor = ? WHERE workspace_id = ?', JSON.stringify({ ...fresh, ...cursor }), ctx.wsId));
    }
  }
}

async function recheckHeldMissing(ctx: SyncCtx) {
  const held = all<{ source_id: number; local_id: number }>(ctx.db,
    `SELECT m.source_id, m.local_id FROM import_id_map m JOIN threads x ON x.id = m.local_id
     JOIN twist_sync_channels s ON s.workspace_id = m.workspace_id AND s.channel_id = x.channel_id
     WHERE m.source = 'twist' AND m.workspace_id = ? AND m.kind = 'thread' AND m.suspended = ? AND x.deleted = 0
     ORDER BY m.suspended_at LIMIT ?`, ctx.wsId, MISSING_THREAD, HELD_BATCH);
  for (const r of held) {
    if (await threadDeletedInTwist(ctx, r.source_id)) removeDeletedThread(ctx, r.source_id, r.local_id);
  }
}

async function recheckThreads(ctx: SyncCtx, after: number, batch: number, cursor: Cursor) {
  const rows = all<{ source_id: number; local_id: number }>(ctx.db,
    `SELECT m.source_id, m.local_id FROM import_id_map m JOIN threads x ON x.id = m.local_id
     JOIN twist_sync_channels s ON s.workspace_id = m.workspace_id AND s.channel_id = x.channel_id
     WHERE m.source = 'twist' AND m.workspace_id = ? AND m.kind = 'thread' AND x.deleted = 0 AND m.suspended IS NULL AND m.local_id > ?
     ORDER BY m.local_id LIMIT ?`, ctx.wsId, after, batch);
  cursor.recheckThread = after;
  for (const r of rows) {
    let t: Any;
    try {
      t = await ctx.api.get<Any>('threads/getone', { id: r.source_id });
    } catch (err: any) {
      if (err instanceof TwistFencedError || (err?.status !== 404 && err?.status !== 403)) throw err;
      await settleMissingThread(ctx, r.source_id, r.local_id);
      cursor.recheckThread = r.local_id;
      continue;
    }
    const replies = (t.comment_count ?? 0) > 0 || !!one(ctx.db, 'SELECT 1 FROM comments WHERE thread_id = ? AND deleted = 0 LIMIT 1', r.local_id);
    await pullThreadObject(ctx, t, { comments: replies });
    cursor.recheckThread = r.local_id;
  }
  if (rows.length < batch) cursor.recheckThread = 0;
}

async function recheckMessages(ctx: SyncCtx, saved: Cursor, pages: number, cursor: Cursor) {
  let conv = saved.recheckConv ?? 0;
  let before = saved.recheckBefore ?? null;
  const save = () => Object.assign(cursor, { recheckConv: conv, recheckBefore: before });
  save();
  if (!one(ctx.db, 'SELECT 1 FROM twist_sync WHERE workspace_id = ? AND sync_dms = 1', ctx.wsId)) return;
  const pick = (op: '=' | '>') => one<{ source_id: number; local_id: number }>(ctx.db,
    `SELECT m.source_id, m.local_id FROM import_id_map m JOIN conversations x ON x.id = m.local_id
     WHERE m.source = 'twist' AND m.workspace_id = ? AND m.kind = 'conversation' AND m.suspended IS NULL AND m.local_id ${op} ?
     ORDER BY m.local_id LIMIT 1`, ctx.wsId, conv);
  for (let n = 0; n < pages; n++) {
    let c = before !== null ? pick('=') : undefined;
    if (!c) {
      before = null;
      c = pick('>');
    }
    if (!c) {
      conv = 0;
      save();
      return;
    }
    conv = c.local_id;
    if (!inScope(ctx.db, ctx.wsId, { conversationId: conv })) {
      before = null;
      save();
      continue;
    }
    const api = readerFor(ctx, conv);
    const read = (limit: number) => api.get<Any[]>('conversation_messages/get', { conversation_id: c.source_id, older_than_ts: before ?? undefined, limit });
    const oldest = (rows: Any[]) => Math.min(...rows.map((x) => x.posted_ts).filter((ts) => Number.isFinite(ts)));
    let page: Any[];
    let limit = PAGE;
    try {
      page = await read(limit);
      // A full page that is all one second can't move the read position; read that second in one go.
      if (page.length >= limit && before !== null && oldest(page) + 1 >= before) page = await read((limit = BIG_PAGE));
    } catch (err: any) {
      if (err instanceof TwistFencedError || (err?.status !== 403 && err?.status !== 404)) throw err;
      before = null;
      save();
      continue;
    }
    await ensureUsers(ctx, page.flatMap((x) => [x.creator, ...reactionUsers(x)]));
    applyTx(ctx, () => {
      const m = mapBySource(ctx.db, ctx.wsId, 'conversation', c.source_id);
      if (!m || m.suspended || m.local_id !== conv || !inScope(ctx.db, ctx.wsId, { conversationId: conv })) return;
      for (const msg of page) {
        const mm = mapBySource(ctx.db, ctx.wsId, 'message', msg.id);
        const local = mm && one<{ conversation_id: number }>(ctx.db, 'SELECT conversation_id FROM conversation_messages WHERE id = ?', mm.local_id);
        if (local && local.conversation_id === conv) applyFresh(ctx, 'message', msg, local);
      }
    });
    const min = oldest(page);
    if (page.length < limit || !Number.isFinite(min)) {
      before = null;
    } else {
      before = before !== null && min + 1 >= before ? min : min + 1;
    }
    save();
  }
}
