import type { Context } from 'hono';
import { z } from 'zod';
import { all, jsonParse, nextId, now, one, run, tx, type DB } from '../db/db.ts';
import { syntheticOperation, type Target } from '../api/boundary.ts';
import { noteAudit } from '../api/audit.ts';
import { decodeCursor, encodeCursor, isLegacy, legacyForPlainSessions, limitParam as listLimit, listSchema, parseQuery, queryError } from '../api/lists.ts';
import { problem } from '../api/problems.ts';
import { defineRoute, type RouteEntry } from '../api/registry.ts';
import { hasScope, type Credential } from '../auth/credentials.ts';
import type { ChannelRow, UserRow } from '../db/rows.ts';
import { badRequest, forbidden, notFound } from '../errors.ts';
import { ok, type Deps } from '../http.ts';
import { canSeeChannel, isAdmin, requireChannel, requireRole, visibleUserIdsForChannel } from '../permissions.ts';
import { attachmentSummary, isHttpUrl } from '../services/content.ts';
import { parseMentions } from '../services/mentions.ts';
import { getFile, linkFiles, unlinkFiles, type FileTarget } from '../services/files.ts';
import {
  groupMemberIds,
  notifyThreadActivity,
  publishThreadState,
  publishThreadStates,
  advanceRead,
  publishUnread,
  setThreadState,
  threadState,
  type ThreadState,
} from '../services/notify.ts';
import { indexThread, reindexThread, unindexThread } from '../services/search-index.ts';
import { restoredReminder, threadStarred, threadUnstarred } from '../services/saved-items.ts';
import { attachmentJson, channelJson, userJson } from '../services/serialize.ts';
import { getInboxSettings, triageThreads } from '../services/inbox-triage.ts';
import { triageSchema } from './triage-schema.ts';
import { enqueueTwist, noteThreadMove } from '../sync/twist/outbox.ts';
import { channelName, postThreadSystemMessage, writeReferences } from '../services/system-messages.ts';
import { assertWorkspaceMembers, userIdsSchema } from './groups.ts';
import { authorParts, partSchema, partsJson, partsSchema, postSnippet, type Part } from '../services/parts.ts';
import { closeThreadPolls, deleteThreadPolls, insertPoll, keepPollOnEdit, preparePoll, summaryLine, summaryPolls, withoutPollParts, withPollText, type PollTarget } from '../services/polls.ts';
import { pollInputSchema, type PollInput } from '../services/poll-input.ts';
import { authorStamp, postAuthorship, writeAuthorStamp, type AuthorStamp } from '../services/agents.ts';
import { reactionsFor } from './reactions.ts';
import { createCommentRecord } from './comments.ts';
import { blockedBy, stripPost } from '../services/blocks.ts';
import { byPerson, draftSummary } from './butler.ts';
import { aiSummaryNote, escapeSummary } from '../butler/summary.ts';
import { IntegrationError } from '../integrations/http.ts';
import { saveThreadToNotion } from '../integrations/service.ts';
import { tryLimit } from './integrationGuard.ts';
import { changePostPreview, linkPreviewJson, linkPreviewSchema, queueLinkPreview, workspacePreviewsOn } from '../services/link-preview.ts';
import { deleteFollowUpsOf, followUpsOn } from '../services/follow-ups.ts';
import { followUpSchema } from './follow-up-schema.ts';

export type ThreadRow = {
  id: number;
  workspace_id: number;
  channel_id: number;
  creator: number | null;
  title: string;
  content: string;
  posted_at: number;
  last_updated_at: number;
  last_edited_at: number | null;
  pinned: number;
  pinned_at: number | null;
  closed: number;
  comment_count: number;
  last_obj_index: number;
  deleted: number;
  system_message: string | null;
  mask: string | null;
  attachments: string;
  recipients: string;
  groups: string;
  actions: string;
  parts?: string | null;
  link_preview?: string | null;
  version?: number;
};

const attachmentInput = z.object({
  fileId: z.string().max(64).optional(),
  url: z.string().max(4096).optional(),
  fileName: z.string().max(255).optional(),
  mime: z.string().max(255).optional(),
  size: z.number().int().nonnegative().optional(),
  width: z.number().int().nonnegative().optional(),
  height: z.number().int().nonnegative().optional(),
  title: z.string().max(500).optional(),
  description: z.string().max(2000).optional(),
  image: z.string().max(4096).optional(),
});

export const attachmentList = z.array(attachmentInput).max(50);

export const postFields = {
  content: z.string().max(100_000),
  attachments: attachmentList.default([]),
  recipients: userIdsSchema.optional(),
  groups: z.array(z.number().int().positive()).max(500).optional(),
  notifyAudience: z.enum(['participants', 'channel', 'thread']).optional(),
  parts: partsSchema.optional(),
  poll: pollInputSchema().optional(),
};

type AttachmentInput = z.infer<typeof attachmentInput>;

export function resolveAttachments(db: DB, workspaceId: number, items: AttachmentInput[]): Record<string, unknown>[] {
  return items.map((a) => {
    const extra = { ...(a.title ? { title: a.title } : {}), ...(a.description ? { description: a.description } : {}),
      ...(a.image && isHttpUrl(a.image) ? { image: a.image } : {}) };
    if (a.fileId) {
      const f = getFile(db, a.fileId);
      if (!f || f.workspace_id !== workspaceId) throw badRequest(`Unknown file ${a.fileId}`, 'invalid_attachment');
      return { ...attachmentJson(f), ...extra };
    }
    if (!a.url || !isHttpUrl(a.url)) throw badRequest('Attachments need a fileId or an http(s) url', 'invalid_attachment');
    return {
      url: a.url,
      fileName: a.fileName ?? (new URL(a.url).pathname.split('/').pop() || a.url),
      mime: a.mime ?? 'application/octet-stream',
      size: a.size ?? 0,
      ...(a.width != null && a.height != null ? { width: a.width, height: a.height } : {}),
      ...extra,
    };
  });
}

const fileIdsOf = (attachments: Record<string, unknown>[]) =>
  attachments.flatMap((a) => (typeof a.fileId === 'string' ? [a.fileId] : []));

export function syncFiles(db: DB, type: FileTarget, id: number, before: Record<string, unknown>[], after: Record<string, unknown>[], actorId: number | null) {
  const keep = new Set(fileIdsOf(after));
  unlinkFiles(db, type, id, fileIdsOf(before).filter((f) => !keep.has(f)));
  linkFiles(db, type, id, [...keep], actorId);
}

export function checkGroups(db: DB, workspaceId: number, ids: number[]): number[] {
  const unique = [...new Set(ids)];
  for (const id of unique) {
    if (!one(db, 'SELECT 1 FROM groups WHERE id = ? AND workspace_id = ?', id, workspaceId)) throw badRequest(`Unknown group ${id}`, 'invalid_group');
  }
  return unique;
}

