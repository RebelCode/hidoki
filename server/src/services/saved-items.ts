import { all, jsonParse, now, one, run, tx, type DB } from '../db/db.ts';
import type { SavedItemRow, SavedTargetType } from '../db/rows.ts';
import type { Deps } from '../http.ts';
import { canSeeConversation, canSeeThread, workspaceRole } from '../permissions.ts';
import { commentJson, type CommentRow } from '../routes/comments.ts';
import { getThread, threadObject, type ThreadRow } from '../routes/threads.ts';
import { postSnippet } from './parts.ts';
import { conversationJson, loadMessageJson, type ConversationRow, type MessageRow } from './conversations.ts';
import { eventLogFor } from './event-log.ts';
import { notifyUsers, publishThreadState, publishUnread, setThreadState, threadUrl } from './notify.ts';
import { registerSweep } from './scheduler.ts';

// Saved as a Later list, and Remind me. A thread is saved while thread_user_state.starred = 1 (so
// Twist sync keeps working); its saved_items row only adds the Later details. A comment or a
// message is saved while its row exists. A reminder fires from the scheduler: a thread or comment
// brings its thread back to the Inbox with the reason "Reminder", a message marks its conversation
// unread from that message, and the person gets one push.

export const SAVED_TARGETS = ['thread', 'comment', 'message'] as const;
export const REMIND_MIN_LEAD_SEC = 60;
export const REMIND_MAX_AHEAD_SEC = 366 * 86400;
export const SWEEP_BATCH = 200;

// A thread that's starred with no row of its own reads as a fresh, open item saved when it was starred.
export function getSavedItem(db: DB, userId: number, type: SavedTargetType, id: number): SavedItemRow | undefined {
  const row = one<SavedItemRow>(db, 'SELECT * FROM saved_items WHERE user_id = ? AND target_type = ? AND target_id = ?', userId, type, id);
  if (type !== 'thread') return row;
  const star = one<{ starred: number; updated_at: number }>(db, 'SELECT starred, updated_at FROM thread_user_state WHERE thread_id = ? AND user_id = ?', id, userId);
  if (!star?.starred) return undefined;
  if (row) return row;
  const t = getThread(db, id);
  if (!t) return undefined;
  return {
    user_id: userId, workspace_id: t.workspace_id, target_type: 'thread', target_id: id, thread_id: id, conversation_id: null, state: 'open',
    due_at: null, remind_at: null, reminded_at: null, created_at: star.updated_at, completed_at: null,
  };
}

export type SavedTarget =
  | { type: 'thread'; thread: ThreadRow }
  | { type: 'comment'; comment: CommentRow; thread: ThreadRow }
  | { type: 'message'; message: MessageRow; conversation: ConversationRow };

// The post a saved item points at, if it's still there and the person can still see it.
export function loadTarget(db: DB, userId: number, type: SavedTargetType, id: number): SavedTarget | null {
  if (type === 'thread') {
    const thread = getThread(db, id);
    if (!thread || thread.deleted || !workspaceRole(db, thread.workspace_id, userId) || !canSeeThread(db, userId, id)) return null;
    return { type, thread };
  }
  if (type === 'comment') {
    const comment = one<CommentRow>(db, 'SELECT * FROM comments WHERE id = ? AND deleted = 0', id);
    const thread = comment && getThread(db, comment.thread_id);
    if (!comment || !thread || thread.deleted || !workspaceRole(db, thread.workspace_id, userId) || !canSeeThread(db, userId, thread.id)) return null;
    return { type, comment, thread };
  }
  const message = one<MessageRow>(db, 'SELECT * FROM conversation_messages WHERE id = ? AND deleted = 0', id);
  const conversation = message && one<ConversationRow>(db, 'SELECT * FROM conversations WHERE id = ?', message.conversation_id);
  if (!message || !conversation || !workspaceRole(db, conversation.workspace_id, userId) || !canSeeConversation(db, userId, conversation.id)) return null;
  return { type, message, conversation };
}

export function savedItemJson(db: DB, row: SavedItemRow, viewerId: number, target?: SavedTarget | null) {
  const t = target === undefined ? loadTarget(db, viewerId, row.target_type, row.target_id) : target;
  const embeds: Record<string, unknown> = {};
  if (t?.type === 'thread') embeds.thread = threadObject(db, t.thread, viewerId);
  if (t?.type === 'comment') {
    embeds.comment = { object: 'comment', ...commentJson(db, t.comment, viewerId) };
    embeds.thread = threadObject(db, t.thread, viewerId);
  }
  if (t?.type === 'message') {
    embeds.message = { object: 'message', ...loadMessageJson(db, t.message, viewerId) };
    embeds.conversation = { object: 'conversation', ...conversationJson(db, t.conversation, viewerId) };
  }
  return {
    object: 'saved_item' as const,
    targetType: row.target_type,
    targetId: row.target_id,
    threadId: row.thread_id,
    conversationId: row.conversation_id,
    state: row.state,
    dueAt: row.due_at,
    remindAt: row.remind_at,
    remindedAt: row.reminded_at,
    savedAt: row.created_at,
    completedAt: row.completed_at,
    ...embeds,
  };
}

