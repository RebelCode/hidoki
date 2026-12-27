import { all, jsonParse, nextId, now, one, run, tx, type DB } from '../db/db.ts';
import type { Deps } from '../http.ts';
import { canSeeChannel, canSeeThread } from '../permissions.ts';
import { publishComment, type CommentRow } from '../routes/comments.ts';
import { getThread, publishThread, type ThreadRow } from '../routes/threads.ts';
import { advanceRead, markChannelThreadsRead, publishUnread, threadState, unreadAudience } from './notify.ts';
import { loadMessageJson, type MessageRow } from './conversations.ts';
import { referencedThreadIds } from './mentions.ts';
import { indexThread } from './search-index.ts';

export type Actor = { id: number; name: string };

export type ThreadSystemType =
  | 'THREAD_CLOSED' | 'THREAD_REOPENED' | 'THREAD_MOVED' | 'THREAD_TITLE_UPDATED'
  | 'THREAD_PINNED' | 'THREAD_UNPINNED' | 'REFERENCE' | 'GITHUB_ISSUE' | 'NOTION_SAVED';

export type ConversationSystemType =
  | 'TITLE_SET' | 'TITLE_CHANGED' | 'TITLE_REMOVED' | 'USER_ADDED' | 'USER_REMOVED' | 'USER_LEFT' | 'USER_NOT_FOUND';

type Extra = Record<string, unknown>;

const WITH_INITIATOR = new Set(['THREAD_PINNED', 'THREAD_UNPINNED', 'THREAD_MOVED', 'THREAD_TITLE_UPDATED']);

const systemPayload = (type: string, actor: Actor, extra: Extra) => JSON.stringify({
  type, ...(WITH_INITIATOR.has(type) ? { initiator: actor.id } : {}), initiatorId: actor.id, initiatorName: actor.name, native: true, ...extra,
});

const CHANNEL_NAMED = new Set(['THREAD_PINNED', 'THREAD_UNPINNED', 'THREAD_MOVED']);
const REFERENCES = new Set(['REFERENCE', 'THREAD_REFERENCE']);
const SAFE_WHEN_REDACTED: Record<string, string[]> = {
  THREAD_PINNED: ['initiator', 'initiatorId', 'initiatorName'],
  THREAD_UNPINNED: ['initiator', 'initiatorId', 'initiatorName'],
  THREAD_MOVED: ['initiator', 'initiatorId', 'initiatorName'],
};

export function viewerDependent(raw: string | null): boolean {
  const type = raw ? jsonParse<{ type?: string } | null>(raw, null)?.type : undefined;
  return !!type && (REFERENCES.has(type) || CHANNEL_NAMED.has(type));
}

function redacted(m: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { type: m.type };
  if (m.native === true) out.native = true;
  for (const key of SAFE_WHEN_REDACTED[m.type as string] ?? []) if (key in m) out[key] = m[key];
  out.redacted = true;
  return out;
}

export function redactReference(db: DB, sm: unknown, viewerId: number | null): unknown {
  const m = sm as { type?: string; threadId?: unknown; channelId?: unknown } | null;
  if (!m || typeof m.type !== 'string') return sm;
  if (CHANNEL_NAMED.has(m.type)) {
    if (typeof m.channelId === 'number' && viewerId !== null && canSeeChannel(db, viewerId, m.channelId)) return sm;
    return redacted(m as Record<string, unknown>);
  }
  if (REFERENCES.has(m.type)) {
    if (typeof m.threadId === 'number' && viewerId !== null && canSeeThread(db, viewerId, m.threadId)) return sm;
    return redacted(m as Record<string, unknown>);
  }
  return sm;
}

export function hidesAuthor(original: unknown, shown: unknown): boolean {
  return shown !== original;
}

export function isNativeSystemMessage(raw: string | null): boolean {
  return !!raw && jsonParse<{ native?: boolean } | null>(raw, null)?.native === true;
}

export function postThreadSystemMessage(deps: Deps, threadId: number, type: ThreadSystemType, actor: Actor, extra: Extra = {}): CommentRow {
  const { db } = deps;
  const id = tx(db, () => {
    const thread = getThread(db, threadId)!;
    const id = nextId(db, 'comments');
    const objIndex = thread.last_obj_index + 1;
    const t = now();
    run(db,
      `INSERT INTO comments (id, thread_id, channel_id, workspace_id, creator, content, posted_at, obj_index, system_message)
       VALUES (?, ?, ?, ?, ?, '', ?, ?, ?)`,
      id, thread.id, thread.channel_id, thread.workspace_id, actor.id, t, objIndex, systemPayload(type, actor, extra));
    const caughtUp = threadState(db, thread.id, actor.id).lastReadObjIndex >= thread.last_obj_index;
    run(db, 'UPDATE threads SET last_obj_index = ?, last_updated_at = ? WHERE id = ?', objIndex, t, thread.id);
    if (caughtUp) advanceRead(db, thread.id, actor.id, objIndex);
    return id;
  });
  const row = one<CommentRow>(db, 'SELECT * FROM comments WHERE id = ?', id)!;
  publishComment(deps, 'comment.created', row);
  publishThread(deps, threadId, 'thread.updated');
  publishUnread(deps, row.workspace_id, [...unreadAudience(db, getThread(db, threadId)!), actor.id]);
  return row;
}

