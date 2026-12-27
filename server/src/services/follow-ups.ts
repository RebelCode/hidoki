import { all, now, one, run, tx, type DB } from '../db/db.ts';
import type { FollowUpRow, FollowUpTargetType } from '../db/rows.ts';
import type { Deps } from '../http.ts';
import { canSeeConversation, canSeeThread, workspaceRole } from '../permissions.ts';
import { localDay, userTimezone } from './auto-read.ts';
import { blockedBy } from './blocks.ts';
import { postSnippet } from './parts.ts';
import { conversationJson, type ConversationRow } from './conversations.ts';
import { eventLogFor } from './event-log.ts';
import { notifyUsers, publishThreadState, publishUnread, setThreadState, threadUrl } from './notify.ts';
import { registerSweep } from './scheduler.ts';
import { localParts } from './zoned-time.ts';

// Follow-ups: one person asks another (or themselves) to do something about a post, with an
// optional due day. Hidoki tracks them with plain rules and no AI:
// - on create, the post's thread goes into the assignee's Inbox ("Needs you", reason `assigned`), or
//   for a message the conversation is marked unread from it, and the assignee is notified;
// - at 09:00 on the due day, in the assignee's time zone, the sweep below does that again once and
//   says "Due today"; from the next day the follow-up reads as overdue, with no more pushes;
// - when it's completed, the person who asked is told.
// A follow-up only ever exists because a person asked for it. `source: 'suggestion'` marks one a
// person created from an AI suggestion (a later feature); it's still that person's request, and an
// agent's calls are held by agent_post approval policies like a post.

export const NOTE_MAX = 200;
// Follow-ups carried on each post in thread, comment and message payloads (open ones first).
export const MAX_ON_POST = 10;
export const DUE_HOUR = 9;
const SWEEP_BATCH = 500;

export type Access = 'ok' | 'no_access' | 'left';

// The post a follow-up is about, if it still exists.
export type FollowUpTarget = {
  type: FollowUpTargetType;
  id: number;
  workspaceId: number;
  threadId: number | null;
  channelId: number | null;
  conversationId: number | null;
  creator: number | null;
  content: string;
  parts?: string | null;
  title: string | null;
  objIndex: number;
};

export function loadTarget(db: DB, type: FollowUpTargetType, id: number): FollowUpTarget | undefined {
  if (type === 'thread') {
    const t = one<{ id: number; workspace_id: number; channel_id: number; creator: number | null; content: string; parts: string | null; title: string }>(db,
      'SELECT id, workspace_id, channel_id, creator, content, parts, title FROM threads WHERE id = ? AND deleted = 0', id);
    return t && { type, id: t.id, workspaceId: t.workspace_id, threadId: t.id, channelId: t.channel_id, conversationId: null, creator: t.creator,
      content: t.content, parts: t.parts, title: t.title, objIndex: 0 };
  }
  if (type === 'comment') {
    const c = one<{ id: number; workspace_id: number; thread_id: number; channel_id: number; creator: number | null; content: string; parts: string | null; title: string; obj_index: number; system_message: string | null }>(db,
      `SELECT c.id, c.workspace_id, c.thread_id, t.channel_id, c.creator, c.content, c.parts, t.title, c.obj_index, c.system_message FROM comments c
       JOIN threads t ON t.id = c.thread_id AND t.deleted = 0 WHERE c.id = ? AND c.deleted = 0`, id);
    return c && !c.system_message ? { type, id: c.id, workspaceId: c.workspace_id, threadId: c.thread_id, channelId: c.channel_id, conversationId: null,
      creator: c.creator, content: c.content, parts: c.parts, title: c.title, objIndex: c.obj_index } : undefined;
  }
  const m = one<{ id: number; workspace_id: number; conversation_id: number; creator: number | null; content: string; parts: string | null; obj_index: number; system_message: string | null }>(db,
    'SELECT id, workspace_id, conversation_id, creator, content, parts, obj_index, system_message FROM conversation_messages WHERE id = ? AND deleted = 0', id);
  return m && !m.system_message ? { type, id: m.id, workspaceId: m.workspace_id, threadId: null, channelId: null, conversationId: m.conversation_id,
    creator: m.creator, content: m.content, parts: m.parts, title: null, objIndex: m.obj_index } : undefined;
}

export const canSeeTarget = (db: DB, userId: number, t: Pick<FollowUpRow, 'thread_id' | 'conversation_id'>) =>
  t.conversation_id != null ? canSeeConversation(db, userId, t.conversation_id) : t.thread_id != null && canSeeThread(db, userId, t.thread_id);

export const getFollowUp = (db: DB, id: number) => one<FollowUpRow>(db, 'SELECT * FROM follow_ups WHERE id = ?', id);

