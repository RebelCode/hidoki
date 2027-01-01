import type { Boundary } from '../api/boundary.ts';
import { postAuthorship, writeAuthorStamp, type AuthorStamp } from './agents.ts';
import { problem } from '../api/problems.ts';
import { channelFenced, type Credential } from '../auth/credentials.ts';
import { all, jsonParse, nextId, now, one, run, tx, type DB } from '../db/db.ts';
import { badRequest, forbidden, notFound } from '../errors.ts';
import type { Deps } from '../http.ts';
import { canSeeConversation, visibleUserIdsForConversation } from '../permissions.ts';
import type { UserRow } from '../db/rows.ts';
import { attachmentSummary } from './content.ts';
import { mentionedUserIds, postContent } from '../routes/threads.ts';
import { insertPoll } from './polls.ts';
import type { PollInput } from './poll-input.ts';
import { authorLabel, notifyUsers, publishUnread, recordMentions } from './notify.ts';
import { emitWebhookEvent } from './outgoing-webhooks.ts';
import { indexMessage } from './search-index.ts';
import { nameReactions, reactionsFor, reactionsLine, type NamedReactions } from '../routes/reactions.ts';
import { attachmentJson, isAiUser } from './serialize.ts';
import { getFile, linkFiles, unlinkFiles } from './files.ts';
import { z } from 'zod';
import { enqueueTwist } from '../sync/twist/outbox.ts';
import { authorParts, partsJson, postSnippet, type Part } from './parts.ts';
import { blockedBy, blockers, hasBlocked, stripPost } from './blocks.ts';
import { linkPreviewJson, queueLinkPreview, workspacePreviewsOn } from './link-preview.ts';
import { followUpsOn, type FollowUpJson } from './follow-ups.ts';

export type Mask = { name: string; avatarUrl: string | null };

export type ConversationRow = {
  id: number;
  workspace_id: number;
  title: string | null;
  private: number;
  creator: number | null;
  created_at: number;
  last_active_at: number;
  last_obj_index: number;
};

export type MessageRow = {
  id: number;
  conversation_id: number;
  workspace_id: number;
  creator: number | null;
  content: string;
  posted_at: number;
  last_edited_at: number | null;
  obj_index: number;
  deleted: number;
  system_message: string | null;
  mask: string | null;
  attachments: string;
  parts?: string | null;
  link_preview?: string | null;
  version?: number;
};

type MemberRow = { user_id: number; last_read_obj_index: number; archived: number; muted_until: number | null };

export const MAX_CONTENT = 100_000;

