import { syntheticOperation, type Target } from '../api/boundary.ts';
import { newRequestId } from '../auth/middleware.ts';
import { all, jsonParse, now, one, run, type DB } from '../db/db.ts';
import type { ChannelRow, ScheduledPostRow, UserRow } from '../db/rows.ts';
import { HttpError } from '../errors.ts';
import type { Deps } from '../http.ts';
import { canSeeChannel, canSeeConversation, workspaceRole } from '../permissions.ts';
import { createCommentRecord } from '../routes/comments.ts';
import { createThreadRecord, getThread, storedAudience, type PostInput } from '../routes/threads.ts';
import { agentHold, responsibleFor, type AgentHold } from './agents.ts';
import { normalizeAttachments, postMessage } from './conversations.ts';
import { eventLogFor } from './event-log.ts';
import { notifyUsers } from './notify.ts';
import type { Part } from './parts.ts';
import { storedPoll } from './polls.ts';
import { registerSweep } from './scheduler.ts';

// Send later (scheduled posts). A row holds a thread, comment or message exactly as its author
// would have sent it. At send_at the sweep posts it through the same record functions the create
// routes use, as the author, after checking again that they may still post there. Posting and
// deleting the row happen in one transaction, so a crash never posts twice: a row still 'sending'
// after a restart never posted, and goes back to 'scheduled'.

export const MAX_SCHEDULED_PER_PERSON = 100;
export const SWEEP_BATCH = 50;
export const MAX_ATTEMPTS = 3;
export const RETRY_AFTER_SEC = 60;

export type FailureCode = 'not_member' | 'thread_deleted' | 'channel_archived' | 'channel_deleted' | 'read_only' | AgentHold | 'error';

// What the apps show under a "Not sent" item. A conversation gets its own wording for not_member.
export function failureMessage(code: FailureCode | string, kind: ScheduledPostRow['kind']): string {
  switch (code) {
    case 'not_member':
      return kind === 'message' ? "You're no longer in this conversation." : "You're no longer in this channel.";
    case 'thread_deleted':
      return 'The thread was deleted.';
    case 'channel_archived':
      return 'The channel was archived.';
    case 'channel_deleted':
      return 'The channel was deleted.';
    case 'read_only':
      return 'This workspace is read-only.';
    case 'agent_paused':
      return 'The agent is paused.';
    case 'credential_revoked':
      return "The agent's key was revoked.";
    default:
      return 'Something went wrong. Try sending it now.';
  }
}

// A reason the post can't go where it was meant to. Anything else thrown while sending is unknown.
export class SendFailure extends Error {
  readonly code: FailureCode;
  constructor(code: FailureCode) {
    super(code);
    this.code = code;
  }
}

export const getScheduledPost = (db: DB, id: number) => one<ScheduledPostRow>(db, 'SELECT * FROM scheduled_posts WHERE id = ?', id);

