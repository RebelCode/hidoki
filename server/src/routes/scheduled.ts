import { z } from 'zod';
import { noteAudit } from '../api/audit.ts';
import { cursorParam, decodeCursor, limitParam, listSchema, page, parseQuery } from '../api/lists.ts';
import { problem } from '../api/problems.ts';
import { defineRoute, type HandlerContext, type RouteEntry } from '../api/registry.ts';
import { channelFenced, hasScope } from '../auth/credentials.ts';
import { all, jsonParse, now, one, run } from '../db/db.ts';
import type { ScheduledPostRow } from '../db/rows.ts';
import { forbidden, notFound } from '../errors.ts';
import { requireChannel, requireRole } from '../permissions.ts';
import { authorStamp, attachmentsSchema, loadMessageJson, normalizeAttachments, requireConversation, type MessageRow } from '../services/conversations.ts';
import { queuedWith } from '../services/agents.ts';
import { partsSchema } from '../services/parts.ts';
import { checkScheduledPoll, storedPoll } from '../services/polls.ts';
import { pollInputSchema, type PollInput } from '../services/poll-input.ts';
import {
  destinationTarget,
  emitScheduledDeleted,
  emitScheduledUpdated,
  failureMessage,
  failureOf,
  getScheduledPost,
  markFailed,
  MAX_SCHEDULED_PER_PERSON,
  postScheduled,
  checkDestination,
  scheduledPostJson,
} from '../services/scheduled-posts.ts';
import { commentJson, type CommentRow } from './comments.ts';
import { assertWorkspaceMembers, userIdsSchema } from './groups.ts';
import { attachmentList, checkGroups, getThread, idParams, refuseArchived, requireScope, requireThread, resolveAttachments, threadObject } from './threads.ts';

// Send later (API: scheduled posts). Each person sees and changes only their own; anyone else's is
// a 404. The checks the create routes run apply when a post is scheduled or edited, and again,
// as the author, when it's sent.

type Ctx = HandlerContext<any, any, any>;

export const MIN_LEAD_SEC = 30;
export const MAX_AHEAD_SEC = 366 * 86400;

const kindSchema = z.enum(['thread', 'comment', 'message']);
const audienceSchema = z.enum(['participants', 'channel', 'thread']);
const title = z.string().trim().min(1).max(300);

const createBody = () => z.object({
  kind: kindSchema,
  channelId: z.number().int().positive().optional(),
  threadId: z.number().int().positive().optional(),
  conversationId: z.number().int().positive().optional(),
  title: title.optional(),
  content: z.string().max(100_000).default(''),
  attachments: attachmentList.default([]),
  recipients: userIdsSchema.optional(),
  groups: z.array(z.number().int().positive()).max(500).optional(),
  notifyAudience: audienceSchema.optional(),
  parts: partsSchema.optional(),
  poll: pollInputSchema().optional(),
  sendAt: z.number().int().positive(),
});

const patchBody = () => z.object({
  title: title.optional(),
  content: z.string().max(100_000).optional(),
  attachments: attachmentList.optional(),
  recipients: userIdsSchema.nullable().optional(),
  groups: z.array(z.number().int().positive()).max(500).nullable().optional(),
  notifyAudience: audienceSchema.nullable().optional(),
  parts: partsSchema.nullable().optional(),
  poll: pollInputSchema().nullable().optional(),
  sendAt: z.number().int().positive().optional(),
});

