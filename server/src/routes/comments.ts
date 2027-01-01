import { z } from 'zod';
import { authorStamp, postAuthorship, writeAuthorStamp } from '../services/agents.ts';
import { all, jsonParse, nextId, now, one, run, tx, type DB } from '../db/db.ts';
import { badRequest, forbidden, notFound } from '../errors.ts';
import { noteAudit } from '../api/audit.ts';
import { decodeCursor, encodeCursor, isLegacy, legacyForPlainSessions, limitParam as listLimit, listSchema, parseQuery, queryError } from '../api/lists.ts';
import { defineRoute, type RouteEntry } from '../api/registry.ts';
import type { Credential } from '../auth/credentials.ts';
import type { RealtimeEvent } from '../realtime/hub.ts';
import type { UserRow } from '../db/rows.ts';
import { ok, type Deps } from '../http.ts';
import { isAdmin, requireRole } from '../permissions.ts';
import { advanceRead, groupMemberIds, notifyThreadActivity, publishThreadHolders } from '../services/notify.ts';
import { indexComment, unindex } from '../services/search-index.ts';
import { requireFreshPosition } from '../api/positions.ts';
import { indexEpoch } from '../sync/twist/history-store.ts';
import { reactionsFor } from './reactions.ts';
import {
  channelMemberIds,
  checkGroups,
  getThread,
  limitParam,
  mentionedUserIds,
  numberParam,
  participantIds,
  attachmentList,
  postContent,
  postFields,
  postFlags,
  publishThread,
  pushPreview,
  requireThread,
  resolveAttachments,
  syncFiles,
  type PostInput,
  type ThreadRow,
  attachmentSchema,
  authorEmbed,
  callerSeesThread,
  deletedSchema,
  idParams,
  parseInclude,
  queryNames,
  reactionsSchema,
  refuseArchived,
  requireScope,
  threadTarget,
  userEmbedSchema,
} from './threads.ts';
import { assertWorkspaceMembers } from './groups.ts';
import { enqueueTwist } from '../sync/twist/outbox.ts';
import { hidesAuthor, postThreadSystemMessage, redactReference, viewerDependent, writeReferences } from '../services/system-messages.ts';
import { visibleUserIdsForThread } from '../permissions.ts';
import { blockedBy, stripPost } from '../services/blocks.ts';
import { authorParts, partSchema, partsJson, partsSchema } from '../services/parts.ts';
import { changePostPreview, linkPreviewJson, linkPreviewSchema, queueLinkPreview, workspacePreviewsOn } from '../services/link-preview.ts';
import { closeThreadPolls, deletePollsFor, insertPoll, keepPollOnEdit, withoutPollParts } from '../services/polls.ts';
import { deleteFollowUpsOf, followUpsForTargets } from '../services/follow-ups.ts';
import { followUpSchema } from './follow-up-schema.ts';

export type CommentRow = {
  id: number;
  thread_id: number;
  channel_id: number;
  workspace_id: number;
  creator: number | null;
  content: string;
  posted_at: number;
  last_edited_at: number | null;
  obj_index: number;
  deleted: number;
  deleted_by: number | null;
  conclusion: number;
  summary?: number;
  system_message: string | null;
  mask: string | null;
  attachments: string;
  recipients: string;
  groups: string;
  parts?: string | null;
  link_preview?: string | null;
  version?: number;
};

