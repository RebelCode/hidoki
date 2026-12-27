import { channelFenced, type Credential } from '../auth/credentials.ts';
import { one, type DB } from '../db/db.ts';
import { canSeeChannel, canSeeConversation, canSeeThread } from '../permissions.ts';

// The question a destructive tool asks names what it acts on. The excerpt or name shows only when
// the caller could read it through the route anyway, so asking never reveals more than the API.

export type Asker = { db: DB; userId: number; credential: Credential };
export type Confirm = (args: Record<string, unknown>, asker: Asker) => string;

// The tool's own parse coerces "15" to 15, so the question must read it the same way.
const idOf = (v: unknown) => {
  const n = typeof v === 'string' && /^[1-9]\d{0,15}$/.test(v) ? Number(v) : v;
  return typeof n === 'number' && Number.isSafeInteger(n) && n > 0 ? n : null;
};
// Text from a title, body or name goes after the fixed id, without format characters (bidi
// overrides among them) and with its double quotes made single, so it can't close its quotes and
// pass for the question.
const excerpt = (s: unknown) => {
  const flat = (typeof s === 'string' ? s : '').replace(/\p{Cf}/gu, '').replace(/"/g, "'").replace(/[\s\p{Cc}]+/gu, ' ').trim();
  return flat.length > 80 ? flat.slice(0, 79) + '…' : flat;
};
const bound = (c: Credential, workspaceId: number) => c.workspaceId == null || c.workspaceId === workspaceId;
const inChannel = (a: Asker, channelId: number, workspaceId: number) =>
  canSeeChannel(a.db, a.userId, channelId) && bound(a.credential, workspaceId) && (!a.credential.channelIds || a.credential.channelIds.includes(channelId));
const inConversation = (a: Asker, conversationId: number, workspaceId: number) =>
  canSeeConversation(a.db, a.userId, conversationId) && bound(a.credential, workspaceId) && !channelFenced(a.credential);

export const deleteComment: Confirm = (args, a) => {
  const id = idOf(args.commentId);
  const row = id && one<{ content: string; thread_id: number; channel_id: number; workspace_id: number; title: string }>(a.db,
    'SELECT c.content, c.thread_id, t.channel_id, t.workspace_id, t.title FROM comments c JOIN threads t ON t.id = c.thread_id WHERE c.id = ? AND c.deleted = 0', id);
  const shown = row && canSeeThread(a.db, a.userId, row.thread_id) && inChannel(a, row.channel_id, row.workspace_id);
  return `Delete this comment (id ${id ?? '?'})? This cannot be undone.${shown ? ` It's in "${excerpt(row.title)}" and reads "${excerpt(row.content)}".` : ''}`;
};

export const deleteMessage: Confirm = (args, a) => {
  const id = idOf(args.messageId);
  const row = id && one<{ content: string; conversation_id: number; workspace_id: number }>(a.db,
    'SELECT content, conversation_id, workspace_id FROM conversation_messages WHERE id = ? AND deleted = 0', id);
  const shown = row && inConversation(a, row.conversation_id, row.workspace_id);
  return `Delete this message (id ${id ?? '?'})? This cannot be undone.${shown ? ` It reads "${excerpt(row.content)}".` : ''}`;
};

export const removeParticipant: Confirm = (args, a) => {
  const conversationId = idOf(args.conversationId);
  const userId = idOf(args.userId);
  const row = conversationId && userId && one<{ name: string; workspace_id: number }>(a.db,
    `SELECT u.name, c.workspace_id FROM conversations c JOIN conversation_users cu ON cu.conversation_id = c.id AND cu.user_id = ?
     JOIN users u ON u.id = cu.user_id WHERE c.id = ?`, userId, conversationId);
  const shown = row && inConversation(a, conversationId!, row.workspace_id);
  return `Remove this person (id ${userId ?? '?'}) from the conversation (id ${conversationId ?? '?'})?${shown ? ` Name: "${excerpt(row.name)}".` : ''}`;
};

export const leaveChannel: Confirm = (args, a) => {
  const id = idOf(args.channelId);
  const row = id && one<{ name: string; workspace_id: number }>(a.db, 'SELECT name, workspace_id FROM channels WHERE id = ?', id);
  return `Leave this channel (id ${id ?? '?'})?${row && inChannel(a, id!, row.workspace_id) ? ` Name: "${excerpt(row.name)}".` : ''}`;
};

export const cancelScheduledPost: Confirm = (args, a) => {
  const id = idOf(args.scheduledPostId);
  const row = id && one<{ content: string; title: string | null; user_id: number; workspace_id: number }>(a.db,
    'SELECT content, title, user_id, workspace_id FROM scheduled_posts WHERE id = ?', id);
  const shown = row && row.user_id === a.userId && bound(a.credential, row.workspace_id);
  return `Delete this scheduled post (id ${id ?? '?'})? It won't be sent.${shown ? ` It reads "${excerpt(row.title || row.content)}".` : ''}`;
};