// Who a stored post (recurring, scheduled or a template) goes to now: the people still in the
// workspace and the groups that still exist. When that leaves none of those chosen it's
// `audienceGone`: the post notifies nobody, rather than whoever a post without a choice would.
export function storedAudience(db: DB, workspaceId: number, row: { recipients: string | null; groups: string | null }): Pick<PostInput, 'recipients' | 'groups' | 'audienceGone'> {
  const people = row.recipients == null ? undefined : jsonParse<number[]>(row.recipients, []);
  const groups = row.groups == null ? undefined : jsonParse<number[]>(row.groups, []);
  const here = {
    recipients: people?.filter((id) => one(db, 'SELECT 1 FROM workspace_users WHERE workspace_id = ? AND user_id = ? AND removed = 0', workspaceId, id)),
    groups: groups?.filter((id) => one(db, 'SELECT 1 FROM groups WHERE id = ? AND workspace_id = ?', id, workspaceId)),
  };
  const chosen = !!people?.length || !!groups?.length;
  return { ...here, audienceGone: chosen && !here.recipients?.length && !here.groups?.length };
}

export function mentionedUserIds(db: DB, workspaceId: number, content: string): number[] {
  const { userIds, groupIds } = parseMentions(content);
  const groups = groupIds.filter((id) => one(db, 'SELECT 1 FROM groups WHERE id = ? AND workspace_id = ?', id, workspaceId));
  const members = new Set(all<{ user_id: number }>(db,
    'SELECT user_id FROM workspace_users WHERE workspace_id = ? AND removed = 0', workspaceId).map((r) => r.user_id));
  return [...new Set([...userIds, ...groupMemberIds(db, workspaceId, groups)])].filter((id) => members.has(id));
}

export function participantIds(db: DB, threadId: number): number[] {
  return all<{ user_id: number }>(db, 'SELECT user_id FROM thread_participants WHERE thread_id = ? ORDER BY user_id', threadId)
    .map((r) => r.user_id);
}

export function channelMemberIds(db: DB, channelId: number): number[] {
  return all<{ user_id: number }>(db, 'SELECT user_id FROM channel_members WHERE channel_id = ?', channelId).map((r) => r.user_id);
}

export function getThread(db: DB, id: number): ThreadRow | undefined {
  return one<ThreadRow>(db, 'SELECT * FROM threads WHERE id = ?', id);
}

// Archived channels are read-only through the API. Imports and the Twist sync write below the routes.
export function refuseArchived(db: DB, channelId: number): void {
  if (one(db, 'SELECT 1 FROM channels WHERE id = ? AND archived = 1', channelId)) throw forbidden('This channel is archived');
}

export function requireThread(db: DB, userId: number, threadId: number): ThreadRow {
  const t = getThread(db, threadId);
  // Hidden and missing answer alike, so a thread id isn't an existence oracle.
  if (!t || t.deleted || !canSeeChannel(db, userId, t.channel_id)) throw notFound();
  return t;
}

export function threadJson(db: DB, t: ThreadRow, viewerId?: number) {
  const last = one<{ id: number; content: string; parts: string | null; creator: number | null; attachments: string }>(db,
    "SELECT id, content, parts, creator, attachments FROM comments WHERE thread_id = ? AND deleted = 0 AND NOT (content = '' AND system_message IS NOT NULL) ORDER BY obj_index DESC LIMIT 1", t.id);
  const base = {
    id: t.id,
    workspaceId: t.workspace_id,
    channelId: t.channel_id,
    creator: t.creator,
    title: t.title,
    content: t.content,
    snippet: postSnippet(last ?? t),
    snippetCreator: last ? last.creator : t.creator,
    snippetAttachments: attachmentSummary(last ? last.attachments : t.attachments),
    snippetReactions: last ? reactionsFor(db, 'comment', [last.id]).get(last.id) ?? {} : reactionsFor(db, 'thread', [t.id]).get(t.id) ?? {},
    postedAt: t.posted_at,
    lastUpdatedAt: t.last_updated_at,
    lastEditedAt: t.last_edited_at,
    pinned: !!t.pinned,
    pinnedAt: t.pinned_at,
    closed: !!t.closed,
    commentCount: t.comment_count,
    lastObjIndex: t.last_obj_index,
    systemMessage: jsonParse<unknown>(t.system_message, null),
    mask: jsonParse<unknown>(t.mask, null),
    attachments: jsonParse<unknown[]>(t.attachments, []),
    linkPreview: linkPreviewJson(t.link_preview, workspacePreviewsOn(db, t.workspace_id)),
    recipients: jsonParse<number[]>(t.recipients, []),
    groups: jsonParse<number[]>(t.groups, []),
    actions: jsonParse<unknown[]>(t.actions, []),
    reactions: reactionsFor(db, 'thread', [t.id]).get(t.id) ?? {},
    followUps: followUpsOn(db, 'thread', t.id),
    participants: participantIds(db, t.id),
    ...postAuthorship(db, t),
    ...partsJson(t),
  };
  if (viewerId === undefined) return base;
  const state: ThreadState = threadState(db, t.id, viewerId);
  const blocked = blockedBy(db, viewerId);
  let shown: typeof base | ReturnType<typeof stripPost<typeof base>> = base;
  if (t.creator != null && !t.system_message && blocked.has(t.creator)) {
    shown = { ...stripPost(base), title: '', snippet: '', snippetAttachments: [], snippetReactions: {} };
  } else if (last?.creator != null && blocked.has(last.creator)) {
    shown = { ...base, snippet: '', snippetAttachments: [], snippetReactions: {} };
  }
  return { ...shown, ...state, unread: state.lastReadObjIndex < t.last_obj_index };
}

export function publishThread(deps: Pick<Deps, 'db' | 'events'>, threadId: number, type: 'thread.created' | 'thread.updated') {
  const t = getThread(deps.db, threadId)!;
  deps.events.toThread(threadId, type, threadJson(deps.db, t));
}

// Looks up the thread's first link after the current write commits and sends thread.updated when its preview changes.
export function queueThreadPreview(deps: Deps, threadId: number, publicOnly = false): void {
  queueLinkPreview(deps, 'thread', threadId, () => {
    if (getThread(deps.db, threadId)) publishThread(deps, threadId, 'thread.updated');
  }, publicOnly);
}

export function pushPreview(post: { content: string; parts?: string | null; attachments: string | null }): string {
  return postSnippet(post) || (jsonParse<unknown[]>(post.attachments, []).length ? 'Sent an attachment' : '');
}

const LIST_LIMIT = 100;

export function limitParam(c: Context, def: number, max = LIST_LIMIT): number {
  const n = Number(c.req.query('limit') ?? def);
  return Number.isInteger(n) && n > 0 ? Math.min(n, max) : def;
}

export function numberParam(c: Context, name: string): number | undefined {
  const raw = c.req.query(name);
  if (raw === undefined || raw === '') return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw badRequest(`${name} must be a number`);
  return n;
}

export function cursorClause(c: Context, timeCol: string, idCol: string): { sql: string; params: number[] } | null {
  const before = numberParam(c, 'before');
  if (before === undefined) return null;
  const beforeId = numberParam(c, 'beforeId');
  if (beforeId === undefined) return { sql: `${timeCol} < ?`, params: [before] };
  return { sql: `(${timeCol} < ? OR (${timeCol} = ? AND ${idCol} < ?))`, params: [before, before, beforeId] };
}

function audienceFor(db: DB, channel: ChannelRow, body: Pick<PostInput, 'recipients' | 'groups' | 'notifyAudience' | 'audienceGone'>): number[] {
  const explicit = [...(body.recipients ?? []), ...groupMemberIds(db, channel.workspace_id, body.groups ?? [])];
  let ids = explicit;
  if (!body.recipients?.length && !body.groups?.length && !body.audienceGone && channel.use_default_recipients) {
    ids = [...jsonParse<number[]>(channel.default_recipients, []),
      ...groupMemberIds(db, channel.workspace_id, jsonParse<number[]>(channel.default_groups, []))];
  }
  if (body.notifyAudience === 'channel') ids = [...ids, ...channelMemberIds(db, channel.id)];
  return [...new Set(ids)];
}