// Whether the assignee is still in the workspace and can still see the post.
export function assigneeAccess(db: DB, row: FollowUpRow): Access {
  if (!workspaceRole(db, row.workspace_id, row.assignee_id)) return 'left';
  return canSeeTarget(db, row.assignee_id, row) ? 'ok' : 'no_access';
}

// The text a follow-up stands for: its note, or else the post.
export function followUpText(row: Pick<FollowUpRow, 'note'>, target: Pick<FollowUpTarget, 'content' | 'parts' | 'title'> | undefined, max = 140): string {
  if (row.note.trim()) return row.note.trim();
  const text = target ? postSnippet(target, max) : '';
  return text || target?.title || '';
}

// "Fri 27 Dec", for a 'YYYY-MM-DD' day.
export function formatDay(day: string): string {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' }).replace(',', '');
}

export const isDay = (v: string) => /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().startsWith(v);

type JsonOpts = { at?: number; timezone?: string; access?: Access; post?: PostSummary | null };
export type PostSummary = { snippet: string; creator: number | null; threadTitle: string | null; channelId: number | null };

// The API shape. overdue and dueToday are worked out now, in the assignee's time zone.
export function followUpJson(db: DB, row: FollowUpRow, opts: JsonOpts = {}) {
  const today = localDay(opts.timezone ?? userTimezone(db, row.assignee_id), opts.at ?? now());
  const open = row.state === 'open';
  return {
    object: 'follow_up' as const,
    id: row.id,
    workspaceId: row.workspace_id,
    targetType: row.target_type,
    targetId: row.target_id,
    threadId: row.thread_id,
    conversationId: row.conversation_id,
    assigneeId: row.assignee_id,
    creatorId: row.creator_id,
    note: row.note,
    dueOn: row.due_on,
    state: row.state,
    overdue: open && row.due_on != null && row.due_on < today,
    dueToday: open && row.due_on === today,
    source: row.source,
    assigneeAccess: opts.access ?? assigneeAccess(db, row),
    createdAt: row.created_at,
    completedAt: row.completed_at,
    completedBy: row.completed_by,
    ...(opts.post !== undefined ? { post: opts.post } : {}),
  };
}
export type FollowUpJson = ReturnType<typeof followUpJson>;

// What a list row shows about the post: its snippet, author, and thread title and channel. Null for
// a viewer who can't see the post; no viewer means the copy that only goes to people who can.
export function postSummary(db: DB, row: FollowUpRow, viewerId: number | null, blocked = blockedBy(db, viewerId)): PostSummary | null {
  const t = loadTarget(db, row.target_type, row.target_id);
  if (!t || (viewerId != null && !canSeeTarget(db, viewerId, row))) return null;
  const hidden = t.creator != null && blocked.has(t.creator);
  return { snippet: hidden ? '' : postSnippet(t) || (t.type === 'thread' ? t.title ?? '' : ''), creator: t.creator, threadTitle: t.title, channelId: t.channelId };
}

// The follow-ups on a page of posts, keyed by post id: open ones first, then completed, oldest
// first within each, at most MAX_ON_POST a post. One query, whatever the page size.
export function followUpsForTargets(db: DB, type: FollowUpTargetType, ids: number[], at = now()): Map<number, FollowUpJson[]> {
  const out = new Map<number, FollowUpJson[]>();
  if (!ids.length) return out;
  const rows = all<FollowUpRow & { tz: string | null }>(db,
    `SELECT f.*, u.timezone AS tz FROM follow_ups f LEFT JOIN users u ON u.id = f.assignee_id
     WHERE f.target_type = ? AND f.target_id IN (SELECT value FROM json_each(?)) ORDER BY f.state = 'done', f.created_at, f.id`,
    type, JSON.stringify(ids));
  for (const r of rows) {
    const list = out.get(r.target_id) ?? [];
    if (list.length >= MAX_ON_POST) continue;
    const { tz, ...row } = r;
    list.push(followUpJson(db, row, { at, timezone: tz ?? 'UTC' }));
    out.set(r.target_id, list);
  }
  return out;
}

export const followUpsOn = (db: DB, type: FollowUpTargetType, id: number) => followUpsForTargets(db, type, [id]).get(id) ?? [];

// Open follow-ups assigned to this person in each of these threads (on its first post or any
// comment), soonest due first: what an Inbox row's "Assigned to you by …" line reads from.
export function assignedInThreads(db: DB, userId: number, threadIds: number[], at = now()): Map<number, FollowUpJson[]> {
  const out = new Map<number, FollowUpJson[]>();
  if (!threadIds.length) return out;
  const tz = userTimezone(db, userId);
  for (const row of all<FollowUpRow>(db,
    `SELECT * FROM follow_ups WHERE assignee_id = ? AND state = 'open' AND thread_id IN (SELECT value FROM json_each(?))
     ORDER BY due_on IS NULL, due_on, created_at, id`, userId, JSON.stringify(threadIds))) {
    out.set(row.thread_id!, [...(out.get(row.thread_id!) ?? []), followUpJson(db, row, { at, timezone: tz, access: 'ok' })]);
  }
  return out;
}