// Where the item lives, on the events: the event log and each stream judge visibility by it.
const placeOf = (row: Pick<SavedItemRow, 'target_type' | 'target_id' | 'thread_id' | 'conversation_id'>) => ({
  targetType: row.target_type,
  targetId: row.target_id,
  ...(row.thread_id != null ? { threadId: row.thread_id } : {}),
  ...(row.conversation_id != null ? { conversationId: row.conversation_id } : {}),
});

export function emitSavedUpdated(deps: Pick<Deps, 'db' | 'events'>, row: SavedItemRow): void {
  deps.events.toUsers([row.user_id], 'saved_item.updated', row.workspace_id, { item: savedItemJson(deps.db, row, row.user_id), ...placeOf(row) });
}

export function emitSavedDeleted(deps: Pick<Deps, 'events'>, row: Pick<SavedItemRow, 'user_id' | 'workspace_id' | 'target_type' | 'target_id' | 'thread_id' | 'conversation_id'>): void {
  deps.events.toUsers([row.user_id], 'saved_item.deleted', row.workspace_id, placeOf(row));
}

// Whether a reminder that fired in the thread is still on an item saved and not completed.
function hasFiredReminder(db: DB, userId: number, threadId: number): boolean {
  return !!one(db, `SELECT 1 FROM saved_items WHERE user_id = ? AND thread_id = ? AND state = 'open' AND reminded_at IS NOT NULL
    AND (target_type != 'thread' OR EXISTS (SELECT 1 FROM thread_user_state s WHERE s.thread_id = saved_items.thread_id AND s.user_id = saved_items.user_id AND s.starred = 1))`,
  userId, threadId);
}

// Undo of Done: the reminderAt the thread had goes back, as long as what it reminded about is still
// saved and open. Only the reason comes back: nothing fires again.
export const restoredReminder = (db: DB, userId: number, threadId: number, reminderAt: number | undefined) =>
  (reminderAt !== undefined && hasFiredReminder(db, userId, threadId) ? { reminder_at: Math.min(reminderAt, now()) } : {});

// A fired reminder keeps its thread in the Inbox with the reason "Reminder" until the thread is
// marked done, or until every item that fired in it is completed or removed.
export function clearReminderReason(deps: Pick<Deps, 'db' | 'events'>, userId: number, threadId: number, workspaceId: number): void {
  const { db } = deps;
  if (hasFiredReminder(db, userId, threadId)) return;
  const had = one<{ reminder_at: number | null }>(db, 'SELECT reminder_at FROM thread_user_state WHERE thread_id = ? AND user_id = ?', threadId, userId);
  if (had?.reminder_at == null) return;
  setThreadState(db, threadId, userId, { reminder_at: null });
  publishThreadState(deps, workspaceId, threadId, userId);
}

// Starring a thread saves it afresh: any details left from an earlier save go.
export function threadStarred(deps: Pick<Deps, 'db' | 'events'>, userId: number, thread: ThreadRow): void {
  run(deps.db, "DELETE FROM saved_items WHERE user_id = ? AND target_type = 'thread' AND target_id = ?", userId, thread.id);
  const row = getSavedItem(deps.db, userId, 'thread', thread.id);
  if (row) emitSavedUpdated(deps, row);
}

export function threadUnstarred(deps: Pick<Deps, 'db' | 'events'>, userId: number, thread: ThreadRow): void {
  const row = one<SavedItemRow>(deps.db, "SELECT * FROM saved_items WHERE user_id = ? AND target_type = 'thread' AND target_id = ?", userId, thread.id);
  run(deps.db, "DELETE FROM saved_items WHERE user_id = ? AND target_type = 'thread' AND target_id = ?", userId, thread.id);
  emitSavedDeleted(deps, { user_id: userId, workspace_id: thread.workspace_id, target_type: 'thread', target_id: thread.id, thread_id: thread.id, conversation_id: null });
  if (row?.reminded_at != null) clearReminderReason(deps, userId, thread.id, thread.workspace_id);
}

// Removes an item whose post is gone or out of sight. A thread's star stays (Twist owns it too);
// the list never shows a thread the person can't see.
function dropItem(deps: Pick<Deps, 'db' | 'events'>, row: SavedItemRow): void {
  run(deps.db, 'DELETE FROM saved_items WHERE user_id = ? AND target_type = ? AND target_id = ?', row.user_id, row.target_type, row.target_id);
  emitSavedDeleted(deps, row);
}