export function commentsJson(db: DB, rows: CommentRow[], viewerId: number | null) {
  const reactions = reactionsFor(db, 'comment', rows.map((r) => r.id));
  const followUps = followUpsForTargets(db, 'comment', rows.map((r) => r.id));
  const blocked = blockedBy(db, viewerId);
  const previewsOn = new Map<number, boolean>();
  const previews = (wsId: number) => {
    if (!previewsOn.has(wsId)) previewsOn.set(wsId, workspacePreviewsOn(db, wsId));
    return previewsOn.get(wsId)!;
  };
  return rows.map((c) => {
    const stored = jsonParse<unknown>(c.system_message, null);
    const systemMessage = redactReference(db, stored, viewerId);
    const json = {
    id: c.id,
    threadId: c.thread_id,
    channelId: c.channel_id,
    workspaceId: c.workspace_id,
    creator: hidesAuthor(stored, systemMessage) ? null : c.creator,
    content: c.content,
    postedAt: c.posted_at,
    lastEditedAt: c.last_edited_at,
    objIndex: c.obj_index,
    conclusion: !!c.conclusion,
    summary: !!c.summary,
    systemMessage,
    mask: jsonParse<unknown>(c.mask, null),
    attachments: jsonParse<unknown[]>(c.attachments, []),
    linkPreview: c.deleted ? null : linkPreviewJson(c.link_preview, previews(c.workspace_id)),
    recipients: jsonParse<number[]>(c.recipients, []),
    groups: jsonParse<number[]>(c.groups, []),
    reactions: reactions.get(c.id) ?? {},
    followUps: followUps.get(c.id) ?? [],
    ...postAuthorship(db, c),
    ...partsJson(c),
    };
    return c.creator != null && !c.system_message && blocked.has(c.creator) ? stripPost(json) : json;
  });
}

export const commentJson = (db: DB, c: CommentRow, viewerId: number | null) => commentsJson(db, [c], viewerId)[0]!;

export function publishComment(deps: Pick<Deps, 'db' | 'events'>, type: 'comment.created' | 'comment.updated', row: CommentRow) {
  const { db, events } = deps;
  if (!viewerDependent(row.system_message)) return events.toThread(row.thread_id, type, commentJson(db, row, null));
  for (const uid of visibleUserIdsForThread(db, row.thread_id)) {
    events.toUsers([uid], type, row.workspace_id, commentJson(db, row, uid));
  }
}

// Looks up the comment's first link after the current write commits and sends comment.updated when its preview changes.
export function queueCommentPreview(deps: Deps, commentId: number, publicOnly = false): void {
  queueLinkPreview(deps, 'comment', commentId, () => {
    const row = getComment(deps.db, commentId);
    if (row && !row.deleted) publishComment(deps, 'comment.updated', row);
  }, publicOnly);
}

const getComment = (db: DB, id: number) => one<CommentRow>(db, 'SELECT * FROM comments WHERE id = ?', id);