// Threads among these with an open follow-up for this person: the Inbox rules' `assigned` fact.
export function assignedThreadIds(db: DB, userId: number, threadIdsJson: string): Set<number> {
  return new Set(all<{ thread_id: number }>(db,
    "SELECT DISTINCT thread_id FROM follow_ups WHERE assignee_id = ? AND state = 'open' AND thread_id IN (SELECT value FROM json_each(?))",
    userId, threadIdsJson).map((r) => r.thread_id));
}

// Realtime: everyone who can see the post. The creator and assignee hear about it too, so a list of
// "Assigned by me" stays right after either loses access.
export function emitFollowUpUpdated(deps: Pick<Deps, 'db' | 'events'>, row: FollowUpRow): void {
  const data = { followUp: followUpJson(deps.db, row, { post: postSummary(deps.db, row, null, new Set()) }) };
  emit(deps, row, 'follow_up.updated', data);
}

export function emitFollowUpDeleted(deps: Pick<Deps, 'db' | 'events'>, row: FollowUpRow): void {
  emit(deps, row, 'follow_up.deleted', { id: row.id, targetType: row.target_type, targetId: row.target_id, threadId: row.thread_id, conversationId: row.conversation_id });
}

function emit(deps: Pick<Deps, 'db' | 'events'>, row: FollowUpRow, type: string, data: unknown) {
  if (row.conversation_id != null) deps.events.toConversation(row.conversation_id, type, data);
  else if (row.thread_id != null) deps.events.toThread(row.thread_id, type, data);
}

// Brings the post back to the assignee: the thread into their Inbox and out of Done, or the
// conversation unread from the message (and out of the archive). Runs inside the caller's write.
export function surface(deps: Pick<Deps, 'db' | 'events'>, row: FollowUpRow): void {
  const { db } = deps;
  if (!canSeeTarget(db, row.assignee_id, row)) return;
  if (row.thread_id != null) {
    setThreadState(db, row.thread_id, row.assignee_id, { in_inbox: 1, done: 0 });
    publishThreadState(deps, row.workspace_id, row.thread_id, row.assignee_id);
    publishUnread(deps, row.workspace_id, [row.assignee_id]);
    return;
  }
  const target = loadTarget(db, 'message', row.target_id);
  if (!target || row.conversation_id == null) return;
  run(db,
    `UPDATE conversation_users SET last_read_obj_index = min(last_read_obj_index, ?), archived = 0
     WHERE conversation_id = ? AND user_id = ?`, Math.max(target.objIndex - 1, -1), row.conversation_id, row.assignee_id);
  const conv = one<ConversationRow>(db, 'SELECT * FROM conversations WHERE id = ?', row.conversation_id);
  if (conv) deps.events.toUsers([row.assignee_id], 'conversation.updated', row.workspace_id, conversationJson(db, conv, row.assignee_id));
  publishUnread(deps, row.workspace_id, [row.assignee_id]);
}

// Whether the due-day surfacing is owed now: the assignee's day is the due day and it's 09:00 or
// later there, or the due day has already gone by without it (the server was down).
export function dueNow(row: Pick<FollowUpRow, 'due_on' | 'surfaced_on' | 'state'>, timezone: string, at = now()): 'due' | 'missed' | null {
  if (row.state !== 'open' || !row.due_on || (row.surfaced_on != null && row.surfaced_on >= row.due_on)) return null;
  const today = localDay(timezone, at);
  if (today > row.due_on) return 'missed';
  if (today === row.due_on && localParts(timezone, at).h >= DUE_HOUR) return 'due';
  return null;
}

function urlOf(deps: Pick<Deps, 'db' | 'config'>, row: FollowUpRow): string {
  const base = deps.config.publicUrl;
  if (row.conversation_id != null) return `${base}/w/${row.workspace_id}/msg/${row.conversation_id}#m${row.target_id}`;
  const t = one<{ id: number; workspace_id: number; channel_id: number }>(deps.db, 'SELECT id, workspace_id, channel_id FROM threads WHERE id = ?', row.thread_id);
  return t ? threadUrl(deps.config, t, row.target_type === 'comment' ? row.target_id : undefined) : `${base}/w/${row.workspace_id}/follow-ups`;
}

const nameOf = (db: DB, id: number) => one<{ name: string }>(db, 'SELECT name FROM users WHERE id = ?', id)?.name ?? 'Someone';