export function postConversationSystemMessage(deps: Deps, conversationId: number, type: ConversationSystemType, actor: Actor, extra: Extra = {}): MessageRow {
  const { db, events } = deps;
  const id = tx(db, () => {
    const conv = one<{ workspace_id: number; last_obj_index: number }>(db, 'SELECT workspace_id, last_obj_index FROM conversations WHERE id = ?', conversationId)!;
    const id = nextId(db, 'conversation_messages');
    const objIndex = conv.last_obj_index + 1;
    const t = now();
    run(db,
      `INSERT INTO conversation_messages (id, conversation_id, workspace_id, creator, content, posted_at, obj_index, system_message)
       VALUES (?, ?, ?, ?, '', ?, ?, ?)`,
      id, conversationId, conv.workspace_id, actor.id, t, objIndex, systemPayload(type, actor, extra));
    run(db, 'UPDATE conversations SET last_obj_index = ?, last_active_at = ? WHERE id = ?', objIndex, t, conversationId);
    run(db,
      'UPDATE conversation_users SET last_read_obj_index = ? WHERE conversation_id = ? AND user_id = ? AND last_read_obj_index >= ?',
      objIndex, conversationId, actor.id, conv.last_obj_index);
    return id;
  });
  const row = one<MessageRow>(db, 'SELECT * FROM conversation_messages WHERE id = ?', id)!;
  events.toConversation(conversationId, 'message.created', loadMessageJson(db, row));
  publishUnread(deps, row.workspace_id, all<{ user_id: number }>(db, 'SELECT user_id FROM conversation_users WHERE conversation_id = ?', conversationId).map((r) => r.user_id));
  return row;
}

// Twist opens every new channel with a "General" thread whose opening post is this system row.
// It is read for the founding members and never queued for Twist.
export function createGeneralThread(db: DB, channel: { id: number; workspace_id: number }, creatorId: number, memberIds: number[]): number {
  const id = nextId(db, 'threads');
  const t = now();
  run(db,
    `INSERT INTO threads (id, workspace_id, channel_id, creator, title, content, posted_at, last_updated_at, system_message)
     VALUES (?, ?, ?, ?, 'General', '', ?, ?, ?)`,
    id, channel.workspace_id, channel.id, creatorId, t, t, JSON.stringify({ type: 'GENERAL_THREAD_CREATED', native: true }));
  run(db, 'INSERT INTO thread_participants (thread_id, user_id) VALUES (?, ?)', id, creatorId);
  indexThread(db, { id, workspace_id: channel.workspace_id, channel_id: channel.id, title: 'General', content: '' });
  markChannelThreadsRead(db, channel.id, memberIds);
  return id;
}

export const MAX_REFERENCES_PER_POST = 10;

export function writeReferences(deps: Deps, source: { thread: ThreadRow; commentId?: number }, author: Actor, content: string): void {
  const { db } = deps;
  const from = source.thread;
  const targets = referencedThreadIds(content, from.workspace_id, deps.config.publicUrl).filter((id) => id !== from.id).slice(0, MAX_REFERENCES_PER_POST);
  for (const targetId of targets) {
    if (!canSeeThread(db, author.id, targetId)) continue;
    const target = getThread(db, targetId);
    if (!target || target.deleted || target.workspace_id !== from.workspace_id) continue;
    if (one(db, 'SELECT 1 FROM channels WHERE id = ? AND archived = 1', target.channel_id)) continue;
    const already = one(db,
      "SELECT 1 FROM comments WHERE thread_id = ? AND json_extract(system_message, '$.type') = 'REFERENCE' AND json_extract(system_message, '$.threadId') = ?",
      target.id, from.id);
    if (already) continue;
    postThreadSystemMessage(deps, target.id, 'REFERENCE', author,
      { channelId: from.channel_id, threadId: from.id, commentId: source.commentId ?? null });
  }
}

export const channelName = (db: DB, channelId: number) =>
  one<{ name: string }>(db, 'SELECT name FROM channels WHERE id = ?', channelId)?.name ?? '';

export const userName = (db: DB, userId: number) =>
  one<{ name: string }>(db, 'SELECT name FROM users WHERE id = ?', userId)?.name ?? '';