export function scheduledPostJson(row: ScheduledPostRow) {
  return {
    object: 'scheduled_post' as const,
    id: row.id,
    workspaceId: row.workspace_id,
    kind: row.kind,
    channelId: row.channel_id,
    threadId: row.thread_id,
    conversationId: row.conversation_id,
    title: row.title,
    content: row.content,
    attachments: jsonParse<Record<string, unknown>[]>(row.attachments, []),
    recipients: row.recipients == null ? null : jsonParse<number[]>(row.recipients, []),
    groups: row.groups == null ? null : jsonParse<number[]>(row.groups, []),
    notifyAudience: (row.notify_audience ?? null) as 'participants' | 'channel' | 'thread' | null,
    parts: row.parts == null ? null : jsonParse<unknown[]>(row.parts, []),
    poll: row.poll == null ? null : jsonParse<Record<string, unknown>>(row.poll, {}),
    sendAt: row.send_at,
    status: row.status,
    error: row.status === 'failed' && row.error_code ? { code: row.error_code, message: failureMessage(row.error_code, row.kind) } : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// The place the post goes, for the boundary: approval policies and channel-fenced credentials
// judge a scheduled post by its destination, as they would the post itself.
export function destinationTarget(db: DB, row: Pick<ScheduledPostRow, 'id' | 'workspace_id' | 'kind' | 'channel_id' | 'thread_id' | 'conversation_id'>): Target {
  if (row.kind === 'message') return { type: 'conversation', id: row.conversation_id!, workspaceId: row.workspace_id, conversationId: row.conversation_id };
  if (row.kind === 'comment') {
    const channelId = getThread(db, row.thread_id!)?.channel_id ?? null;
    return { type: 'thread', id: row.thread_id!, workspaceId: row.workspace_id, channelId };
  }
  return { type: 'channel', id: row.channel_id!, workspaceId: row.workspace_id, channelId: row.channel_id };
}

export function emitScheduledUpdated(deps: Pick<Deps, 'db' | 'events'>, row: ScheduledPostRow): void {
  deps.events.toUsers([row.user_id], 'scheduled_post.updated', row.workspace_id, { scheduledPost: scheduledPostJson(row), ...placeOf(row) });
}

export function emitScheduledDeleted(deps: Pick<Deps, 'events'>, row: ScheduledPostRow, sent?: { type: string; id: number }): void {
  deps.events.toUsers([row.user_id], 'scheduled_post.deleted', row.workspace_id, { id: row.id, ...placeOf(row), ...(sent ? { sent } : {}) });
}

// Carried on the events so a channel-fenced or messages-less credential's stream judges them by place.
const placeOf = (row: ScheduledPostRow) => (row.kind === 'message' ? { conversationId: row.conversation_id } : {});

// The checks the create routes run before writing, as the author, now. Throws SendFailure.
export function checkDestination(deps: Pick<Deps, 'db' | 'billing'>, row: ScheduledPostRow): UserRow {
  const { db } = deps;
  const user = one<UserRow>(db, 'SELECT * FROM users WHERE id = ? AND removed = 0', row.user_id);
  if (!user || !workspaceRole(db, row.workspace_id, user.id)) throw new SendFailure('not_member');
  const hold = agentHold(db, user, row.credential_id);
  if (hold) throw new SendFailure(hold);
  if (deps.billing?.isReadOnlyWorkspace(row.workspace_id)) throw new SendFailure('read_only');
  if (row.kind === 'message') {
    if (!row.conversation_id || !canSeeConversation(db, user.id, row.conversation_id)) throw new SendFailure('not_member');
    return user;
  }
  let channelId = row.channel_id;
  if (row.kind === 'comment') {
    const thread = row.thread_id == null ? undefined : getThread(db, row.thread_id);
    if (!thread || thread.deleted) throw new SendFailure('thread_deleted');
    channelId = thread.channel_id;
  }
  const channel = channelId == null ? undefined : one<ChannelRow>(db, 'SELECT * FROM channels WHERE id = ?', channelId);
  if (!channel || channel.workspace_id !== row.workspace_id) throw new SendFailure('channel_deleted');
  if (!canSeeChannel(db, user.id, channel.id)) throw new SendFailure('not_member');
  if (channel.archived) throw new SendFailure('channel_archived');
  return user;
}

export type Sent = { type: 'thread' | 'comment' | 'message'; id: number };

// Posts the row and deletes it. Runs inside the caller's boundary mutation, so the post, its
// events and the delete commit together.
export function postScheduled(deps: Deps, row: ScheduledPostRow, user: UserRow): Sent {
  const { db } = deps;
  const stamp = { ai: row.ai === 1, viaClientId: row.via_client_id };
  const base: PostInput = {
    content: row.content,
    attachments: jsonParse(row.attachments, []),
    ...storedAudience(db, row.workspace_id, row),
    notifyAudience: (row.notify_audience ?? undefined) as PostInput['notifyAudience'],
    parts: row.parts == null ? undefined : jsonParse<Part[]>(row.parts, []),
    // The closing time was checked when it was scheduled; closesIn counts from now.
    poll: storedPoll(row.poll) ?? undefined,
    pollStrict: false,
    creatorId: user.id,
    creatorName: user.name,
    stamp,
  };
  let sent: Sent;
  if (row.kind === 'thread') {
    const channel = one<ChannelRow>(db, 'SELECT * FROM channels WHERE id = ?', row.channel_id!)!;
    sent = { type: 'thread', id: createThreadRecord(deps, { ...base, channel, title: row.title ?? '' }).id };
  } else if (row.kind === 'comment') {
    sent = { type: 'comment', id: createCommentRecord(deps, { ...base, thread: getThread(db, row.thread_id!)! }).id };
  } else {
    const attachments = normalizeAttachments(db, row.workspace_id, jsonParse(row.attachments, []));
    const m = postMessage(deps, {
      conversationId: row.conversation_id!, creator: user.id, content: row.content, attachments, markReadFor: user.id, stamp, parts: base.parts,
      poll: base.poll, pollStrict: false,
    });
    sent = { type: 'message', id: m.id };
  }
  run(db, 'DELETE FROM scheduled_posts WHERE id = ?', row.id);
  emitScheduledDeleted(deps, row, sent);
  return sent;
}

// An error from a record function that means the place refused the post, as a failure reason.
export function failureOf(err: unknown): FailureCode | null {
  if (err instanceof SendFailure) return err.code;
  if (err instanceof HttpError && err.status === 404) return 'not_member';
  if (err instanceof HttpError && /archived/i.test(err.message)) return 'channel_archived';
  return null;
}

export function markFailed(deps: Pick<Deps, 'db' | 'events'>, id: number, code: FailureCode): ScheduledPostRow | undefined {
  run(deps.db, "UPDATE scheduled_posts SET status = 'failed', error_code = ?, updated_at = ? WHERE id = ?", code, now(), id);
  const row = getScheduledPost(deps.db, id);
  if (row) emitScheduledUpdated(deps, row);
  return row;
}

// The author, or for an agent's post the person who answers for it, who may not see the place it
// was going, so it isn't named.
function tellAuthor(deps: Deps, row: ScheduledPostRow): void {
  const { db } = deps;
  const told = responsibleFor(db, row.workspace_id, row.user_id);
  const agent = one<{ name: string }>(db, "SELECT name FROM users WHERE id = ? AND kind = 'agent'", row.user_id);
  const reason = row.error_code === 'not_member' && agent ? 'It can no longer post there.' : failureMessage(row.error_code ?? 'error', row.kind);
  const message = agent ? `A post ${agent.name} scheduled wasn't sent. ${reason}` : reason;
  // A mention, so it reaches people whose levels are set to mentions only.
  void notifyUsers(deps, {
    workspaceId: row.workspace_id, userIds: told, kind: 'mention', title: 'Scheduled post not sent', body: message,
    url: `${deps.config.publicUrl}/w/${row.workspace_id}${agent ? '/settings/agents' : '/saved/scheduled'}`,
  }).catch(() => {});
}

// One due row, claimed as 'sending' by the sweep. Returns what was posted, or null if it wasn't.
export function sendScheduled(deps: Deps, row: ScheduledPostRow, at = now()): Sent | null {
  const { db } = deps;
  try {
    const user = checkDestination(deps, row);
    const target = destinationTarget(db, row);
    return deps.boundary.mutate(
      { operation: syntheticOperation('sendScheduledPost'), credential: null, user, target, delegation: null, requestId: newRequestId() },
      () => postScheduled(deps, row, user),
    );
  } catch (err) {
    if (!db.isOpen) return null;
    const known = failureOf(err);
    if (!known && row.attempts < MAX_ATTEMPTS) {
      console.error('scheduled post failed, retrying', err);
      run(db, "UPDATE scheduled_posts SET status = 'scheduled', send_at = ?, updated_at = ? WHERE id = ?", at + RETRY_AFTER_SEC, now(), row.id);
      const retry = getScheduledPost(db, row.id);
      if (retry) emitScheduledUpdated(deps, retry);
      return null;
    }
    if (!known) console.error('scheduled post failed', err);
    const failed = markFailed(deps, row.id, known ?? 'error');
    if (failed) tellAuthor(deps, failed);
    return null;
  }
}

// Due rows, soonest first, a batch at a time.
export async function sweepScheduledPosts(deps: Deps, at = now()): Promise<number> {
  const { db } = deps;
  const due = all<{ id: number }>(db,
    "SELECT id FROM scheduled_posts WHERE status = 'scheduled' AND send_at <= ? ORDER BY send_at, id LIMIT ?", at, SWEEP_BATCH).map((r) => r.id);
  if (!due.length) return 0;
  const ids = JSON.stringify(due);
  run(db, "UPDATE scheduled_posts SET status = 'sending', attempts = attempts + 1 WHERE status = 'scheduled' AND id IN (SELECT value FROM json_each(?))", ids);
  const claimed = all<ScheduledPostRow>(db,
    "SELECT * FROM scheduled_posts WHERE status = 'sending' AND id IN (SELECT value FROM json_each(?)) ORDER BY send_at, id", ids);
  for (const row of claimed) {
    if (!db.isOpen) break;
    sendScheduled(deps, row, at);
  }
  return claimed.length;
}

// After a restart: a row left 'sending' never posted (the post and the delete commit together).
export function resetSending(db: DB): number {
  return Number(run(db, "UPDATE scheduled_posts SET status = 'scheduled' WHERE status = 'sending'").changes);
}

// The event log replays scheduled_post events to their author only, with the current row.
export function installScheduledPosts(db: DB): void {
  eventLogFor(db).addProjector('scheduled_post', (row, viewer) => {
    const p = row.object_id == null ? undefined : getScheduledPost(db, row.object_id);
    return p && p.user_id === viewer.userId ? scheduledPostJson(p) : undefined;
  });
}

registerSweep('scheduled-posts', { start: (deps) => void resetSending(deps.db), run: (deps, at) => sweepScheduledPosts(deps, at) });