type Notice = 'created' | 'due' | 'completed';

// Sent as mentions, so they reach people whose levels are set to mentions only and pass thread
// mutes; Snooze and Do Not Disturb still hold them. Nobody is told about their own action.
export function notifyFollowUp(deps: Deps, row: FollowUpRow, notice: Notice, actorId: number): void {
  const { db } = deps;
  const to = notice === 'completed' ? row.creator_id : row.assignee_id;
  if (to === actorId) return;
  const text = followUpText(row, loadTarget(db, row.target_type, row.target_id));
  const title = notice === 'created' ? `Follow-up from ${nameOf(db, row.creator_id)}`
    : notice === 'due' ? 'Due today' : `${nameOf(db, actorId)} completed your follow-up`;
  const body = notice === 'created' && row.due_on ? `${text}\nDue ${formatDay(row.due_on)}` : text;
  void notifyUsers(deps, {
    workspaceId: row.workspace_id, userIds: [to], kind: 'mention', title, body, url: urlOf(deps, row),
    ...(row.thread_id != null ? { threadId: row.thread_id } : { conversationId: row.conversation_id! }),
    targetType: row.target_type, targetId: row.target_id,
  }).catch((err) => console.error('follow-up notification failed', err));
}

// One pass: open follow-ups whose due day has come in their assignee's zone and haven't surfaced
// for it yet. surfaced_on makes it idempotent across ticks and restarts.
export function sweepFollowUps(deps: Deps, at = now()): number {
  const { db } = deps;
  // No zone is more than 14 hours ahead of UTC, so nothing due after tomorrow (UTC) can be due yet.
  const horizon = localDay('UTC', at + 86_400);
  const rows = all<FollowUpRow & { tz: string }>(db,
    `SELECT f.*, coalesce(u.timezone, 'UTC') AS tz FROM follow_ups f LEFT JOIN users u ON u.id = f.assignee_id
     WHERE f.state = 'open' AND f.due_on IS NOT NULL AND f.due_on <= ? AND (f.surfaced_on IS NULL OR f.surfaced_on < f.due_on)
     ORDER BY f.due_on, f.id LIMIT ?`, horizon, SWEEP_BATCH);
  let done = 0;
  for (const { tz, ...row } of rows) {
    if (!db.isOpen) break;
    const when = dueNow(row, tz, at);
    if (!when) continue;
    try {
      surfaceDue(deps, row, tz, at, when === 'due');
      done++;
    } catch (err) {
      console.error('follow-up sweep failed', err);
    }
  }
  return done;
}

// Surfaces one follow-up for its due day and records that it did. With `push`, says "Due today".
export function surfaceDue(deps: Deps, row: FollowUpRow, timezone: string, at = now(), push = true): void {
  const { db } = deps;
  const day = localDay(timezone, at);
  const claimed = tx(db, () => {
    const changed = run(db, "UPDATE follow_ups SET surfaced_on = ? WHERE id = ? AND state = 'open' AND (surfaced_on IS NULL OR surfaced_on < due_on)", day, row.id).changes;
    if (!Number(changed)) return false;
    surface(deps, row);
    return true;
  });
  if (claimed && push) notifyFollowUp(deps, row, 'due', 0);
}

// The event log replays follow_up events with the current row, to people who can still see its post.
export function installFollowUps(db: DB): void {
  eventLogFor(db).addProjector('follow_up', (row, viewer) => {
    const f = row.object_id == null ? undefined : getFollowUp(db, row.object_id);
    return f && canSeeTarget(db, viewer.userId, f) ? followUpJson(db, f) : undefined;
  });
}

registerSweep('follow-ups', (deps, at) => sweepFollowUps(deps, at));

// A post was deleted: its follow-ups go with it (a thread takes its comments' with it). Runs inside
// the delete's write; tells the post's audience and refreshes each assignee's Inbox row.
export function deleteFollowUpsOf(deps: Pick<Deps, 'db' | 'events'>, type: FollowUpTargetType, id: number): void {
  const { db } = deps;
  const rows = type === 'thread'
    ? all<FollowUpRow>(db, 'SELECT * FROM follow_ups WHERE thread_id = ?', id)
    : all<FollowUpRow>(db, 'SELECT * FROM follow_ups WHERE target_type = ? AND target_id = ?', type, id);
  if (!rows.length) return;
  run(db, 'DELETE FROM follow_ups WHERE id IN (SELECT value FROM json_each(?))', JSON.stringify(rows.map((r) => r.id)));
  for (const row of rows) {
    emitFollowUpDeleted(deps, row);
    if (row.thread_id != null && type !== 'thread') publishThreadState(deps, row.workspace_id, row.thread_id, row.assignee_id);
  }
}