export const attachmentSchema = z.object({
  fileId: z.string().max(100).optional(),
  url: z.string().max(2000).optional(),
  fileName: z.string().max(300).optional(),
  mime: z.string().max(200).optional(),
  size: z.number().int().nonnegative().optional(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  title: z.string().max(500).optional(),
  description: z.string().max(2000).optional(),
  image: z.string().max(2000).optional(),
});

export const attachmentsSchema = z.array(attachmentSchema).max(20);

const isWebUrl = (value: string) => {
  try {
    return ['http:', 'https:'].includes(new URL(value).protocol);
  } catch {
    return false;
  }
};

export function normalizeAttachments(db: DB, workspaceId: number, items: z.infer<typeof attachmentsSchema>): object[] {
  return items.map((item) => {
    if (item.fileId) {
      const f = getFile(db, item.fileId);
      if (!f || f.workspace_id !== workspaceId) throw badRequest(`Unknown file ${item.fileId}`, 'invalid_attachment');
      return { ...attachmentJson(f), ...(item.title ? { title: item.title } : {}), ...(item.description ? { description: item.description } : {}) };
    }
    if (!item.url || !isWebUrl(item.url) || !item.fileName) throw badRequest('Attachment needs a fileId, or an http(s) url and fileName', 'invalid_attachment');
    if (item.image && !isWebUrl(item.image)) throw badRequest('Attachment image must be an http(s) url', 'invalid_attachment');
    return { ...item, mime: item.mime ?? 'application/octet-stream', size: item.size ?? 0 };
  });
}

export const fileIdsOf = (attachments: object[]): string[] =>
  attachments.flatMap((a) => ((a as { fileId?: string }).fileId ? [(a as { fileId: string }).fileId] : []));

export function replaceMessageFiles(db: DB, messageId: number, before: object[], after: object[], actorId: number): void {
  const keep = new Set(fileIdsOf(after));
  unlinkFiles(db, 'message', messageId, fileIdsOf(before).filter((id) => !keep.has(id)));
  linkFiles(db, 'message', messageId, [...keep], actorId);
}

export function loadMembers(db: DB, conversationId: number): MemberRow[] {
  return all<MemberRow>(db,
    'SELECT user_id, last_read_obj_index, archived, muted_until FROM conversation_users WHERE conversation_id = ? ORDER BY user_id', conversationId);
}

export const CONVERSATION_KINDS = ['direct', 'group', 'self'] as const;
export type ConversationKind = (typeof CONVERSATION_KINDS)[number];

// What kind of conversation this is, from the member count alone: 1 is a note to yourself,
// 2 is one-on-one, 3 or more is a group. A title does not change it. Every app uses this rule.
export function conversationKind(memberCount: number): ConversationKind {
  if (memberCount <= 1) return 'self';
  return memberCount === 2 ? 'direct' : 'group';
}

// The same rule as SQL, for filtering a list: `c` is the conversations alias.
export const conversationKindSql = `CASE (SELECT count(*) FROM conversation_users k WHERE k.conversation_id = c.id)
  WHEN 0 THEN 'self' WHEN 1 THEN 'self' WHEN 2 THEN 'direct' ELSE 'group' END`;

// Whether a person ever posted in the conversation aliased `c`. System rows aren't history.
export const hasPostsSql = (c: string) =>
  `EXISTS (SELECT 1 FROM conversation_messages p WHERE p.conversation_id = ${c}.id AND p.deleted = 0 AND p.system_message IS NULL)`;

// Two people can end up with two untitled private chats, one holding their history and one nobody
// ever posted in (started here before the history was imported). The empty one is left out of the
// member's list while the other has posts. Nothing is deleted: it still opens by id and a first post
// brings it back. Needs `c` (the conversation) and `cu` (the member's row) in the query.
export const emptyDuplicateSql = `(c.private = 1 AND coalesce(c.title, '') = '' AND cu.last_read_obj_index >= c.last_obj_index
  AND NOT ${hasPostsSql('c')}
  AND (SELECT count(*) FROM conversation_users n WHERE n.conversation_id = c.id) = 2
  AND EXISTS (SELECT 1 FROM conversation_users them
    CROSS JOIN conversation_users theirs ON theirs.user_id = them.user_id AND theirs.conversation_id <> c.id
    JOIN conversation_users mine ON mine.conversation_id = theirs.conversation_id AND mine.user_id = cu.user_id
    JOIN conversations o ON o.id = theirs.conversation_id
    WHERE them.conversation_id = c.id AND them.user_id <> cu.user_id
      AND o.workspace_id = c.workspace_id AND o.private = 1 AND coalesce(o.title, '') = ''
      AND (SELECT count(*) FROM conversation_users m WHERE m.conversation_id = o.id) = 2
      AND ${hasPostsSql('o')}))`;

export function conversationJson(db: DB, conv: ConversationRow, viewerId: number) {
  const members = loadMembers(db, conv.id);
  const me = members.find((m) => m.user_id === viewerId);
  const last = one<{ id: number; content: string; parts: string | null; creator: number | null; attachments: string }>(db,
    "SELECT id, content, parts, creator, attachments FROM conversation_messages WHERE conversation_id = ? AND deleted = 0 AND NOT (content = '' AND system_message IS NOT NULL) ORDER BY obj_index DESC LIMIT 1", conv.id);
  const lastBlocked = last?.creator != null && blockedBy(db, viewerId).has(last.creator);
  return {
    id: conv.id,
    workspaceId: conv.workspace_id,
    title: conv.title,
    private: !!conv.private,
    creator: conv.creator,
    createdAt: conv.created_at,
    userIds: members.map((m) => m.user_id),
    kind: conversationKind(members.length),
    lastActiveAt: conv.last_active_at,
    lastObjIndex: conv.last_obj_index,
    lastReadObjIndex: me?.last_read_obj_index ?? conv.last_obj_index,
    unread: !!me && conv.last_obj_index > me.last_read_obj_index,
    archived: !!me?.archived,
    mutedUntil: me?.muted_until ?? null,
    snippet: last && !lastBlocked ? postSnippet(last) : '',
    snippetAttachments: last && !lastBlocked ? attachmentSummary(last.attachments) : [],
    snippetReactions: last && !lastBlocked ? reactionsFor(db, 'message', [last.id]).get(last.id) ?? {} : {},
    ...(last?.creator != null ? { snippetCreator: last.creator } : {}),
  };
}

// followUps: the message's follow-ups when the caller loaded them for a page; otherwise read here.
export function messageJson(m: MessageRow, reactions: Record<string, number[]> = {}, db: DB | null = null, viewerId?: number, followUps?: FollowUpJson[]) {
  const json = {
    id: m.id,
    conversationId: m.conversation_id,
    workspaceId: m.workspace_id,
    creator: m.creator,
    content: m.deleted ? '' : m.content,
    postedAt: m.posted_at,
    lastEditedAt: m.last_edited_at,
    objIndex: m.obj_index,
    deleted: !!m.deleted,
    systemMessage: jsonParse(m.system_message, null),
    mask: jsonParse<Mask | null>(m.mask, null),
    attachments: m.deleted ? [] : jsonParse<object[]>(m.attachments, []),
    linkPreview: m.deleted ? null : linkPreviewJson(m.link_preview, db ? workspacePreviewsOn(db, m.workspace_id) : true),
    reactions: m.deleted ? {} : reactions,
    followUps: m.deleted ? [] : followUps ?? (db ? followUpsOn(db, 'message', m.id) : []),
    ...postAuthorship(db, m),
    ...(m.deleted ? {} : partsJson(m)),
  };
  const hidden = db && viewerId !== undefined && !m.deleted && m.creator != null && !m.system_message && hasBlocked(db, viewerId, m.creator);
  return hidden ? stripPost(json) : json;
}

export function loadMessageJson(db: DB, m: MessageRow, viewerId?: number) {
  return messageJson(m, reactionsFor(db, 'message', [m.id]).get(m.id), db, viewerId);
}

export function publishConversation(deps: Deps, conv: ConversationRow, type: 'conversation.created' | 'conversation.updated', userIds?: number[]) {
  for (const uid of new Set(userIds ?? visibleUserIdsForConversation(deps.db, conv.id))) {
    deps.events.toUsers([uid], type, conv.workspace_id, conversationJson(deps.db, conv, uid));
  }
}

export function requireConversation(db: DB, userId: number, id: number): ConversationRow {
  const conv = one<ConversationRow>(db, 'SELECT * FROM conversations WHERE id = ?', id);
  if (!conv || !canSeeConversation(db, userId, id)) throw notFound('Conversation not found');
  return conv;
}

// A conversation was last active when its newest message was posted. Imports and sync write a
// message with its original time after posting it, so they settle the conversation from its
// messages instead of keeping the moment they ran. Messages posted here carry their real time, so
// newer local activity is never moved back.
export function settleLastActive(db: DB, conversationId: number): void {
  run(db,
    'UPDATE conversations SET last_active_at = max(created_at, coalesce((SELECT max(posted_at) FROM conversation_messages WHERE conversation_id = ?), 0)) WHERE id = ?',
    conversationId, conversationId);
}

export type PostOptions = {
  conversationId: number;
  creator: number;
  content: string;
  attachments?: object[];
  mask?: Mask | null;
  markReadFor?: number | null;
  systemMessage?: string | null;
  stamp?: AuthorStamp;
  parts?: Part[];
  poll?: PollInput;
  pollStrict?: boolean;
  // 'public' when its links are never fetched from a private site.
  preview?: 'public';
};

export { authorStamp, type AuthorStamp } from './agents.ts';

const guarded = new WeakSet<Boundary>();

// A credential limited to a channel list reaches no conversation: a DM is outside every channel.
export function installConversationChecks(boundary: Boundary): void {
  if (guarded.has(boundary)) return;
  guarded.add(boundary);
  boundary.addCheck(({ target, credential }) =>
    target?.conversationId != null && channelFenced(credential)
      ? { outcome: 'deny', problem: problem('not-found', { detail: 'Conversation not found' }) }
      : undefined);
}

// In a 1:1 conversation, the other person's block stops the blocked person from writing into it.
function refuseBlockedDirectMessage(db: DB, conversationId: number, creator: number): void {
  const members = loadMembers(db, conversationId).map((m) => m.user_id);
  if (members.length !== 2 || !members.includes(creator)) return;
  if (hasBlocked(db, members.find((id) => id !== creator)!, creator)) throw forbidden("You can't message this person");
}

// Looks up the message's first link after the current write commits and sends message.updated when its preview changes.
export function queueMessagePreview(deps: Deps, messageId: number, publicOnly = false): void {
  queueLinkPreview(deps, 'message', messageId, () => {
    const row = one<MessageRow>(deps.db, 'SELECT * FROM conversation_messages WHERE id = ?', messageId);
    if (row && !row.deleted) deps.events.toConversation(row.conversation_id, 'message.updated', loadMessageJson(deps.db, row));
  }, publicOnly);
}

export function postMessage(deps: Deps, given: PostOptions): MessageRow {
  const { db, events } = deps;
  const post = postContent(db, 'message', { ...given, creatorId: given.creator });
  const o = { ...given, content: post.content };
  const { row, unarchived, wasHidden } = tx(db, () => {
    const conv = one<ConversationRow>(db, 'SELECT * FROM conversations WHERE id = ?', o.conversationId)!;
    if (o.markReadFor != null && !canSeeConversation(db, o.markReadFor, conv.id)) throw notFound('Conversation not found');
    if (!o.systemMessage) refuseBlockedDirectMessage(db, conv.id, o.creator);
    const wasHidden = !o.systemMessage && !!one(db,
      `SELECT 1 FROM conversations c JOIN conversation_users cu ON cu.conversation_id = c.id WHERE c.id = ? AND ${emptyDuplicateSql}`, conv.id);
    const t = now();
    const objIndex = conv.last_obj_index + 1;
    const id = nextId(db, 'conversation_messages');
    const parts = post.poll
      ? insertPoll(db, { workspaceId: conv.workspace_id, targetType: 'message', targetId: id, threadId: null, conversationId: conv.id, creator: o.creator, poll: post.poll, before: post.before })
      : post.parts;
    run(db,
      `INSERT INTO conversation_messages (id, conversation_id, workspace_id, creator, content, posted_at, obj_index, mask, attachments, system_message, parts)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, conv.id, conv.workspace_id, o.creator, o.content, t, objIndex,
      o.mask ? JSON.stringify(o.mask) : null, JSON.stringify(o.attachments ?? []), o.systemMessage ?? null, parts);
    linkFiles(db, 'message', id, fileIdsOf(o.attachments ?? []), o.creator);
    writeAuthorStamp(db, 'conversation_messages', id, o.stamp);
    indexMessage(db, { id, workspace_id: conv.workspace_id, conversation_id: conv.id, content: o.content });
    enqueueTwist(db, conv.workspace_id, { kind: 'message', localId: id, op: 'create', userId: o.creator });
    run(db, 'UPDATE conversations SET last_obj_index = ?, last_active_at = ? WHERE id = ?', objIndex, t, conv.id);
    const unarchived = all<{ user_id: number }>(db,
      'SELECT user_id FROM conversation_users WHERE conversation_id = ? AND archived = 1', conv.id).map((r) => r.user_id);
    run(db, 'UPDATE conversation_users SET archived = 0 WHERE conversation_id = ?', conv.id);
    if (o.markReadFor != null) {
      run(db, 'UPDATE conversation_users SET last_read_obj_index = ? WHERE conversation_id = ? AND user_id = ?', objIndex, conv.id, o.markReadFor);
    }
    return { row: one<MessageRow>(db, 'SELECT * FROM conversation_messages WHERE id = ?', id)!, unarchived, wasHidden };
  });
  const conv = one<ConversationRow>(db, 'SELECT * FROM conversations WHERE id = ?', o.conversationId)!;
  const json = loadMessageJson(db, row);
  events.toConversation(conv.id, 'message.created', json);
  // A chat that was left out of the lists has to be sent whole, or nobody's list learns of the post.
  if (wasHidden) publishConversation(deps, conv, 'conversation.updated');
  else if (unarchived.length) publishConversation(deps, conv, 'conversation.updated', unarchived);
  if (o.systemMessage) {
    publishUnread(deps, conv.workspace_id, visibleUserIdsForConversation(db, conv.id));
    return row;
  }
  emitWebhookEvent(db, { event: 'message.created', workspaceId: conv.workspace_id, conversationId: conv.id, data: json });
  notifyMessage(deps, row, o.mask ?? null);
  queueMessagePreview(deps, row.id, o.preview === 'public');
  return row;
}

function notifyMessage(deps: Deps, row: MessageRow, mask: Mask | null) {
  const { db } = deps;
  const conv = one<ConversationRow>(db, 'SELECT * FROM conversations WHERE id = ?', row.conversation_id)!;
  const blocking = row.creator != null ? blockers(db, row.creator, visibleUserIdsForConversation(db, conv.id)) : new Set<number>();
  const members = visibleUserIdsForConversation(db, conv.id).filter((id) => (id !== row.creator || mask !== null) && !blocking.has(id));
  const mentioned = mentionedUserIds(db, conv.workspace_id, row.content).filter((id) => members.includes(id));
  tx(db, () => recordMentions(db, { workspaceId: conv.workspace_id, userIds: mentioned, targetType: 'message', targetId: row.id }));
  publishUnread(deps, conv.workspace_id, visibleUserIdsForConversation(db, conv.id));
  const author = mask?.name ?? authorLabel(db, row.creator, row);
  const base = {
    workspaceId: conv.workspace_id,
    conversationId: conv.id,
    title: conv.title || author,
    body: `${conv.title ? `${author}: ` : ''}${postSnippet(row)}`,
    url: `${deps.config.publicUrl}/w/${conv.workspace_id}/msg/${conv.id}#m${row.id}`,
    targetType: 'message' as const,
    targetId: row.id,
  };
  const others = members.filter((id) => !mentioned.includes(id));
  void notifyUsers(deps, { ...base, userIds: mentioned, kind: 'mention' }).catch(() => {});
  void notifyUsers(deps, { ...base, userIds: others, kind: 'message' }).catch(() => {});
}

export type TranscriptPost = { id: number; objIndex: number; authorId: number | null; author: string; ai: boolean; postedAt: number; text: string; reactions: NamedReactions };
export type TranscriptOptions = { sinceObjIndex?: number; since?: number; maxChars: number; links: boolean; publicUrl: string };

const stamp = (t: number) => new Date(t * 1000).toISOString().slice(0, 16).replace('T', ' ');
const label = (p: { author: string; ai: boolean }) => (p.ai ? `${p.author} (AI)` : p.author);

// Links are absolute, so an agent outside the web app can open them (read_file over MCP).
function attachmentText(raw: string, links: boolean, publicUrl: string): string {
  return jsonParse<{ fileName?: string; url?: string; title?: string }[]>(raw, [])
    .map((a) => (links && a.url ? `[${(a.fileName || a.title || 'attachment').replace(/[\[\]]/g, '')}](${absolute(a.url, publicUrl)})` : '[attachment]'))
    .join(' ');
}

function absolute(url: string, base: string): string {
  try {
    return new URL(url, base).toString();
  } catch {
    return url;
  }
}

// A compact rendering of a DM for a model's context window (API-SPEC 3.9): a header, then one
// block per post, newest kept first when maxChars cuts it. Attachment links need files:read.
export function conversationTranscript(db: DB, conv: ConversationRow, o: TranscriptOptions) {
  type UserInfo = Pick<UserRow, 'id' | 'name' | 'kind' | 'app'>;
  const userIds = loadMembers(db, conv.id).map((m) => m.user_id);
  const rows = all<MessageRow & { ai?: number }>(db,
    `SELECT * FROM conversation_messages WHERE conversation_id = ? AND deleted = 0 AND obj_index > ? AND posted_at >= ? ORDER BY obj_index`,
    conv.id, o.sinceObjIndex ?? -2, o.since ?? 0);
  const reactions = reactionsFor(db, 'message', rows.map((m) => m.id));
  const reactorIds = [...reactions.values()].flatMap((r) => Object.values(r).flat());
  const ids = [...new Set([...userIds, ...reactorIds, ...rows.flatMap((m) => (m.creator != null ? [m.creator] : []))])];
  const users = new Map(all<UserInfo>(db, 'SELECT * FROM users WHERE id IN (SELECT value FROM json_each(?))', JSON.stringify(ids)).map((u) => [u.id, u]));
  const isAi = (id: number | null) => id != null && isAiUser(users.get(id));
  const participants = userIds.map((id) => ({ id, name: users.get(id)?.name ?? '', ai: isAi(id) }));
  const posts: TranscriptPost[] = rows
    .filter((m) => m.content !== '' || jsonParse<object[]>(m.attachments, []).length > 0)
    .map((m) => {
      const mask = jsonParse<Mask | null>(m.mask, null);
      const files = attachmentText(m.attachments, o.links, o.publicUrl);
      return {
        id: m.id,
        objIndex: m.obj_index,
        authorId: m.creator,
        author: mask?.name ?? (m.creator != null ? users.get(m.creator)?.name ?? '' : ''),
        ai: m.ai === 1 || isAi(m.creator),
        postedAt: m.posted_at,
        text: [m.content, files].filter(Boolean).join(' '),
        reactions: nameReactions(reactions.get(m.id) ?? {}, (id) => users.get(id)?.name ?? 'Unknown'),
      };
    });
  const title = conv.title || participants.map((p) => p.name).join(', ');
  const header = `# ${title}\n\nParticipants: ${participants.map((p) => label({ author: p.name, ai: p.ai })).join(', ')}\n`;
  const block = (p: TranscriptPost) => `\n### ${label(p)}, ${stamp(p.postedAt)}\n\n${p.text}\n${reactionsLine(p.reactions) ? `\n${reactionsLine(p.reactions)}\n` : ''}`;
  const note = (n: number) => `\n_${n} earlier message${n === 1 ? '' : 's'} omitted_\n`;
  const kept: TranscriptPost[] = [];
  let used = header.length;
  for (let i = posts.length - 1; i >= 0; i--) {
    const cost = block(posts[i]!).length;
    const reserve = i > 0 ? note(i).length : 0;
    if (used + cost + reserve > o.maxChars) break;
    kept.unshift(posts[i]!);
    used += cost;
  }
  const omitted = posts.length - kept.length;
  const markdown = (header + (omitted ? note(omitted) : '') + kept.map(block).join('')).slice(0, o.maxChars);
  return { title, participants, posts: kept, omitted, markdown, truncated: omitted > 0 || markdown.length < header.length };
}