export type Mask = { name: string; avatarUrl: string | null };

export type PostInput = {
  content: string;
  attachments?: AttachmentInput[];
  recipients?: number[];
  groups?: number[];
  notifyAudience?: 'participants' | 'channel' | 'thread';
  // Everyone the post was for has gone (storedAudience), so no default audience takes their place.
  audienceGone?: boolean;
  mask?: Mask | null;
  creatorId: number;
  creatorName: string;
  actorId?: number | null;
  stamp?: AuthorStamp;
  parts?: Part[];
  poll?: PollInput;
  // False when a scheduled post goes out: its poll's closing time was checked when it was scheduled.
  pollStrict?: boolean;
  // False when its links aren't to be fetched for a preview, 'public' when never from a private site.
  preview?: boolean | 'public';
};

// The content and parts a new post stores, and its poll, checked before anything is written.
export function postContent(db: DB, kind: PollTarget, given: Pick<PostInput, 'creatorId' | 'content' | 'parts' | 'poll' | 'pollStrict'>) {
  const resolved = authorParts(db, given.creatorId, given.content, given.parts);
  if (!given.poll) return { content: resolved.content, parts: resolved.parts, poll: null, before: [] as Part[] };
  const poll = preparePoll(given.poll, kind, { strict: given.pollStrict });
  const { content, before } = withPollText(resolved, given.content, poll);
  return { content, parts: resolved.parts, poll, before };
}