export const scheduledPostSchema = () => z.object({
  object: z.literal('scheduled_post'),
  id: z.number().int(),
  workspaceId: z.number().int(),
  kind: kindSchema,
  channelId: z.number().int().nullable(),
  threadId: z.number().int().nullable(),
  conversationId: z.number().int().nullable(),
  title: z.string().nullable(),
  content: z.string(),
  attachments: z.array(z.looseObject({})),
  recipients: z.array(z.number().int()).nullable(),
  groups: z.array(z.number().int()).nullable(),
  notifyAudience: audienceSchema.nullable(),
  parts: z.array(z.unknown()).nullable(),
  poll: z.looseObject({}).nullable(),
  sendAt: z.number().int(),
  status: z.enum(['scheduled', 'sending', 'failed']),
  error: z.object({ code: z.string(), message: z.string() }).nullable(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});

const wsParams = z.object({ ws: z.coerce.number().int().positive() });
const writeScope = (kind: ScheduledPostRow['kind']) => (kind === 'message' ? 'messages:write' : 'threads:write');
const readScope = (kind: ScheduledPostRow['kind']) => (kind === 'message' ? 'messages:read' : 'threads:read');
const canRead = (ctx: Ctx, kind: ScheduledPostRow['kind']) => !ctx.credential || hasScope(ctx.credential, readScope(kind)) || hasScope(ctx.credential, writeScope(kind));

function fieldError(pointer: string, detail: string, code = 'invalid') {
  return problem('validation', {
    detail: '1 field failed validation',
    errors: [{ pointer, detail, code }],
    legacy: { status: 400, code: 'validation_error', message: detail },
  });
}

function checkSendAt(sendAt: number, at = now()) {
  if (sendAt < at + MIN_LEAD_SEC) throw fieldError('/sendAt', 'Pick a time in the future.', 'send_at_past');
  if (sendAt > at + MAX_AHEAD_SEC) throw fieldError('/sendAt', 'Pick a time within a year.', 'send_at_too_far');
}

const busy = () => problem('conflict', { code: 'sending', detail: "It's being sent right now" });

// Whether a credential limited to channels reaches where the post goes. A message goes to no
// channel, and a comment's thread may be gone: a list fences those out, except one that only follows
// what the agent key's minter sees, which leaves conversations open.
function reaches(ctx: Ctx, row: ScheduledPostRow): boolean {
  const cred = ctx.credential;
  if (!cred?.channelIds) return true;
  const target = destinationTarget(ctx.deps.db, row);
  return target.channelId != null ? cred.channelIds.includes(target.channelId) : row.kind === 'message' && !channelFenced(cred);
}

// The caller's own row, in a place this credential reaches, else 404.
function mine(ctx: Ctx, id: number): ScheduledPostRow {
  const row = getScheduledPost(ctx.deps.db, id);
  if (!row || row.user_id !== ctx.user!.id || !canRead(ctx, row.kind) || !reaches(ctx, row)) throw notFound();
  ctx.authorize({ type: 'scheduled_post', id: row.id, workspaceId: row.workspace_id });
  requireRole(ctx.deps.db, row.workspace_id, ctx.user!.id);
  return row;
}

type Content = {
  kind: ScheduledPostRow['kind']; workspaceId: number; content: string; attachments: unknown[]; parts?: unknown[] | null; poll?: PollInput | null; sendAt: number;
  recipients?: number[] | null; groups?: number[] | null;
};

// What the create routes check about the post itself: something to send, files in this workspace,
// people and groups that exist here. Returns the attachments as the post will carry them (a file's
// name, type and URL filled in), which is how they're stored and shown until it's sent.
function checkContent(ctx: Ctx, c: Content): Record<string, unknown>[] {
  const { db } = ctx.deps;
  if (!c.content.trim() && c.attachments.length === 0 && !c.parts?.length && !c.poll) {
    throw fieldError('/content', 'Write something or attach a file first.', 'empty');
  }
  // A poll's closing time is checked against when the post goes out.
  if (c.poll) checkScheduledPoll(c.poll, c.kind, c.sendAt);
  if (c.kind === 'message') {
    const parsed = attachmentsSchema.safeParse(c.attachments);
    if (!parsed.success) throw fieldError('/attachments', 'A message takes up to 20 attachments, each a file or a named link.');
    const out = normalizeAttachments(db, c.workspaceId, parsed.data) as Record<string, unknown>[];
    if (c.recipients?.length || c.groups?.length) throw fieldError('/recipients', 'A message goes to everyone in the conversation.');
    return out;
  }
  const out = resolveAttachments(db, c.workspaceId, c.attachments as never);
  if (c.recipients?.length) assertWorkspaceMembers(db, c.workspaceId, c.recipients);
  if (c.groups?.length) checkGroups(db, c.workspaceId, c.groups);
  return out;
}

// The destination, checked as the create routes check it. Returns its workspace.
function checkPlace(ctx: Ctx, b: { kind: ScheduledPostRow['kind']; channelId?: number; threadId?: number; conversationId?: number; title?: string }): number {
  const { db } = ctx.deps;
  const userId = ctx.user!.id;
  if (b.kind === 'thread') {
    if (b.channelId == null) throw fieldError('/channelId', 'A thread needs a channel.', 'required');
    if (!b.title) throw fieldError('/title', 'A thread needs a title.', 'required');
    const channel = requireChannel(db, userId, b.channelId);
    if (channel.archived) throw forbidden('This channel is archived');
    return channel.workspace_id;
  }
  if (b.kind === 'comment') {
    if (b.threadId == null) throw fieldError('/threadId', 'A comment needs a thread.', 'required');
    const thread = requireThread(db, userId, b.threadId);
    refuseArchived(db, thread.channel_id);
    return thread.workspace_id;
  }
  if (b.conversationId == null) throw fieldError('/conversationId', 'A message needs a conversation.', 'required');
  return requireConversation(db, userId, b.conversationId).workspace_id;
}

const json = (v: unknown) => (v == null ? null : JSON.stringify(v));

let operations: RouteEntry[] | undefined;

export default function scheduledOperations(): RouteEntry[] {
  return (operations ??= build());
}

function build(): RouteEntry[] {
  const scheduled = scheduledPostSchema();

  const list = defineRoute({
    operationId: 'listScheduledPosts',
    method: 'GET',
    path: '/workspaces/:ws/scheduled-posts',
    summary: 'List your scheduled posts in a workspace, soonest first',
    tags: ['scheduled'],
    mcp: true,
    params: wsParams,
    query: z.object({ limit: z.string().optional(), cursor: z.string().optional() }),
    responses: { 200: listSchema(scheduled) },
    problems: ['not-found'],
    handler: (ctx) => {
      const { db } = ctx.deps;
      const ws = ctx.input.params.ws;
      ctx.authorize({ workspaceId: ws });
      requireRole(db, ws, ctx.user!.id);
      const q = parseQuery(z.object({ limit: limitParam, cursor: cursorParam }), ctx.c.req.query());
      const kinds = (['thread', 'comment', 'message'] as const).filter((k) => canRead(ctx, k) && !(k === 'message' && ctx.credential && channelFenced(ctx.credential)));
      const fence = ctx.credential?.channelIds ?? null;
      const filters = { ws, kinds };
      const after = decodeCursor(q.cursor, filters, ['number', 'number']) as number[] | null;
      const rows = all<ScheduledPostRow>(db,
        `SELECT * FROM scheduled_posts WHERE user_id = ? AND workspace_id = ? AND kind IN (SELECT value FROM json_each(?))
           AND (? IS NULL OR kind = 'message' OR coalesce(channel_id, (SELECT t.channel_id FROM threads t WHERE t.id = thread_id)) IN (SELECT value FROM json_each(?)))
         ${after ? 'AND (send_at > ? OR (send_at = ? AND id > ?))' : ''} ORDER BY send_at, id LIMIT ?`,
        ctx.user!.id, ws, JSON.stringify(kinds), fence ? 1 : null, JSON.stringify(fence ?? []), ...(after ? [after[0]!, after[0]!, after[1]!] : []), q.limit + 1);
      return { body: page(rows, q.limit, (r) => [r.send_at, r.id], filters, scheduledPostJson) };
    },
  });

  const create = defineRoute({
    operationId: 'createScheduledPost',
    method: 'POST',
    path: '/workspaces/:ws/scheduled-posts',
    summary: 'Schedule a thread, comment or message to be posted later',
    tags: ['scheduled'],
    idempotent: true,
    mcp: true,
    params: wsParams,
    body: createBody(),
    responses: { 201: scheduled },
    problems: ['validation', 'not-found', 'forbidden', 'conflict'],
    handler: (ctx) => {
      const { deps, input } = ctx;
      const { db } = deps;
      const b = input.body;
      const ws = input.params.ws;
      const user = ctx.user!;
      requireScope(ctx.credential, writeScope(b.kind));
      requireRole(db, ws, user.id);
      checkSendAt(b.sendAt);
      const placeWs = checkPlace(ctx, b);
      if (placeWs !== ws) throw notFound();
      const place = {
        kind: b.kind,
        channel_id: b.kind === 'thread' ? b.channelId! : null,
        thread_id: b.kind === 'comment' ? b.threadId! : null,
        conversation_id: b.kind === 'message' ? b.conversationId! : null,
      };
      const attachments = checkContent(ctx, { kind: b.kind, workspaceId: ws, content: b.content, attachments: b.attachments, parts: b.parts, poll: b.poll, sendAt: b.sendAt, recipients: b.recipients, groups: b.groups });
      const stamp = authorStamp(ctx.user!, ctx.credential);
      const row = ctx.mutate(destinationTarget(db, { id: 0, workspace_id: ws, ...place }), () => {
        const count = one<{ n: number }>(db, 'SELECT count(*) AS n FROM scheduled_posts WHERE user_id = ? AND workspace_id = ?', user.id, ws)!.n;
        if (count >= MAX_SCHEDULED_PER_PERSON) {
          throw problem('conflict', { code: 'too_many_scheduled', detail: `You can schedule up to ${MAX_SCHEDULED_PER_PERSON} posts` });
        }
        const at = now();
        const message = b.kind === 'message';
        const id = Number(run(db,
          `INSERT INTO scheduled_posts (workspace_id, user_id, kind, channel_id, thread_id, conversation_id, title, content, attachments, recipients, groups,
             notify_audience, parts, poll, send_at, ai, via_client_id, credential_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ws, user.id, b.kind, place.channel_id, place.thread_id, place.conversation_id, b.kind === 'thread' ? b.title! : null, b.content,
          JSON.stringify(attachments), message ? null : json(b.recipients), message ? null : json(b.groups), message ? null : b.notifyAudience ?? null,
          json(b.parts), json(b.poll), b.sendAt, stamp.ai ? 1 : 0, stamp.viaClientId, queuedWith(user, ctx.credential), at, at).lastInsertRowid);
        noteAudit(ctx.requestId, { targetType: 'scheduled_post', targetId: id });
        const row = getScheduledPost(db, id)!;
        emitScheduledUpdated(deps, row);
        return row;
      });
      return { status: 201, body: scheduledPostJson(row) };
    },
  });

  const get = defineRoute({
    operationId: 'getScheduledPost',
    method: 'GET',
    path: '/scheduled-posts/:id',
    summary: 'Read one of your scheduled posts',
    tags: ['scheduled'],
    params: idParams(),
    responses: { 200: scheduled },
    problems: ['not-found'],
    handler: (ctx) => ({ body: scheduledPostJson(mine(ctx, ctx.input.params.id)) }),
  });

  const update = defineRoute({
    operationId: 'updateScheduledPost',
    method: 'PATCH',
    path: '/scheduled-posts/:id',
    summary: 'Change what a scheduled post says, who it notifies, or when it goes',
    tags: ['scheduled'],
    params: idParams(),
    body: patchBody(),
    responses: { 200: scheduled },
    problems: ['validation', 'not-found', 'forbidden', 'conflict'],
    handler: (ctx) => {
      const { deps, input } = ctx;
      const { db } = deps;
      const cur = mine(ctx, input.params.id);
      const b = input.body;
      requireScope(ctx.credential, writeScope(cur.kind));
      if (cur.status === 'sending') throw busy();
      if (b.sendAt !== undefined) checkSendAt(b.sendAt);
      if (b.title !== undefined && cur.kind !== 'thread') throw fieldError('/title', 'Only a thread has a title.');
      // The place must still take the post; the post itself must still be one.
      checkPlace(ctx, { kind: cur.kind, channelId: cur.channel_id ?? undefined, threadId: cur.thread_id ?? undefined, conversationId: cur.conversation_id ?? undefined,
        title: b.title ?? cur.title ?? undefined });
      const next = {
        title: b.title ?? cur.title,
        content: b.content ?? cur.content,
        attachments: b.attachments ?? jsonParse<unknown[]>(cur.attachments, []),
        recipients: b.recipients === undefined ? jsonParse<number[] | null>(cur.recipients, null) : b.recipients,
        groups: b.groups === undefined ? jsonParse<number[] | null>(cur.groups, null) : b.groups,
        notifyAudience: b.notifyAudience === undefined ? cur.notify_audience : b.notifyAudience,
        parts: b.parts === undefined ? jsonParse<unknown[] | null>(cur.parts, null) : b.parts,
        poll: b.poll === undefined ? storedPoll(cur.poll) : b.poll,
        sendAt: b.sendAt ?? cur.send_at,
      };
      // People and groups it was saved with may have gone since; sending drops them (storedAudience).
      const attachments = checkContent(ctx, { kind: cur.kind, workspaceId: cur.workspace_id, ...next, recipients: b.recipients, groups: b.groups });
      // A failed post that's edited is given another go at its (new or old) time, if that's still ahead.
      if (cur.status === 'failed' && b.sendAt === undefined && next.sendAt < now() + MIN_LEAD_SEC) {
        throw fieldError('/sendAt', 'Pick a time in the future.', 'send_at_past');
      }
      const row = ctx.mutate(destinationTarget(db, cur), () => {
        const changed = run(db,
          `UPDATE scheduled_posts SET title = ?, content = ?, attachments = ?, recipients = ?, groups = ?, notify_audience = ?, parts = ?, poll = ?, send_at = ?,
             status = 'scheduled', error_code = NULL, attempts = 0, credential_id = ?, updated_at = ? WHERE id = ? AND status != 'sending'`,
          next.title, next.content, JSON.stringify(attachments), json(next.recipients), json(next.groups), next.notifyAudience, json(next.parts),
          json(next.poll), next.sendAt, queuedWith(ctx.user!, ctx.credential), now(), cur.id).changes;
        if (!Number(changed)) throw busy();
        noteAudit(ctx.requestId, { targetType: 'scheduled_post', targetId: cur.id });
        const row = getScheduledPost(db, cur.id)!;
        emitScheduledUpdated(deps, row);
        return row;
      });
      return { body: scheduledPostJson(row) };
    },
  });

  const remove = defineRoute({
    operationId: 'deleteScheduledPost',
    method: 'DELETE',
    path: '/scheduled-posts/:id',
    summary: "Delete a scheduled post, so it's never sent",
    tags: ['scheduled'],
    mcp: true,
    params: idParams(),
    responses: { 200: z.object({ ok: z.literal(true) }) },
    problems: ['not-found', 'conflict'],
    handler: (ctx) => {
      const { deps } = ctx;
      const cur = mine(ctx, ctx.input.params.id);
      requireScope(ctx.credential, writeScope(cur.kind));
      if (cur.status === 'sending') throw busy();
      ctx.mutate({ type: 'scheduled_post', id: cur.id, workspaceId: cur.workspace_id, channelId: destinationTarget(deps.db, cur).channelId }, () => {
        if (!Number(run(deps.db, "DELETE FROM scheduled_posts WHERE id = ? AND status != 'sending'", cur.id).changes)) throw busy();
        noteAudit(ctx.requestId, { targetType: 'scheduled_post', targetId: cur.id });
        emitScheduledDeleted(deps, cur);
      });
      return { body: { ok: true as const } };
    },
  });

  const sendNow = defineRoute({
    operationId: 'sendScheduledPostNow',
    method: 'POST',
    path: '/scheduled-posts/:id/send',
    summary: 'Post a scheduled post now',
    tags: ['scheduled'],
    params: idParams(),
    responses: {
      200: z.object({
        object: z.literal('scheduled_post_sent'),
        id: z.number().int(),
        sent: z.object({ type: z.enum(['thread', 'comment', 'message']), id: z.number().int() }),
        post: z.looseObject({}),
      }),
    },
    problems: ['not-found', 'conflict', 'forbidden'],
    handler: (ctx) => {
      const { deps } = ctx;
      const { db } = deps;
      const cur = mine(ctx, ctx.input.params.id);
      requireScope(ctx.credential, writeScope(cur.kind));
      if (cur.status === 'sending') throw busy();
      let sent;
      // Only the place refusing the post makes it "Not sent". A credential that may not send it, a
      // policy holding it or anything else leaves it waiting for its time.
      let placing = true;
      try {
        // Sent with the key making this call, whichever one scheduled it.
        const user = checkDestination(deps, { ...cur, credential_id: queuedWith(ctx.user!, ctx.credential) });
        placing = false;
        sent = ctx.mutate(destinationTarget(db, cur), () => {
          const row = getScheduledPost(db, cur.id);
          if (!row) throw notFound();
          if (row.status === 'sending') throw busy();
          placing = true;
          const out = postScheduled(deps, row, user);
          placing = false;
          noteAudit(ctx.requestId, { targetType: out.type, targetId: out.id });
          return out;
        });
      } catch (err) {
        const code = placing ? failureOf(err) : null;
        // Gone means it was sent (or deleted) meanwhile: that 404 stands, as does any unknown error.
        if (!code || !getScheduledPost(db, cur.id)) throw err;
        markFailed(deps, cur.id, code);
        throw problem('conflict', { code: 'not_sent', detail: failureMessage(code, cur.kind), extra: { reason: code } });
      }
      const post = sent.type === 'thread'
        ? threadObject(db, getThread(db, sent.id)!, ctx.user!.id)
        : sent.type === 'comment'
          ? { object: 'comment', ...commentJson(db, one<CommentRow>(db, 'SELECT * FROM comments WHERE id = ?', sent.id)!, ctx.user!.id) }
          : { object: 'message', ...loadMessageJson(db, one<MessageRow>(db, 'SELECT * FROM conversation_messages WHERE id = ?', sent.id)!) };
      return { body: { object: 'scheduled_post_sent' as const, id: cur.id, sent, post } };
    },
  });

  return [list, create, get, update, remove, sendNow];
}
