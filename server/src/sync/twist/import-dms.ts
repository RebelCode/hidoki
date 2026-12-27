import { now, one, run, tx } from '../../db/db.ts';
import { listConversations } from '../../importers/twist/export-conversations.ts';
import { TwistFencedError } from './api.ts';
import { historyRow, historyStatus, openIfShort } from './history-store.ts';
import { pullOneConversation, type ConnectedUser, type SyncCtx } from './pull.ts';
import { mapBySource, syncLog } from './store.ts';

type Any = Record<string, any>;

// A revoked token or a stopped sync ends the pass; the caller asks the person to connect again.
const listingFatal = (err: any) => err instanceof TwistFencedError || err?.status === 401 || err?.status === 403;
// One conversation Twist won't show (403) shouldn't cost the person their connection.
const conversationFatal = (err: any) => err instanceof TwistFencedError || err?.status === 401;

const PAGE = 500;

// Brings a newly connected person's whole Twist DM history over once, through their own token: the newest
// posts of each conversation here, the rest of a long one in history.ts over the next cycles. It only
// counts as imported once those are all read.
// The regular pull lists only active conversations; this reads archived ones too. Conversations and
// messages already here (the admin's import, earlier cycles) match through import_id_map, so a rerun
// adds nothing twice. Attachments become file references the way the importer leaves them; fetching
// the bytes is the Twist file backfill's job.
export async function importConnectedDms(ctx: SyncCtx, u: ConnectedUser): Promise<void> {
  const { db } = ctx;
  if (ctx.pullFailed || !one(db, 'SELECT 1 FROM twist_sync WHERE workspace_id = ? AND sync_dms = 1', ctx.wsId)) return;
  const token = one<{ access_token_enc: string }>(db,
    'SELECT access_token_enc FROM twist_user_tokens WHERE workspace_id = ? AND user_id = ? AND dms_imported_at IS NULL', ctx.wsId, u.userId);
  if (!token) return;
  let complete = true;
  const byId = new Map<number, Any>();
  try {
    for (const archived of [false, true]) {
      const listed = await listConversations(u.api, ctx.twistWs, archived, PAGE);
      if (!listed.complete) complete = false;
      for (const v of listed.rows) {
        if (Array.isArray(v.user_ids) && v.user_ids.includes(u.twistUserId)) byId.set(v.id, v);
      }
    }
  } catch (err) {
    if (listingFatal(err)) throw err;
    tx(db, () => syncLog(db, ctx.wsId, 'error', "Could not list a connected account's Twist conversations to import; trying again next cycle: " + (err as Error).message, { kind: 'user', localId: u.userId }));
    return;
  }
  const unfinished = (localId: number) => {
    if (historyRow(db, ctx.wsId, 'message', localId) === undefined) tx(db, () => openIfShort(db, ctx.wsId, 'message', localId));
    return historyRow(db, ctx.wsId, 'message', localId)?.status === 'open';
  };
  for (const v of byId.values()) {
    // Already read up to its last activity, by an earlier pass or by the regular pull: nothing to add.
    const m = mapBySource(db, ctx.wsId, 'conversation', v.id);
    if (m && (m.suspended || (m.remote_updated_at ?? 0) >= (v.last_active_ts ?? 0))) {
      if (!m.suspended && unfinished(m.local_id)) complete = false;
      continue;
    }
    try {
      await pullOneConversation(ctx, v, u.api, 0, new Set());
    } catch (err) {
      if (conversationFatal(err)) throw err;
      complete = false;
      tx(db, () => syncLog(db, ctx.wsId, 'error', "Could not import one of a connected account's Twist conversations; trying again next cycle: " + (err as Error).message, { kind: 'conversation', twistId: v.id }));
      continue;
    }
    const mapped = mapBySource(db, ctx.wsId, 'conversation', v.id);
    if (mapped && !mapped.suspended && unfinished(mapped.local_id)) complete = false;
    if (!mapped) {
      complete = false;
      tx(db, () => syncLog(db, ctx.wsId, 'error', "One of a connected account's Twist conversations changed while it was imported; trying again next cycle", { kind: 'conversation', twistId: v.id }));
    }
  }
  if (!complete) return;
  tx(db, () => {
    const done = run(db, 'UPDATE twist_user_tokens SET dms_imported_at = ? WHERE workspace_id = ? AND user_id = ? AND access_token_enc = ?',
      now(), ctx.wsId, u.userId, token.access_token_enc).changes;
    const short = historyStatus(db, ctx.wsId, u.userId).text;
    if (done) syncLog(db, ctx.wsId, short ? 'error' : 'info', `Imported a connected account's Twist conversations (${byId.size})${short ? ': ' + short : ''}`, { kind: 'user', localId: u.userId });
  });
}