export function createCommentRecord(deps: Deps, given: PostInput & { thread: ThreadRow; conclusion?: boolean; summary?: boolean; systemMessage?: string | null }): CommentRow {
  const { db, events } = deps;
  const post = postContent(db, 'comment', given);
  const input = { ...given, content: post.content };
  const { thread } = input;
  const actorId = input.actorId === undefined ? input.creatorId : input.actorId;
  const system = !!input.systemMessage;
  const { id, audience } = tx(db, () => {
    if (input.recipients) assertWorkspaceMembers(db, thread.workspace_id, input.recipients);
    if (input.groups) checkGroups(db, thread.workspace_id, input.groups);
    const attachments = resolveAttachments(db, thread.workspace_id, input.attachments ?? []);
    const current = getThread(db, thread.id)!;
    const given = (input.recipients?.length ?? 0) + (input.groups?.length ?? 0) > 0 || !!input.audienceGone;
    let audience = given
      ? [...(input.recipients ?? []), ...groupMemberIds(db, thread.workspace_id, input.groups ?? [])]
      : participantIds(db, thread.id);
    if (input.notifyAudience === 'channel') audience = [...audience, ...channelMemberIds(db, current.channel_id)];
    if (input.notifyAudience === 'thread') audience = [...audience, ...participantIds(db, thread.id)];
    audience = [...new Set(audience)].filter((uid) => uid !== actorId);
    const id = nextId(db, 'comments');
    const objIndex = current.last_obj_index + 1;
    const t = now();
    const parts = post.poll
      ? insertPoll(db, { workspaceId: thread.workspace_id, targetType: 'comment', targetId: id, threadId: thread.id, conversationId: null, creator: input.creatorId, poll: post.poll, before: post.before })
      : post.parts;
    run(db,
      `INSERT INTO comments (id, thread_id, channel_id, workspace_id, creator, content, posted_at, obj_index, attachments, recipients, groups, mask, conclusion, summary, system_message, parts)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, thread.id, current.channel_id, thread.workspace_id, input.creatorId, input.content, t, objIndex, JSON.stringify(attachments),
      JSON.stringify(audience), JSON.stringify(input.groups ?? []), input.mask ? JSON.stringify(input.mask) : null, input.conclusion ? 1 : 0, input.summary ? 1 : 0,
      input.systemMessage ?? null, parts);
    writeAuthorStamp(db, 'comments', id, input.stamp);
    syncFiles(db, 'comment', id, [], attachments, actorId);
    run(db, `UPDATE threads SET last_obj_index = ?, comment_count = comment_count + ${system ? 0 : 1}, last_updated_at = ? WHERE id = ?`,
      objIndex, t, thread.id);
    if (!system) run(db, 'INSERT OR IGNORE INTO thread_participants (thread_id, user_id) VALUES (?, ?)', thread.id, input.creatorId);
    if (actorId !== null) advanceRead(db, thread.id, actorId, objIndex);
    indexComment(db, { id, workspace_id: thread.workspace_id, channel_id: current.channel_id, content: input.content });
    enqueueTwist(db, thread.workspace_id, { kind: 'comment', localId: id, op: 'create', userId: input.creatorId });
    return { id, audience };
  });
  const comment = getComment(db, id)!;
  publishComment(deps, 'comment.created', comment);
  publishThread(deps, thread.id, 'thread.updated');
  if (system) return comment;
  if (input.preview !== false) queueCommentPreview(deps, id, input.preview === 'public');
  writeReferences(deps, { thread: getThread(db, thread.id)!, commentId: id }, { id: input.creatorId, name: input.mask?.name ?? input.creatorName }, input.content);
  notifyThreadActivity(deps, {
    thread: getThread(db, thread.id)!, authorId: actorId ?? 0, authorName: input.mask?.name ?? input.creatorName, userIds: audience,
    mentionedIds: mentionedUserIds(db, thread.workspace_id, input.content),
    targetType: 'comment', targetId: id, body: pushPreview(comment),
  });
  return comment;
}

// Citations a credential can't follow are redacted the way a person who can't see them gets them:
// a reference to a thread outside its channel list loses its ids, and a channel name it can't see goes.
function limitToCredential(db: DB, userId: number, credential: Credential | null, json: ReturnType<typeof commentJson>) {
  if (!credential || (credential.channelIds == null && credential.workspaceId == null)) return json;
  const sm = json.systemMessage as { type?: string; threadId?: unknown; channelId?: unknown; redacted?: boolean } | null;
  if (!sm || typeof sm.type !== 'string' || sm.redacted) return json;
  if ((sm.type === 'REFERENCE' || sm.type === 'THREAD_REFERENCE') && !(typeof sm.threadId === 'number' && callerSeesThread(db, userId, credential, sm.threadId))) {
    return { ...json, creator: null, systemMessage: { type: sm.type, ...((sm as { native?: boolean }).native ? { native: true } : {}), redacted: true } };
  }
  if (typeof sm.channelId === 'number' && credential.channelIds && !credential.channelIds.includes(sm.channelId)) {
    const { channelId: _c, channelName: _n, ...rest } = sm as Record<string, unknown>;
    return { ...json, systemMessage: { ...rest, redacted: true } };
  }
  return json;
}

export function limitCommentEvent(db: DB, userId: number, credential: Credential, event: RealtimeEvent): RealtimeEvent {
  if (event.type !== 'comment.created' && event.type !== 'comment.updated') return event;
  const data = event.data as ReturnType<typeof commentJson>;
  const limited = limitToCredential(db, userId, credential, data);
  return limited === data ? event : { ...event, data: limited };
}

// A deleted comment keeps who posted it and when, so the thread can show Twist's placeholder under the author's name.
// `json` is the row as this reader would get it live: an author hidden there (a reference they can't follow) stays
// hidden here, and so does the integration mask that names the poster. Nothing of the content is copied.
function commentTombstone(r: CommentRow, json: ReturnType<typeof commentJson>) {
  const hidden = json.creator === null && r.creator !== null;
  return { id: r.id, objIndex: r.obj_index, creator: json.creator, postedAt: r.posted_at, mask: hidden ? null : json.mask, deleted: true as const };
}

// Each row as this reader and credential may see it; deleted rows as tombstones.
function readableComments(db: DB, rows: CommentRow[], userId: number, credential: Credential | null) {
  const json = new Map(commentsJson(db, rows, userId).map((j) => [j.id, limitToCredential(db, userId, credential, j)]));
  return rows.map((r) => ({ row: r, json: json.get(r.id)! }));
}

export function commentObjects(db: DB, rows: CommentRow[], userId: number, credential: Credential | null) {
  return readableComments(db, rows, userId, credential).map(({ row, json }) => (row.deleted
    ? { object: 'comment' as const, ...commentTombstone(row, json) }
    : { object: 'comment' as const, ...json, ...postFlags(row) }));
}

const int = () => z.number().int();
export const commentSchema = () => z.looseObject({
  object: z.literal('comment'), id: int(), threadId: int(), channelId: int(), workspaceId: int(), creator: int().nullable(), content: z.string(),
  postedAt: int(), lastEditedAt: int().nullable(), objIndex: int(), conclusion: z.boolean(), summary: z.boolean(), systemMessage: z.unknown(),
  mask: z.unknown(), attachments: z.array(attachmentSchema()), linkPreview: linkPreviewSchema().optional(), recipients: z.array(int()), groups: z.array(int()), reactions: reactionsSchema(),
  ai: z.boolean(), viaClientId: int().nullable(), author: userEmbedSchema().optional(), parts: z.array(partSchema).optional(),
  followUps: z.array(followUpSchema()).optional(),
});
const deletedPlaceholder = () => z.object({ object: z.literal('comment'), id: int(), objIndex: int(), creator: int().nullable(), postedAt: int(), mask: z.unknown(), deleted: z.literal(true) });

type Ctx = { deps: Deps; user: UserRow | null; credential: Credential | null; version: string; authorize(t: ReturnType<typeof threadTarget>): void };

// The comment and its thread, visible to the user and inside the credential's limits; 404 otherwise.
function loadComment(ctx: Ctx, id: number): { comment: CommentRow; thread: ThreadRow } {
  const comment = getComment(ctx.deps.db, id);
  if (!comment || comment.deleted) throw notFound();
  const thread = requireThread(ctx.deps.db, ctx.user!.id, comment.thread_id);
  ctx.authorize(threadTarget(thread));
  return { comment, thread };
}

const commentOut = (ctx: Ctx, row: CommentRow) => (isLegacy(ctx)
  ? { comment: commentJson(ctx.deps.db, row, ctx.user!.id) }
  : commentObjects(ctx.deps.db, [row], ctx.user!.id, ctx.credential)[0]!);

let operations: RouteEntry[] | undefined;

// Built on first use: these modules import each other, so nothing imported runs at load time.
export default function commentOperations(): RouteEntry[] {
  return (operations ??= legacyForPlainSessions(buildOperations()));
}

function buildOperations(): RouteEntry[] {
  const list = defineRoute({
    operationId: 'listComments',
    method: 'GET',
    path: '/threads/:id/comments',
    summary: 'List the comments in a thread, oldest first by default',
    tags: ['threads'],
    scopes: ['threads:read'],
    params: idParams(),
    query: queryNames('limit', 'cursor', 'order', 'afterObjIndex', 'around', 'includeDeleted', 'include', 'beforeObjIndex'),
    responses: { 200: listSchema(z.union([commentSchema(), deletedPlaceholder()])) },
    handler: (ctx) => {
      const { c, deps, input } = ctx;
      const { db } = deps;
      const user = ctx.user!;
      const thread = requireThread(db, user.id, input.params.id);
      ctx.authorize(threadTarget(thread));
      const target = { kind: 'comment', ws: thread.workspace_id, id: thread.id } as const;
      if (isLegacy(ctx)) {
        const after = numberParam(c, 'afterObjIndex');
        requireFreshPosition(ctx, db, target, after, 'afterObjIndex');
        const before = numberParam(c, 'beforeObjIndex');
        const limit = limitParam(c, 100, 500);
        const withDeleted = c.req.query('includeDeleted') === '1';
        const where = withDeleted ? ['thread_id = ?'] : ['thread_id = ?', 'deleted = 0'];
        const params: number[] = [thread.id];
        if (after !== undefined) {
          where.push('obj_index > ?');
          params.push(after);
        }
        if (before !== undefined) {
          where.push('obj_index < ?');
          params.push(before);
        }
        const desc = before !== undefined && after === undefined;
        const rows = all<CommentRow>(db,
          `SELECT * FROM comments WHERE ${where.join(' AND ')} ORDER BY obj_index ${desc ? 'DESC' : 'ASC'} LIMIT ?`, ...params, limit);
        if (desc) rows.reverse();
        return { body: { comments: readableComments(db, rows, user.id, ctx.credential).map(({ row, json }) => (row.deleted ? commentTombstone(row, json) : json)) } };
      }
      const q = parseQuery(z.object({
        limit: listLimit,
        cursor: z.string().optional(),
        order: z.enum(['asc', 'desc']).default('asc'),
        afterObjIndex: z.coerce.number().int().min(-1).optional(),
        around: z.coerce.number().int().nonnegative().optional(),
        includeDeleted: z.enum(['0', '1', 'true', 'false']).transform((v) => v === '1' || v === 'true').optional(),
        include: z.string().optional(),
      }), c.req.query());
      if (q.around !== undefined && (q.cursor !== undefined || q.order === 'desc')) {
        throw queryError('around', 'around opens the first page in ascending order; follow nextCursor after it', 'invalid_combination');
      }
      const include = parseInclude(q.include, ['author']);
      if (include.has('author')) requireScope(ctx.credential, 'users:read');
      const filters = { threadId: thread.id, order: q.order, afterObjIndex: q.afterObjIndex ?? null, includeDeleted: q.includeDeleted ?? false, ...indexEpoch(db, thread.workspace_id, 'comment', thread.id) };
      const where = q.includeDeleted ? ['thread_id = ?'] : ['thread_id = ?', 'deleted = 0'];
      const params: number[] = [thread.id];
      if (q.afterObjIndex !== undefined) {
        where.push('obj_index > ?');
        params.push(q.afterObjIndex);
      }
      const asc = q.order === 'asc';
      const cursor = decodeCursor(q.cursor, filters, ['number']) as number[] | null;
      if (!cursor) requireFreshPosition(ctx, db, target, q.afterObjIndex, 'afterObjIndex');
      if (cursor) {
        where.push(asc ? 'obj_index > ?' : 'obj_index < ?');
        params.push(cursor[0]!);
      }
      const select = (extra: string, extraParams: number[], dir: 'ASC' | 'DESC', n: number) => all<CommentRow>(db,
        `SELECT * FROM comments WHERE ${[...where, ...(extra ? [extra] : [])].join(' AND ')} ORDER BY obj_index ${dir} LIMIT ?`, ...params, ...extraParams, n);
      let page: CommentRow[];
      let more: boolean;
      if (q.around !== undefined) {
        const before = select('obj_index < ?', [q.around], 'DESC', Math.floor(q.limit / 2)).reverse();
        const room = q.limit - before.length;
        const after = select('obj_index >= ?', [q.around], 'ASC', room + 1);
        page = [...before, ...after.slice(0, room)];
        more = after.length > room;
      } else {
        const rows = select('', [], asc ? 'ASC' : 'DESC', q.limit + 1);
        page = rows.slice(0, q.limit);
        more = rows.length > q.limit;
      }
      const last = page.at(-1);
      const next = more && last ? encodeCursor([last.obj_index], filters) : null;
      const data = commentObjects(db, page, user.id, ctx.credential).map((o) =>
        include.has('author') && 'creator' in o ? { ...o, author: authorEmbed(db, thread.workspace_id, o.creator ?? null) } : o);
      return { body: { object: 'list' as const, data, nextCursor: next } };
    },
  });

  const create = defineRoute({
    operationId: 'createComment',
    method: 'POST',
    path: '/threads/:id/comments',
    summary: 'Comment on a thread, optionally closing or reopening it',
    tags: ['threads'],
    scopes: ['threads:write'],
    idempotent: true,
    mcp: true,
    params: idParams(),
    body: z.object({ ...postFields, threadAction: z.enum(['close', 'reopen']).optional(), summary: z.boolean().optional() }),
    responses: { 201: commentSchema() },
    handler: (ctx) => {
      const { deps, input } = ctx;
      const { db } = deps;
      const user = ctx.user!;
      const { threadAction, summary, ...body } = input.body;
      if (summary && threadAction !== 'close') throw badRequest('A summary is the comment that closes a thread');
      if (!body.content.trim() && body.attachments.length === 0 && !body.parts && !body.poll) throw badRequest('A comment needs content or an attachment');
      const thread = requireThread(db, user.id, input.params.id);
      const comment = ctx.mutate(threadTarget(thread), () => {
        const current = requireThread(db, user.id, thread.id);
        refuseArchived(db, current.channel_id);
        if (threadAction) {
          requireRole(db, current.workspace_id, user.id, 'USER');
          run(db, 'UPDATE threads SET closed = ? WHERE id = ?', threadAction === 'close' ? 1 : 0, current.id);
          // Closing a thread closes the polls whose result goes into its summary.
          if (threadAction === 'close' && !current.closed) closeThreadPolls(deps, current.id, user.id);
        }
        const created = createCommentRecord(deps, {
          ...body, thread: current, creatorId: user.id, creatorName: user.name, conclusion: threadAction === 'close', summary: !!summary, stamp: authorStamp(user, ctx.credential),
        });
        if (threadAction && !!current.closed !== (threadAction === 'close')) {
          postThreadSystemMessage(deps, current.id, threadAction === 'close' ? 'THREAD_CLOSED' : 'THREAD_REOPENED', { id: user.id, name: user.name });
        }
        noteAudit(ctx.requestId, { targetType: 'comment', targetId: created.id });
        return created;
      });
      return { status: 201, body: commentOut(ctx, getComment(db, comment.id)!) };
    },
  });

  const update = defineRoute({
    operationId: 'updateComment',
    versioned: 'comments',
    method: 'PATCH',
    path: '/comments/:id',
    summary: "Edit a comment's content or attachments",
    tags: ['threads'],
    mcp: true,
    scopes: ['threads:write'],
    params: idParams(),
    body: z.object({ content: z.string().max(100_000).optional(), attachments: attachmentList.optional(), parts: partsSchema.optional() }),
    responses: { 200: commentSchema() },
    handler: (ctx) => {
      const { deps, input } = ctx;
      const { db } = deps;
      const user = ctx.user!;
      const body = input.body;
      const { comment, thread } = loadComment(ctx, input.params.id);
      if (comment.system_message) throw badRequest("System messages can't be edited");
      if (comment.creator !== user.id) throw forbidden('Only the author can edit this comment');
      refuseArchived(db, thread.channel_id);
      const before = new Set(mentionedUserIds(db, comment.workspace_id, comment.content));
      ctx.mutate({ type: 'comment', id: comment.id, workspaceId: comment.workspace_id, channelId: thread.channel_id }, () => {
        const resolved = body.attachments ? resolveAttachments(db, comment.workspace_id, body.attachments) : null;
        if (resolved) syncFiles(db, 'comment', comment.id, jsonParse(comment.attachments, []), resolved, user.id);
        const attachments = resolved ? JSON.stringify(resolved) : null;
        const edit = withoutPollParts(body.parts);
        const withParts = edit?.length ? authorParts(db, user.id, body.content ?? '', edit) : null;
        // A comment's poll stays whatever the edit says.
        const kept = keepPollOnEdit(comment.parts, { content: body.content, parts: withParts ? JSON.parse(withParts.parts!) : undefined });
        run(db, 'UPDATE comments SET content = coalesce(?, content), attachments = coalesce(?, attachments), parts = coalesce(?, parts), last_edited_at = ? WHERE id = ?',
          kept?.content ?? withParts?.content ?? body.content ?? null, attachments, kept?.parts ?? withParts?.parts ?? null, now(), comment.id);
        const updated = getComment(db, comment.id)!;
        indexComment(db, updated);
        enqueueTwist(db, comment.workspace_id, { kind: 'comment', localId: comment.id, op: 'update', userId: user.id });
        if (body.content !== undefined) noteAudit(ctx.requestId, { changes: { content: [comment.content, body.content] } });
        publishComment(deps, 'comment.updated', updated);
        queueCommentPreview(deps, comment.id);
        run(db, 'DELETE FROM inbox_triage WHERE thread_id = ?', thread.id);
        publishThreadHolders(deps, comment.workspace_id, thread.id);
        const added = mentionedUserIds(db, updated.workspace_id, updated.content).filter((id) => !before.has(id));
        if (added.length) {
          notifyThreadActivity(deps, {
            thread: getThread(db, thread.id)!, authorId: user.id, authorName: user.name, userIds: [], mentionedIds: added,
            targetType: 'comment', targetId: updated.id, body: pushPreview({ ...updated, attachments: null }),
          });
        }
      });
      return { body: commentOut(ctx, getComment(db, comment.id)!) };
    },
  });

  const remove = defineRoute({
    operationId: 'deleteComment',
    versioned: 'comments',
    method: 'DELETE',
    path: '/comments/:id',
    summary: 'Delete a comment',
    tags: ['threads'],
    mcp: true,
    scopes: ['threads:write'],
    params: idParams(),
    responses: { 200: deletedSchema('comment') },
    handler: (ctx) => {
      const { deps, input } = ctx;
      const { db, events } = deps;
      const user = ctx.user!;
      const { comment, thread } = loadComment(ctx, input.params.id);
      if (comment.system_message) throw badRequest("System messages can't be deleted");
      if (comment.creator !== user.id && !isAdmin(db, comment.workspace_id, user.id)) {
        throw forbidden('Only the author or an admin can delete this comment');
      }
      ctx.mutate({ type: 'comment', id: comment.id, workspaceId: comment.workspace_id, channelId: thread.channel_id }, () => {
        run(db, 'UPDATE comments SET deleted = 1, deleted_by = ? WHERE id = ?', user.id, comment.id);
        deletePollsFor(db, 'comment', comment.id);
        deleteFollowUpsOf(deps, 'comment', comment.id);
        run(db, 'UPDATE threads SET comment_count = max(comment_count - 1, 0) WHERE id = ?', thread.id);
        unindex(db, 'comment', comment.id);
        enqueueTwist(db, comment.workspace_id, { kind: 'comment', localId: comment.id, op: 'delete', userId: user.id });
        events.toThread(thread.id, 'comment.deleted', { id: comment.id, threadId: thread.id, channelId: thread.channel_id });
        publishThread(deps, thread.id, 'thread.updated');
        run(db, 'DELETE FROM inbox_triage WHERE thread_id = ?', thread.id);
        publishThreadHolders(deps, comment.workspace_id, thread.id);
      });
      return { body: isLegacy(ctx) ? ok : { object: 'comment', id: comment.id, deleted: true } };
    },
  });

  // Removing a link preview hides it for everyone; restoring brings it back from the cache.
  const previewRoutes = (['DELETE', 'POST'] as const).map((method) => defineRoute({
    operationId: method === 'DELETE' ? 'removeCommentLinkPreview' : 'restoreCommentLinkPreview',
    method,
    path: '/comments/:id/link-preview',
    summary: method === 'DELETE' ? "Remove a comment's link preview for everyone" : "Bring back a comment's removed link preview",
    tags: ['threads'],
    scopes: ['threads:write'],
    params: idParams(),
    responses: { 200: commentSchema() },
    handler: (ctx) => {
      const { deps, input } = ctx;
      const { db } = deps;
      const user = ctx.user!;
      const { comment, thread } = loadComment(ctx, input.params.id);
      if (comment.creator !== user.id && !isAdmin(db, comment.workspace_id, user.id)) {
        throw forbidden('Only the author or an admin can change this link preview');
      }
      refuseArchived(db, thread.channel_id);
      ctx.mutate({ type: 'comment', id: comment.id, workspaceId: comment.workspace_id, channelId: thread.channel_id }, () => {
        changePostPreview(db, 'comment', comment.id, method === 'DELETE' ? 'remove' : 'restore');
        if (comment.creator !== user.id) noteAudit(ctx.requestId, { detail: { author: comment.creator } });
        publishComment(deps, 'comment.updated', getComment(db, comment.id)!);
      });
      return { body: commentOut(ctx, getComment(db, comment.id)!) };
    },
  }));

  return [list, create, update, remove, ...previewRoutes];
}