export function createThreadRecord(deps: Deps, given: PostInput & { channel: ChannelRow; title: string }): ThreadRow {
  const { db } = deps;
  const post = postContent(db, 'thread', given);
  const input = { ...given, content: post.content };
  const { channel } = input;
  const actorId = input.actorId === undefined ? input.creatorId : input.actorId;
  const { id, audience } = tx(db, () => {
    if (input.recipients) assertWorkspaceMembers(db, channel.workspace_id, input.recipients);
    if (input.groups) checkGroups(db, channel.workspace_id, input.groups);
    const attachments = resolveAttachments(db, channel.workspace_id, input.attachments ?? []);
    const audience = audienceFor(db, channel, input).filter((uid) => uid !== actorId);
    const id = nextId(db, 'threads');
    const t = now();
    const parts = post.poll
      ? insertPoll(db, { workspaceId: channel.workspace_id, targetType: 'thread', targetId: id, threadId: id, conversationId: null, creator: input.creatorId, poll: post.poll, before: post.before })
      : post.parts;
    run(db,
      `INSERT INTO threads (id, workspace_id, channel_id, creator, title, content, posted_at, last_updated_at, attachments, recipients, groups, mask, parts)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, channel.workspace_id, channel.id, input.creatorId, input.title, input.content, t, t, JSON.stringify(attachments),
      JSON.stringify(audience), JSON.stringify(input.groups ?? []), input.mask ? JSON.stringify(input.mask) : null, parts);
    writeAuthorStamp(db, 'threads', id, input.stamp);
    syncFiles(db, 'thread', id, [], attachments, actorId);
    run(db, 'INSERT INTO thread_participants (thread_id, user_id) VALUES (?, ?)', id, input.creatorId);
    if (actorId !== null) advanceRead(db, id, actorId, 0);
    indexThread(db, { id, workspace_id: channel.workspace_id, channel_id: channel.id, title: input.title, content: input.content });
    enqueueTwist(db, channel.workspace_id, { kind: 'thread', localId: id, op: 'create', userId: input.creatorId });
    return { id, audience };
  });
  const thread = getThread(db, id)!;
  publishThread(deps, id, 'thread.created');
  if (input.preview !== false) queueThreadPreview(deps, id, input.preview === 'public');
  writeReferences(deps, { thread }, { id: input.creatorId, name: input.mask?.name ?? input.creatorName }, input.content);
  notifyThreadActivity(deps, {
    thread, authorId: actorId ?? 0, authorName: input.mask?.name ?? input.creatorName, userIds: audience,
    mentionedIds: mentionedUserIds(db, channel.workspace_id, input.content),
    targetType: 'thread', targetId: id, body: pushPreview(thread),
  });
  return thread;
}

// The result lines of a thread's summary polls ("Poll: … Result: …"), for the end of its summary.
export function pollSummaryLines(db: DB, threadId: number): string[] {
  return summaryPolls(db, threadId).map((p) => summaryLine(db, p));
}

// ---- Shared by the thread, comment, reaction and transcript operations (API-SPEC 3.4, 3.9) ----

export const idParams = () => z.object({ id: z.coerce.number().int().positive() });

// The registry documents a list's query by name; the handler parses it per version, because the
// legacy version clamps limits and keeps the old parameters while the new one rejects them.
export const queryNames = (...names: string[]) => z.object(Object.fromEntries(names.map((n) => [n, z.string().optional()])));

export const flagSchema = () => z.enum(['0', '1', 'true', 'false']).transform((v) => v === '1' || v === 'true');

export const holds = (credential: Credential | null, scope: string) => !credential || hasScope(credential, scope);

export function requireScope(credential: Credential | null, scope: string): void {
  if (holds(credential, scope)) return;
  throw problem('insufficient-scope', {
    detail: `This credential lacks ${scope}`,
    headers: { 'www-authenticate': `Bearer error="insufficient_scope", scope="${scope}"` },
    extra: { scope },
  });
}

// The credential's own limits on top of the user's visibility: its workspace and channel list.
export function credentialSeesChannel(credential: Credential | null, workspaceId: number, channelId: number): boolean {
  if (!credential) return true;
  if (credential.workspaceId != null && credential.workspaceId !== workspaceId) return false;
  return !credential.channelIds || credential.channelIds.includes(channelId);
}

export function callerSeesThread(db: DB, userId: number, credential: Credential | null, threadId: number): boolean {
  const t = one<{ channel_id: number; workspace_id: number }>(db, 'SELECT channel_id, workspace_id FROM threads WHERE id = ? AND deleted = 0', threadId);
  return !!t && credentialSeesChannel(credential, t.workspace_id, t.channel_id) && canSeeChannel(db, userId, t.channel_id);
}

export const threadTarget = (t: ThreadRow): Target => ({ type: 'thread', id: t.id, workspaceId: t.workspace_id, channelId: t.channel_id });
export const channelTarget = (ch: ChannelRow): Target => ({ type: 'channel', id: ch.id, workspaceId: ch.workspace_id, channelId: ch.id });

export function postFlags(row: object): AuthorStamp {
  const r = row as { ai?: number; via_client_id?: number | null };
  return { ai: r.ai === 1, viaClientId: r.via_client_id ?? null };
}

export function parseInclude(raw: string | undefined, allowed: readonly string[]): Set<string> {
  if (!raw) return new Set();
  const items = raw.split(',').map((s) => s.trim()).filter(Boolean);
  if (items.some((i) => !allowed.includes(i))) {
    throw queryError('include', `include accepts ${allowed.join(', ')}`, 'invalid_value');
  }
  return new Set(items);
}

// An embedded author carries no email, and an author the caller can't look up (removed, or
// outside the workspace) embeds as null.
export function authorEmbed(db: DB, workspaceId: number, userId: number | null) {
  if (userId == null) return null;
  const u = one<UserRow>(db,
    `SELECT u.* FROM users u JOIN workspace_users wu ON wu.user_id = u.id AND wu.workspace_id = ? AND wu.removed = 0
     WHERE u.id = ? AND u.removed = 0`, workspaceId, userId);
  if (!u) return null;
  const j = userJson(u, false);
  return { object: 'user' as const, id: j.id, name: j.name, shortName: j.shortName, avatarUrl: j.avatarUrl, bot: j.bot, ai: j.ai };
}

export const threadObject = (db: DB, t: ThreadRow, viewerId?: number) => ({ object: 'thread' as const, ...threadJson(db, t, viewerId), ...postFlags(t) });

const int = () => z.number().int();
export const reactionsSchema = () => z.record(z.string(), z.array(int()));
export const attachmentSchema = () => z.looseObject({ fileName: z.string(), mime: z.string(), size: z.number(), url: z.string().optional(), fileId: z.string().optional() });
export const userEmbedSchema = () => z.object({
  object: z.literal('user'), id: int(), name: z.string(), shortName: z.string(), avatarUrl: z.string().nullable(), bot: z.boolean(), ai: z.boolean(),
}).nullable();

export const threadSchema = () => z.looseObject({
  object: z.literal('thread'), id: int(), workspaceId: int(), channelId: int(), creator: int().nullable(), title: z.string(), content: z.string(),
  snippet: z.string(), postedAt: int(), lastUpdatedAt: int(), lastEditedAt: int().nullable(), pinned: z.boolean(), pinnedAt: int().nullable(),
  closed: z.boolean(), commentCount: int(), lastObjIndex: int(), attachments: z.array(attachmentSchema()), linkPreview: linkPreviewSchema().optional(), recipients: z.array(int()),
  groups: z.array(int()), reactions: reactionsSchema(), participants: z.array(int()), ai: z.boolean(), viaClientId: int().nullable(),
  unread: z.boolean().optional(), starred: z.boolean().optional(), done: z.boolean().optional(), lastReadObjIndex: int().optional(), reminderAt: int().nullable().optional(),
  author: userEmbedSchema().optional(), channel: z.looseObject({ id: int(), name: z.string() }).optional(),
  parts: z.array(partSchema).optional(), followUps: z.array(followUpSchema()).optional(),
  triage: triageSchema().nullable().optional(),
});

export const deletedSchema = (object: string) => z.object({ object: z.literal(object), id: int(), deleted: z.literal(true) });

const threadBody = () => z.object({ title: z.string().trim().min(1).max(300), ...postFields, content: postFields.content.default('') });
const threadPatch = () => z.object({
  title: z.string().trim().min(1).max(300).optional(), content: z.string().max(100_000).optional(), attachments: attachmentList.optional(), parts: partsSchema.optional(),
});

type Ctx = { deps: Deps; user: UserRow | null; credential: Credential | null; version: string; requestId: string;
  authorize(target: Target): void; mutate<T>(target: Target, fn: () => T): T };

// The thread, visible to the user and inside the credential's limits; 404 otherwise.
function loadThread(ctx: Ctx, id: number): ThreadRow {
  const thread = requireThread(ctx.deps.db, ctx.user!.id, id);
  ctx.authorize(threadTarget(thread));
  return thread;
}

const threadOut = (ctx: Ctx, t: ThreadRow) => (isLegacy(ctx)
  ? { thread: threadJson(ctx.deps.db, t, ctx.user!.id) }
  : threadObject(ctx.deps.db, t, ctx.user!.id));

function withIncludes(db: DB, viewerId: number, t: ThreadRow, include: Set<string>) {
  const out: Record<string, unknown> = threadObject(db, t, viewerId);
  if (include.has('author')) out.author = authorEmbed(db, t.workspace_id, t.creator);
  if (include.has('channel')) {
    const ch = one<ChannelRow>(db, 'SELECT * FROM channels WHERE id = ?', t.channel_id)!;
    out.channel = { object: 'channel', ...channelJson(db, ch, viewerId) };
  }
  return out;
}

// Why the thread is in the viewer's Inbox, worked out exactly as the Inbox list does (their quiet
// window, cached model answers, never a new model call); null when it isn't there or is done.
function singleTriage(db: DB, viewerId: number, t: ThreadRow) {
  const state = threadState(db, t.id, viewerId);
  if (!state.inInbox || state.done) return null;
  const { quietDays } = getInboxSettings(db, viewerId, t.workspace_id);
  return triageThreads(db, viewerId, [t], { quietDays }).get(t.id) ?? null;
}

function checkIncludes(credential: Credential | null, include: Set<string>) {
  if (include.has('author')) requireScope(credential, 'users:read');
  if (include.has('channel')) requireScope(credential, 'channels:read');
}

let operations: RouteEntry[] | undefined;

// Built on first use: these modules import each other, so nothing imported runs at load time.
export default function threadOperations(): RouteEntry[] {
  return (operations ??= legacyForPlainSessions(buildOperations()));
}

function buildOperations(): RouteEntry[] {
  const canModerate = (db: DB, t: ThreadRow, userId: number) => t.creator === userId || isAdmin(db, t.workspace_id, userId);
  const threadResponses = () => ({ 200: threadSchema() });

  const list = defineRoute({
    operationId: 'listChannelThreads',
    method: 'GET',
    path: '/channels/:id/threads',
    summary: 'List the threads in a channel, most recently active first',
    tags: ['threads'],
    mcp: true,
    scopes: ['threads:read'],
    params: idParams(),
    query: queryNames('limit', 'cursor', 'pinned', 'closed', 'updatedAfter', 'authorId', 'include', 'before', 'beforeId'),
    responses: { 200: listSchema(threadSchema()) },
    handler: ({ c, deps, input, user, credential, version, authorize }) => {
      const { db } = deps;
      const channel = requireChannel(db, user!.id, input.params.id);
      authorize(channelTarget(channel));
      if (isLegacy({ version })) {
        const pinned = c.req.query('pinned');
        const closed = c.req.query('closed');
        const limit = limitParam(c, 50);
        const where = ['channel_id = ?', 'deleted = 0'];
        const params: number[] = [channel.id];
        const cursor = cursorClause(c, 'last_updated_at', 'id');
        if (cursor) {
          where.push(cursor.sql);
          params.push(...cursor.params);
        }
        if (pinned === '1' || pinned === '0') where.push(`pinned = ${pinned}`);
        if (closed === '1' || closed === '0') where.push(`closed = ${closed}`);
        const order = pinned === '1' ? 'pinned_at DESC, id DESC' : 'last_updated_at DESC, id DESC';
        const rows = all<ThreadRow>(db, `SELECT * FROM threads WHERE ${where.join(' AND ')} ORDER BY ${order} LIMIT ?`, ...params, limit);
        return { body: { threads: rows.map((t) => threadJson(db, t, user!.id)) } };
      }
      const q = parseQuery(z.object({
        limit: listLimit,
        cursor: z.string().optional(),
        pinned: flagSchema().optional(),
        closed: flagSchema().optional(),
        updatedAfter: z.coerce.number().int().nonnegative().optional(),
        authorId: z.coerce.number().int().positive().optional(),
        include: z.string().optional(),
      }), c.req.query());
      const include = parseInclude(q.include, ['author']);
      checkIncludes(credential, include);
      const filters = { channelId: channel.id, pinned: q.pinned ?? null, closed: q.closed ?? null, updatedAfter: q.updatedAfter ?? null, authorId: q.authorId ?? null };
      const byPin = q.pinned === true;
      const sort = byPin ? 'coalesce(pinned_at, 0)' : 'last_updated_at';
      const where = ['channel_id = ?', 'deleted = 0'];
      const params: number[] = [channel.id];
      if (q.pinned !== undefined) where.push(`pinned = ${q.pinned ? 1 : 0}`);
      if (q.closed !== undefined) where.push(`closed = ${q.closed ? 1 : 0}`);
      if (q.updatedAfter !== undefined) {
        where.push('last_updated_at > ?');
        params.push(q.updatedAfter);
      }
      if (q.authorId !== undefined) {
        where.push('creator = ?');
        params.push(q.authorId);
      }
      const after = decodeCursor(q.cursor, filters, ['number', 'number']) as number[] | null;
      if (after) {
        where.push(`(${sort} < ? OR (${sort} = ? AND id < ?))`);
        params.push(after[0]!, after[0]!, after[1]!);
      }
      const rows = all<ThreadRow>(db, `SELECT * FROM threads WHERE ${where.join(' AND ')} ORDER BY ${sort} DESC, id DESC LIMIT ?`, ...params, q.limit + 1);
      const page = rows.slice(0, q.limit);
      const last = page.at(-1);
      const next = rows.length > q.limit && last ? encodeCursor([byPin ? (last.pinned_at ?? 0) : last.last_updated_at, last.id], filters) : null;
      return { body: { object: 'list' as const, data: page.map((t) => withIncludes(db, user!.id, t, include)), nextCursor: next } };
    },
  });

  const create = defineRoute({
    operationId: 'createThread',
    method: 'POST',
    path: '/channels/:id/threads',
    summary: 'Start a thread in a channel',
    tags: ['threads'],
    scopes: ['threads:write'],
    idempotent: true,
    mcp: true,
    params: idParams(),
    body: threadBody(),
    responses: { 201: threadSchema() },
    handler: (ctx) => {
      const { deps, input, user, credential, requestId } = ctx;
      const { db } = deps;
      const channel = requireChannel(db, user!.id, input.params.id);
      const thread = ctx.mutate(channelTarget(channel), () => {
        const current = requireChannel(db, user!.id, channel.id);
        if (current.archived) throw forbidden('This channel is archived');
        const t = createThreadRecord(deps, { ...input.body, channel: current, creatorId: user!.id, creatorName: user!.name, stamp: authorStamp(user!, credential) });
        noteAudit(requestId, { targetType: 'thread', targetId: t.id });
        return t;
      });
      return { status: 201, body: threadOut(ctx, getThread(db, thread.id)!) };
    },
  });

  const get = defineRoute({
    operationId: 'getThread',
    versioned: 'threads',
    method: 'GET',
    path: '/threads/:id',
    summary: 'Read a thread',
    tags: ['threads'],
    mcp: true,
    scopes: ['threads:read'],
    params: idParams(),
    query: queryNames('include'),
    responses: threadResponses(),
    handler: (ctx) => {
      const thread = loadThread(ctx, ctx.input.params.id);
      if (isLegacy(ctx)) {
        // The web app's own session reads the legacy shape; it asks for triage for the Thread details panel.
        const wanted = (ctx.c.req.query('include') ?? '').split(',').map((s) => s.trim()).includes('triage');
        const legacy = threadOut(ctx, thread) as { thread: Record<string, unknown> };
        if (wanted) legacy.thread.triage = singleTriage(ctx.deps.db, ctx.user!.id, thread);
        return { body: legacy };
      }
      const include = parseInclude(ctx.c.req.query('include'), ['author', 'channel', 'triage']);
      checkIncludes(ctx.credential, include);
      const body = withIncludes(ctx.deps.db, ctx.user!.id, thread, include);
      if (include.has('triage')) body.triage = singleTriage(ctx.deps.db, ctx.user!.id, thread);
      return { body };
    },
  });

  const update = defineRoute({
    operationId: 'updateThread',
    versioned: 'threads',
    method: 'PATCH',
    path: '/threads/:id',
    summary: "Edit a thread's title, content or attachments",
    tags: ['threads'],
    mcp: true,
    scopes: ['threads:write'],
    params: idParams(),
    body: threadPatch(),
    responses: threadResponses(),
    handler: (ctx) => {
      const { deps, input } = ctx;
      const { db } = deps;
      const user = ctx.user!;
      const body = input.body;
      const thread = loadThread(ctx, input.params.id);
      if (thread.creator !== user.id) throw forbidden('Only the author can edit this thread');
      refuseArchived(db, thread.channel_id);
      const before = new Set(mentionedUserIds(db, thread.workspace_id, thread.content));
      const updated = ctx.mutate(threadTarget(thread), () => {
        const resolved = body.attachments ? resolveAttachments(db, thread.workspace_id, body.attachments) : null;
        if (resolved) syncFiles(db, 'thread', thread.id, jsonParse(thread.attachments, []), resolved, user.id);
        const attachments = resolved ? JSON.stringify(resolved) : null;
        const edit = withoutPollParts(body.parts);
        const withParts = edit?.length ? authorParts(db, user.id, body.content ?? '', edit) : null;
        // A thread's poll stays whatever the edit says.
        const kept = keepPollOnEdit(thread.parts, { content: body.content, parts: withParts ? JSON.parse(withParts.parts!) : undefined });
        run(db, `UPDATE threads SET title = coalesce(?, title), content = coalesce(?, content), attachments = coalesce(?, attachments),
          parts = coalesce(?, parts), last_edited_at = ? WHERE id = ?`,
          body.title ?? null, kept?.content ?? withParts?.content ?? body.content ?? null, attachments, kept?.parts ?? withParts?.parts ?? null, now(), thread.id);
        reindexThread(db, thread.id);
        enqueueTwist(db, thread.workspace_id, { kind: 'thread', localId: thread.id, op: 'update', userId: user.id });
        if (body.title !== undefined && body.title !== thread.title) {
          postThreadSystemMessage(deps, thread.id, 'THREAD_TITLE_UPDATED', { id: user.id, name: user.name }, { oldTitle: thread.title, newTitle: body.title });
        }
        noteAudit(ctx.requestId, { changes: Object.fromEntries((['title', 'content'] as const).filter((k) => body[k] !== undefined).map((k) => [k, [thread[k], body[k]] as const])) });
        const fresh = getThread(db, thread.id)!;
        publishThread(deps, thread.id, 'thread.updated');
        queueThreadPreview(deps, thread.id);
        const added = mentionedUserIds(db, fresh.workspace_id, fresh.content).filter((id) => !before.has(id));
        if (added.length) {
          notifyThreadActivity(deps, {
            thread: fresh, authorId: user.id, authorName: user.name, userIds: [], mentionedIds: added,
            targetType: 'thread', targetId: fresh.id, body: pushPreview({ ...fresh, attachments: null }),
          });
        }
        return fresh;
      });
      return { body: threadOut(ctx, getThread(db, updated.id)!) };
    },
  });

  const remove = defineRoute({
    operationId: 'deleteThread',
    versioned: 'threads',
    method: 'DELETE',
    path: '/threads/:id',
    summary: 'Delete a thread',
    tags: ['threads'],
    scopes: ['threads:write'],
    params: idParams(),
    responses: { 200: deletedSchema('thread') },
    handler: (ctx) => {
      const { deps } = ctx;
      const { db, events } = deps;
      const user = ctx.user!;
      const thread = loadThread(ctx, ctx.input.params.id);
      if (!canModerate(db, thread, user.id)) throw forbidden('Only the author or an admin can delete this thread');
      ctx.mutate(threadTarget(thread), () => {
        const audience = visibleUserIdsForChannel(db, thread.channel_id);
        run(db, 'UPDATE threads SET deleted = 1 WHERE id = ?', thread.id);
        deleteThreadPolls(db, thread.id);
        deleteFollowUpsOf(deps, 'thread', thread.id);
        unindexThread(db, thread.id);
        enqueueTwist(db, thread.workspace_id, { kind: 'thread', localId: thread.id, op: 'delete', userId: user.id });
        events.toUsers(audience, 'thread.deleted', thread.workspace_id, { id: thread.id, channelId: thread.channel_id });
        publishUnread(deps, thread.workspace_id,
          all<{ user_id: number }>(db, 'SELECT user_id FROM thread_user_state WHERE thread_id = ? AND in_inbox = 1', thread.id).map((r) => r.user_id));
      });
      return { body: isLegacy(ctx) ? ok : { object: 'thread', id: thread.id, deleted: true } };
    },
  });

  // Removing a link preview hides it for everyone; restoring brings it back from the cache.
  const previewRoutes = (['DELETE', 'POST'] as const).map((method) => defineRoute({
    operationId: method === 'DELETE' ? 'removeThreadLinkPreview' : 'restoreThreadLinkPreview',
    method,
    path: '/threads/:id/link-preview',
    summary: method === 'DELETE' ? "Remove a thread's link preview for everyone" : "Bring back a thread's removed link preview",
    tags: ['threads'],
    scopes: ['threads:write'],
    params: idParams(),
    responses: threadResponses(),
    handler: (ctx) => {
      const { deps } = ctx;
      const { db } = deps;
      const user = ctx.user!;
      const thread = loadThread(ctx, ctx.input.params.id);
      if (!canModerate(db, thread, user.id)) throw forbidden('Only the author or an admin can change this link preview');
      refuseArchived(db, thread.channel_id);
      ctx.mutate(threadTarget(thread), () => {
        changePostPreview(db, 'thread', thread.id, method === 'DELETE' ? 'remove' : 'restore');
        if (thread.creator !== user.id) noteAudit(ctx.requestId, { detail: { author: thread.creator } });
        publishThread(deps, thread.id, 'thread.updated');
      });
      return { body: threadOut(ctx, getThread(db, thread.id)!) };
    },
  }));

  const systemTypes = { pin: 'THREAD_PINNED', unpin: 'THREAD_UNPINNED', close: 'THREAD_CLOSED', reopen: 'THREAD_REOPENED' } as const;
  const flags = ([
    ['pin', 'pinThread', 'Pin a thread', 'pinned = 1, pinned_at = ?'],
    ['unpin', 'unpinThread', 'Unpin a thread', 'pinned = 0, pinned_at = NULL'],
    ['close', 'closeThread', 'Close a thread', 'closed = 1'],
    ['reopen', 'reopenThread', 'Reopen a closed thread', 'closed = 0'],
  ] as const).map(([action, operationId, summary, set]) => defineRoute({
    operationId,
    method: 'POST',
    path: `/threads/:id/${action}`,
    summary,
    mcp: true,
    tags: ['threads'],
    scopes: ['threads:write'],
    params: idParams(),
    // Closing can also ask for the summary: the model writes it and it's posted as the closing comment.
    // It can also save notes to the channel's Notion destination, through the same write boundary as the save route.
    body: (action === 'close' ? z.object({ summarize: z.boolean().optional(), saveToNotion: z.boolean().optional() }) : undefined) as z.ZodType | undefined,
    responses: threadResponses(),
    handler: async (ctx) => {
      const { deps } = ctx;
      const { db } = deps;
      const user = ctx.user!;
      const thread = loadThread(ctx, ctx.input.params.id);
      requireRole(db, thread.workspace_id, user.id, 'USER');
      refuseArchived(db, thread.channel_id);
      // The model call comes before the write, so a slow model never holds the database. A summary that
      // can't be written (no model, a budget spent, an error) never stops the thread closing.
      const asked = action === 'close' && !!(ctx.input.body as { summarize?: boolean } | undefined)?.summarize;
      const drafted = asked && !thread.closed ? await draftSummary(ctx, thread) : null;
      // Like the summary, a save that can't happen (no destination, Notion refusing) never stops the thread closing.
      const wantsNotion = action === 'close' && !!(ctx.input.body as { saveToNotion?: boolean } | undefined)?.saveToNotion;
      // Closing isn't a gated operation, so the Notion save asks the boundary as the save route would: a policy
      // that holds saveThreadToNotion refuses this call and points at that tool, and nothing reaches Notion.
      // Asked even when the thread looks closed already: a reopen can land before this request's close.
      if (wantsNotion && ctx.credential) {
        const gate = deps.boundary.authorize(syntheticOperation('saveThreadToNotion'), threadTarget(thread), ctx.credential, ctx.delegation);
        if (gate.outcome === 'deny') throw gate.problem;
        if (gate.outcome === 'needs-approval') {
          throw problem('forbidden', { code: 'approval_required', detail: 'Saving to Notion from this channel needs approval. Close the thread without saveToNotion, then call save_thread_to_notion.' });
        }
      }
      let notion: { saved: true; url: string; title: string } | { saved: false; reason: string } | null = null;
      let posted = false;
      let didChange = false;
      ctx.mutate(threadTarget(thread), () => {
        const current = getThread(db, thread.id)!;
        const changed = action === 'pin' ? !current.pinned : action === 'unpin' ? !!current.pinned : action === 'close' ? !current.closed : !!current.closed;
        didChange = changed;
        if (action === 'pin') run(db, `UPDATE threads SET ${set} WHERE id = ? AND pinned = 0`, now(), thread.id);
        else run(db, `UPDATE threads SET ${set} WHERE id = ?`, thread.id);
        // Closing a thread closes the polls whose result goes into its summary, before the summary is posted.
        if (action === 'close' && changed) closeThreadPolls(deps, thread.id, user.id);
        if (drafted?.ok && changed) {
          // The result line is added whatever the model wrote, so it's there even if the model left it out.
          const results = pollSummaryLines(db, thread.id).map(escapeSummary);
          const text = [escapeSummary(drafted.text), ...results].join('\n\n');
          createCommentRecord(deps, { content: `${text}\n\n${aiSummaryNote(user.lang)}`, attachments: [], thread: current, creatorId: user.id, creatorName: user.name, conclusion: true, summary: true, stamp: authorStamp(user, ctx.credential) });
          posted = true;
        }
        if (changed) {
          postThreadSystemMessage(deps, thread.id, systemTypes[action], { id: user.id, name: user.name },
            action === 'pin' || action === 'unpin' ? { channelId: thread.channel_id, channelName: channelName(db, thread.channel_id) } : {});
        }
        publishThread(deps, thread.id, 'thread.updated');
      });
      // The save comes after the close, and only for the request that closed the thread, so two closes at once
      // write one page, THREAD_CLOSED comes before NOTION_SAVED and the notes include the summary.
      if (wantsNotion) {
        if (!didChange) notion = { saved: false, reason: 'closed-already' };
        else if (!tryLimit(ctx, 'notion')) notion = { saved: false, reason: 'rate-limited' };
        else {
          try {
            const saved = await saveThreadToNotion(deps, {
              threadId: thread.id, actor: { id: user.id, name: user.name }, credential: ctx.credential, model: byPerson(ctx.auth),
              commit: (fn) => ctx.mutate(threadTarget(thread), () => {
                noteAudit(ctx.requestId, { targetType: 'thread', targetId: thread.id });
                return fn();
              }),
            });
            notion = { saved: true, url: saved.url, title: saved.title };
          } catch (err) {
            if (!(err instanceof IntegrationError)) throw err;
            notion = { saved: false, reason: err.kind === 'not_configured' || err.kind === 'not_connected' ? 'not-configured' : 'failed' };
          }
        }
      }
      const out = threadOut(ctx, getThread(db, thread.id)!);
      const extra = {
        ...(asked ? { summary: posted ? { posted: true } : { posted: false, reason: drafted?.ok === false ? drafted.reason : 'closed-already' } } : {}),
        ...(notion ? { notion } : {}),
      };
      return { body: asked || notion ? { ...out, ...extra } : out };
    },
  }));

  // Per-person inbox state. It answers with the thread, so it needs threads:read as well.
  const stateRoute = <B extends z.ZodType | undefined>(action: string, operationId: string, summary: string, body: B,
    apply: (ctx: Ctx, thread: ThreadRow, body: B extends z.ZodType ? z.output<B> : undefined) => void) => defineRoute({
    operationId,
    method: 'POST',
    path: `/threads/:id/${action}`,
    summary,
    mcp: true,
    // state: a session's read and inbox marks don't spend its posting bucket.
    tags: ['inbox', 'state'],
    scopes: ['inbox:write', 'threads:read'],
    params: idParams(),
    body,
    responses: threadResponses(),
    handler: (ctx) => {
      const { deps } = ctx;
      const user = ctx.user!;
      const thread = loadThread(ctx, ctx.input.params.id);
      ctx.mutate(threadTarget(thread), () => {
        apply(ctx, thread, ctx.input.body as never);
        publishThreadState(deps, thread.workspace_id, thread.id, user.id);
        publishUnread(deps, thread.workspace_id, [user.id]);
      });
      return { body: threadOut(ctx, getThread(deps.db, thread.id)!) };
    },
  });

  const setState = (ctx: Ctx, thread: ThreadRow, patch: Parameters<typeof setThreadState>[3], payload: Record<string, unknown>) => {
    setThreadState(ctx.deps.db, thread.id, ctx.user!.id, patch);
    enqueueTwist(ctx.deps.db, thread.workspace_id, { kind: 'thread_state', localId: thread.id, op: 'set', userId: ctx.user!.id, payload });
  };
  // Saved: starring saves the thread afresh (a new Later item), unstarring removes it from Saved.
  const star = (ctx: Ctx, t: ThreadRow) => {
    const was = threadState(ctx.deps.db, t.id, ctx.user!.id).starred;
    setState(ctx, t, { starred: 1 }, { starred: true });
    if (!was) threadStarred(ctx.deps, ctx.user!.id, t);
  };
  const unstar = (ctx: Ctx, t: ThreadRow) => {
    setState(ctx, t, { starred: 0 }, { starred: false });
    threadUnstarred(ctx.deps, ctx.user!.id, t);
  };
  // Undo of Done sends the reminderAt the thread had, and gets that reminder's reason back. Without
  // it the thread only moves back, however long ago the reminder was.
  const reminderAt = z.number().int().positive().optional();
  const notDone = (ctx: Ctx, t: ThreadRow, had?: number) =>
    setState(ctx, t, { in_inbox: 1, done: 0, ...restoredReminder(ctx.deps.db, ctx.user!.id, t.id, had) }, { done: false });
  const unreadBoundary = (db: DB, t: ThreadRow) => {
    const alive = one<{ i: number | null }>(db, 'SELECT max(obj_index) AS i FROM comments WHERE thread_id = ? AND deleted = 0', t.id)?.i ?? 0;
    return alive - 1;
  };
  const states = [
    stateRoute('star', 'starThread', 'Star a thread', undefined, (ctx, t) => star(ctx, t)),
    stateRoute('unstar', 'unstarThread', 'Unstar a thread', undefined, (ctx, t) => unstar(ctx, t)),
    stateRoute('done', 'markThreadDone', 'Mark a thread done', undefined, (ctx, t) => setState(ctx, t, { in_inbox: 1, done: 1, reminder_at: null }, { done: true })),
    stateRoute('undone', 'markThreadUndone', 'Move a thread back to the inbox', z.object({ reminderAt }), (ctx, t, body) => notDone(ctx, t, body.reminderAt)),
    stateRoute('unread', 'markThreadUnread', 'Mark a thread unread from a post', z.object({ objIndex: z.number().int().min(0).optional() }), (ctx, t, body) => {
      const readUpTo = body.objIndex === undefined ? unreadBoundary(ctx.deps.db, t) : Math.min(body.objIndex, t.last_obj_index) - 1;
      setState(ctx, t, { last_read_obj_index: readUpTo }, { read: false, objIndex: readUpTo });
    }),
    stateRoute('read', 'markThreadRead', 'Mark a thread read up to a post', z.object({ objIndex: z.number().int().min(-1).optional() }), (ctx, t, body) => {
      const { db } = ctx.deps;
      const userId = ctx.user!.id;
      advanceRead(db, t.id, userId, Math.min(body.objIndex ?? t.last_obj_index, t.last_obj_index));
      if ((body.objIndex ?? t.last_obj_index) >= t.last_obj_index) {
        enqueueTwist(db, t.workspace_id, { kind: 'thread_state', localId: t.id, op: 'set', userId, payload: { read: true, objIndex: Math.min(body.objIndex ?? t.last_obj_index, t.last_obj_index) } });
      }
    }),
    stateRoute('mute', 'muteThread', 'Mute a thread until a time, or unmute it', z.object({ until: z.number().int().nonnegative().nullable() }),
      (ctx, t, body) => setState(ctx, t, { muted_until: body.until || null }, { mutedUntil: body.until || null })),
  ];

  const move = defineRoute({
    operationId: 'moveThread',
    method: 'POST',
    path: '/threads/:id/move',
    summary: 'Move a thread to another channel',
    tags: ['threads'],
    mcp: true,
    scopes: ['threads:write'],
    params: idParams(),
    body: z.object({ channelId: z.number().int().positive() }),
    responses: threadResponses(),
    handler: (ctx) => {
      const { deps, input } = ctx;
      const { db, events } = deps;
      const user = ctx.user!;
      const thread = loadThread(ctx, input.params.id);
      requireRole(db, thread.workspace_id, user.id, 'USER');
      if (!canModerate(db, thread, user.id)) throw forbidden('Only the author or an admin can move this thread');
      const target = requireChannel(db, user.id, input.body.channelId);
      if (target.workspace_id !== thread.workspace_id) throw notFound();
      // The destination is an indirect write: it needs the same visibility as writing there directly.
      ctx.authorize(channelTarget(target));
      if (target.archived) throw forbidden('This channel is archived');
      refuseArchived(db, thread.channel_id);
      ctx.mutate(threadTarget(thread), () => {
        applyMove(ctx, thread, target);
        noteAudit(ctx.requestId, { changes: { channelId: [thread.channel_id, target.id] } });
      });
      return { body: threadOut(ctx, getThread(db, thread.id)!) };
    },
  });

  const applyMove = (ctx: Ctx, thread: ThreadRow, target: ChannelRow) => {
    const { deps } = ctx;
    const { db, events } = deps;
    const user = ctx.user!;
    const before = visibleUserIdsForChannel(db, thread.channel_id);
    run(db, 'UPDATE threads SET channel_id = ? WHERE id = ?', target.id, thread.id);
    run(db, 'UPDATE comments SET channel_id = ? WHERE thread_id = ?', target.id, thread.id);
    run(db, 'UPDATE runs SET channel_id = ? WHERE thread_id = ?', target.id, thread.id);
    reindexThread(db, thread.id);
    noteThreadMove(db, thread.workspace_id, thread.id, target.id, user.id);
    postThreadSystemMessage(deps, thread.id, 'THREAD_MOVED', { id: user.id, name: user.name }, { channelId: target.id, channelName: target.name });
    const after = new Set(visibleUserIdsForChannel(db, target.id));
    events.toUsers(before.filter((id) => !after.has(id)), 'thread.deleted', thread.workspace_id, { id: thread.id, channelId: thread.channel_id });
    publishThread(deps, thread.id, 'thread.updated');
  };

  // API-SPEC 3.8: all or nothing. Every thread is loaded and checked before the one transaction
  // that writes them, so one thread you can't see or move leaves every other one where it was.
  const MAX_MOVE = 200;
  const MAX_INBOX = 500;
  const bulkIds = (max: number) => z.array(z.number().int().positive()).min(1).max(max).transform((ids) => [...new Set(ids)]);
  const bulkResponse = { 200: z.object({ ok: z.literal(true), count: z.number() }) };

  const bulkMove = defineRoute({
    operationId: 'bulkMoveThreads',
    method: 'POST',
    path: '/threads/bulk-move',
    summary: 'Move several threads to another channel, all or none',
    tags: ['threads'],
    mcp: true,
    scopes: ['threads:write'],
    costPer: { field: 'threadIds', items: 1, max: MAX_MOVE },
    body: z.object({ threadIds: bulkIds(MAX_MOVE), channelId: z.number().int().positive() }),
    responses: bulkResponse,
    handler: (ctx) => {
      const { db } = ctx.deps;
      const user = ctx.user!;
      const target = requireChannel(db, user.id, ctx.input.body.channelId);
      requireRole(db, target.workspace_id, user.id, 'USER');
      if (target.archived) throw forbidden('This channel is archived');
      const threads = ctx.input.body.threadIds.map((id) => {
        const thread = loadThread(ctx, id);
        if (thread.workspace_id !== target.workspace_id) throw notFound();
        if (!canModerate(db, thread, user.id)) throw forbidden(`Only the author or an admin can move thread ${id}`);
        refuseArchived(db, thread.channel_id);
        return thread;
      });
      // The gate is evaluated only once every thread is known to be in reach. Moving a thread out of a
      // gated channel waits like moving one in: the batch is held, and its approval needs every
      // policy's approvers (gateFor).
      ctx.authorize(channelTarget(target));
      for (const channelId of new Set(threads.map((t) => t.channel_id))) {
        if (channelId !== target.id) ctx.authorize({ type: 'channel', id: channelId, workspaceId: target.workspace_id, channelId });
      }
      ctx.mutate(channelTarget(target), () => {
        // One row for the batch, recording each moved thread and where it came from.
        const changes: Record<string, readonly [number, number]> = {};
        for (const thread of threads) {
          if (thread.channel_id === target.id) continue;
          applyMove(ctx, getThread(db, thread.id)!, target);
          changes[`threads/${thread.id}/channelId`] = [thread.channel_id, target.id];
        }
        noteAudit(ctx.requestId, { changes });
      });
      return { body: { ...ok, count: threads.length } };
    },
  });

  const bulkActions = {
    done: (ctx: Ctx, t: ThreadRow) => setState(ctx, t, { in_inbox: 1, done: 1, reminder_at: null }, { done: true }),
    undone: (ctx: Ctx, t: ThreadRow, had?: number) => notDone(ctx, t, had),
    star: (ctx: Ctx, t: ThreadRow) => star(ctx, t),
    unstar: (ctx: Ctx, t: ThreadRow) => unstar(ctx, t),
    read: (ctx: Ctx, t: ThreadRow) => {
      advanceRead(ctx.deps.db, t.id, ctx.user!.id, t.last_obj_index);
      enqueueTwist(ctx.deps.db, t.workspace_id, { kind: 'thread_state', localId: t.id, op: 'set', userId: ctx.user!.id, payload: { read: true, objIndex: t.last_obj_index } });
    },
    unread: (ctx: Ctx, t: ThreadRow) => {
      const readUpTo = unreadBoundary(ctx.deps.db, t);
      setState(ctx, t, { last_read_obj_index: readUpTo }, { read: false, objIndex: readUpTo });
    },
  } as const;

  const bulkInbox = defineRoute({
    operationId: 'bulkUpdateInbox',
    method: 'POST',
    path: '/workspaces/:ws/inbox/bulk',
    summary: 'Mark several threads done, undone, read, unread, starred or unstarred, all or none',
    tags: ['inbox', 'state'],
    mcp: true,
    scopes: ['inbox:write'],
    costPer: { field: 'threadIds', items: 10, max: MAX_INBOX },
    params: z.object({ ws: z.coerce.number().int().positive() }),
    body: z.object({ threadIds: bulkIds(MAX_INBOX), action: z.enum(Object.keys(bulkActions) as [keyof typeof bulkActions]),
      reminders: z.array(z.object({ threadId: z.number().int().positive(), reminderAt: z.number().int().positive() })).max(MAX_INBOX).optional() }),
    responses: bulkResponse,
    handler: (ctx) => {
      const { deps, input } = ctx;
      const wsId = input.params.ws;
      requireRole(deps.db, wsId, ctx.user!.id);
      const threads = input.body.threadIds.map((id) => {
        const thread = loadThread(ctx, id);
        if (thread.workspace_id !== wsId) throw notFound();
        return thread;
      });
      ctx.mutate({ type: 'workspace', id: wsId, workspaceId: wsId }, () => {
        const had = new Map(input.body.reminders?.map((r) => [r.threadId, r.reminderAt]));
        for (const thread of threads) bulkActions[input.body.action](ctx, thread, had.get(thread.id));
        publishThreadStates(deps, wsId, threads.map((th) => th.id), ctx.user!.id);
        publishUnread(deps, wsId, [ctx.user!.id]);
      });
      return { body: { ...ok, count: threads.length } };
    },
  });

  return [list, create, get, update, remove, ...previewRoutes, ...flags, ...states, move, bulkMove, bulkInbox];
}