function conversationName(db: DB, conv: ConversationRow, viewerId: number): string {
  if (conv.title) return conv.title;
  const names = all<{ name: string }>(db,
    'SELECT u.name FROM conversation_users cu JOIN users u ON u.id = cu.user_id WHERE cu.conversation_id = ? AND cu.user_id != ? ORDER BY u.name', conv.id, viewerId)
    .map((r) => r.name);
  return names.join(', ') || 'Direct message';
}

// One due reminder. Returns whether it fired.
export function fireReminder(deps: Deps, row: SavedItemRow, at = now()): boolean {
  const { db } = deps;
  const userId = row.user_id;
  const target = loadTarget(db, userId, row.target_type, row.target_id);
  const unstarred = row.target_type === 'thread' && !one(db, 'SELECT 1 FROM thread_user_state WHERE thread_id = ? AND user_id = ? AND starred = 1', row.target_id, userId);
  if (!target || unstarred) {
    tx(db, () => dropItem(deps, row));
    return false;
  }
  let push: Parameters<typeof notifyUsers>[1];
  tx(db, () => {
    if (target.type === 'message') {
      const conv = target.conversation;
      run(db, 'UPDATE conversation_users SET last_read_obj_index = min(last_read_obj_index, ?), archived = 0 WHERE conversation_id = ? AND user_id = ?',
        target.message.obj_index - 1, conv.id, userId);
      deps.events.toUsers([userId], 'conversation.updated', conv.workspace_id, conversationJson(db, conv, userId));
      publishUnread(deps, conv.workspace_id, [userId]);
      push = {
        workspaceId: conv.workspace_id, userIds: [userId], kind: 'reminder', title: `Reminder: ${conversationName(db, conv, userId)}`,
        body: postSnippet(target.message), url: `${deps.config.publicUrl}/w/${conv.workspace_id}/msg/${conv.id}#m${target.message.id}`,
        conversationId: conv.id, targetType: 'message', targetId: target.message.id,
      };
    } else {
      const thread = target.thread;
      setThreadState(db, thread.id, userId, { in_inbox: 1, done: 0, reminder_at: at });
      publishThreadState(deps, thread.workspace_id, thread.id, userId);
      publishUnread(deps, thread.workspace_id, [userId]);
      const comment = target.type === 'comment' ? target.comment : null;
      push = {
        workspaceId: thread.workspace_id, userIds: [userId], kind: 'reminder', title: `Reminder: ${thread.title}`,
        body: postSnippet(comment ?? thread), url: threadUrl(deps.config, thread, comment?.id),
        threadId: thread.id, targetType: comment ? 'comment' : 'thread', targetId: comment ? comment.id : thread.id,
      };
    }
    run(db, 'UPDATE saved_items SET reminded_at = ? WHERE user_id = ? AND target_type = ? AND target_id = ?', at, userId, row.target_type, row.target_id);
    emitSavedUpdated(deps, { ...row, reminded_at: at });
  });
  void notifyUsers(deps, push!).catch((err) => console.error('reminder push failed', err));
  return true;
}

// Due reminders, soonest first, a batch at a time.
export function sweepReminders(deps: Deps, at = now()): number {
  const { db } = deps;
  const due = all<SavedItemRow>(db,
    "SELECT * FROM saved_items WHERE remind_at <= ? AND reminded_at IS NULL AND state = 'open' ORDER BY remind_at, target_id LIMIT ?", at, SWEEP_BATCH);
  let fired = 0;
  for (const row of due) {
    if (!db.isOpen) break;
    try {
      if (fireReminder(deps, row, at)) fired++;
    } catch (err) {
      if (!db.isOpen) break;
      console.error('reminder failed', err);
      // Don't try a broken one every 30 seconds for ever.
      run(db, 'UPDATE saved_items SET reminded_at = ? WHERE user_id = ? AND target_type = ? AND target_id = ?', at, row.user_id, row.target_type, row.target_id);
    }
  }
  return fired;
}

// The event log replays saved_item events to their owner only, with the item as it is now.
export function installSavedItems(db: DB): void {
  eventLogFor(db).addProjector('saved_item', (row, viewer) => {
    const payload = jsonParse<{ targetType?: string } | null>(row.payload, null);
    const type = payload?.targetType;
    if (row.object_id == null || !(SAVED_TARGETS as readonly string[]).includes(type ?? '')) return undefined;
    const item = getSavedItem(db, viewer.userId, type as SavedTargetType, row.object_id);
    return item ? savedItemJson(db, item, viewer.userId) : undefined;
  });
}

registerSweep('reminders', (deps, at) => sweepReminders(deps, at));