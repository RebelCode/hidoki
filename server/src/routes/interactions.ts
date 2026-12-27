import { z } from 'zod';
import { noteAudit } from '../api/audit.ts';
import type { Operation, Target } from '../api/boundary.ts';
import { problem } from '../api/problems.ts';
import { defineRoute, type HandlerContext, type RouteEntry } from '../api/registry.ts';
import { now, one, run, type DB } from '../db/db.ts';
import type { Deps } from '../http.ts';
import { canSeeConversation, canSeeThread } from '../permissions.ts';
import { matchingPolicy } from '../services/approvals.ts';
import { loadMessageJson, type MessageRow } from '../services/conversations.ts';
import { authorParts, interactiveElements, partsFallback, partsSchema, readParts } from '../services/parts.ts';
import { keepPollOnEdit } from '../services/polls.ts';
import { indexComment, indexMessage, reindexThread } from '../services/search-index.ts';
import { enqueueTwist } from '../sync/twist/outbox.ts';
import { publishComment, type CommentRow } from './comments.ts';
import { credentialSeesChannel, idParams, publishThread, requireThread, type ThreadRow } from './threads.ts';

// API-SPEC 3.12 interactions: a person presses a button or picks an option on an agent's post.
// The click is bound to the post version it was made on, and only the post's author hears of it.

type TargetType = 'thread' | 'comment' | 'message';

type InteractionRow = {
  id: number; workspace_id: number; target_type: TargetType; target_id: number; target_version: number; action_id: string;
  value: string | null; user_id: number; agent_user_id: number; status: 'pending' | 'done' | 'error'; message: string | null;
  created_at: number; responded_at: number | null;
};

type Post = { creator: number | null; parts: string | null; version: number; content: string; target: Target; threadId: number | null; conversationId: number | null };

type Ctx = HandlerContext<any, any, any>;

// The post as the caller sees it; 404 when it's gone, hidden or outside the credential's reach.
function loadPost(ctx: Ctx, type: TargetType, id: number): Post {
  const { db } = ctx.deps;
  const userId = ctx.user!.id;
  if (type === 'message') {
    const m = one<MessageRow & { parts: string | null; version: number }>(db, 'SELECT * FROM conversation_messages WHERE id = ?', id);
    if (!m || m.deleted || !canSeeConversation(db, userId, m.conversation_id)) throw problem('not-found');
    return {
      creator: m.creator, parts: m.parts, version: m.version, content: m.content, threadId: null, conversationId: m.conversation_id,
      target: { type: 'message', id: m.id, workspaceId: m.workspace_id, conversationId: m.conversation_id },
    };
  }
  const row = type === 'thread'
    ? one<ThreadRow & { parts: string | null; version: number }>(db, 'SELECT * FROM threads WHERE id = ?', id)
    : one<CommentRow & { parts: string | null; version: number }>(db, 'SELECT * FROM comments WHERE id = ?', id);
  if (!row || row.deleted) throw problem('not-found');
  const threadId = type === 'thread' ? row.id : (row as CommentRow).thread_id;
  const thread = requireThread(db, userId, threadId);
  if (!credentialSeesChannel(ctx.credential, thread.workspace_id, thread.channel_id)) throw problem('not-found');
  return {
    creator: row.creator, parts: row.parts, version: row.version, content: row.content, threadId, conversationId: null,
    target: { type, id: row.id, workspaceId: thread.workspace_id, channelId: thread.channel_id },
  };
}

function interactionJson(r: InteractionRow, post: Pick<Post, 'threadId' | 'conversationId' | 'target'>) {
  return {
    object: 'interaction' as const,
    id: r.id,
    workspaceId: r.workspace_id,
    targetType: r.target_type,
    targetId: r.target_id,
    targetVersion: r.target_version,
    actionId: r.action_id,
    value: r.value,
    userId: r.user_id,
    agentId: r.agent_user_id,
    status: r.status,
    message: r.message,
    createdAt: r.created_at,
    respondedAt: r.responded_at,
    threadId: post.threadId,
    channelId: post.target.channelId ?? null,
    conversationId: post.conversationId,
  };
}

const getInteraction = (db: DB, id: number) => one<InteractionRow>(db, 'SELECT * FROM interactions WHERE id = ?', id);

// Who hears about a change to an interaction: the person who clicked and the post's author.
const emit = (deps: Deps, type: string, r: InteractionRow, json: ReturnType<typeof interactionJson>, users: number[]) =>
  deps.events.toUsers(users, type, r.workspace_id, json);

// Replaces the post's parts. Content follows the parts only when it was their fallback, so text
// the author wrote by hand survives. The post's poll stays, as it does on any other edit.
function replaceParts(deps: Deps, type: TargetType, id: number, post: Post, parts: z.output<typeof partsSchema>, authorId: number) {
  const { db } = deps;
  const old = readParts(post.parts);
  const followed = !!old && post.content === partsFallback(old);
  const given = authorParts(db, authorId, followed ? '' : post.content, parts);
  const kept = keepPollOnEdit(post.parts, { content: followed ? undefined : post.content, parts: readParts(given.parts) ?? [] });
  const resolved = { content: kept?.content ?? given.content, parts: kept?.parts ?? given.parts };
  const table = type === 'thread' ? 'threads' : type === 'comment' ? 'comments' : 'conversation_messages';
  run(db, `UPDATE ${table} SET parts = ?, content = ?, last_edited_at = ? WHERE id = ?`, resolved.parts, resolved.content, now(), id);
  const workspaceId = post.target.workspaceId!;
  if (type === 'thread') {
    reindexThread(db, id);
    publishThread(deps, id, 'thread.updated');
  } else if (type === 'comment') {
    const row = one<CommentRow>(db, 'SELECT * FROM comments WHERE id = ?', id)!;
    indexComment(db, row);
    publishComment(deps, 'comment.updated', row);
    publishThread(deps, row.thread_id, 'thread.updated');
  } else {
    const row = one<MessageRow>(db, 'SELECT * FROM conversation_messages WHERE id = ?', id)!;
    indexMessage(db, row);
    deps.events.toConversation(row.conversation_id, 'message.updated', loadMessageJson(db, row));
  }
  if (resolved.content !== post.content) enqueueTwist(db, workspaceId, { kind: type, localId: id, op: 'update', userId: authorId });
}

// Replacing a post's parts edits the post, so it's authorized as that edit: the edit's write scope
// and the place's post policy. A delete policy holds it too, or an agent could blank a post it may
// not delete.
const EDIT_OF: Record<TargetType, { update: string; remove: string; scope: string }> = {
  thread: { update: 'updateThread', remove: 'deleteThread', scope: 'threads:write' },
  comment: { update: 'updateComment', remove: 'deleteComment', scope: 'threads:write' },
  message: { update: 'updateMessage', remove: 'deleteMessage', scope: 'messages:write' },
};

function authorizeEdit(ctx: Ctx, type: TargetType, post: Post) {
  const credential = ctx.credential!;
  const edit = EDIT_OF[type];
  const operation: Operation = { operationId: edit.update, method: 'PATCH', scopes: [edit.scope], sessionOnly: false, mutating: true };
  const decision = ctx.deps.boundary.authorize(operation, post.target, credential, ctx.delegation);
  if (decision.outcome === 'deny') throw decision.problem;
  if (decision.outcome === 'needs-approval' || matchingPolicy(ctx.deps.db, credential, post.target, edit.remove)) {
    throw problem('forbidden', {
      code: 'approval_required',
      detail: 'An approval policy covers this post; answer without parts, or edit the post so the change goes through approval',
    });
  }
}

const interactionSchema = z.object({
  object: z.literal('interaction'), id: z.number().int(), workspaceId: z.number().int(), targetType: z.enum(['thread', 'comment', 'message']),
  targetId: z.number().int(), targetVersion: z.number().int(), actionId: z.string(), value: z.string().nullable(), userId: z.number().int(),
  agentId: z.number().int(), status: z.enum(['pending', 'done', 'error']), message: z.string().nullable(), createdAt: z.number().int(),
  respondedAt: z.number().int().nullable(), threadId: z.number().int().nullable(), channelId: z.number().int().nullable(),
  conversationId: z.number().int().nullable(),
}).meta({ id: 'Interaction' });

const stale = (detail: string) => problem('conflict', { code: 'stale_interaction', detail, legacy: { status: 409, code: 'stale_interaction', message: detail } });

const create = defineRoute({
  operationId: 'createInteraction',
  method: 'POST',
  path: '/interactions',
  summary: "Press a button or pick an option on an agent's post",
  tags: ['interactions'],
  sessionOnly: true,
  peopleOnly: true,
  stability: 'beta',
  problems: ['not-found', 'conflict', 'validation'],
  body: z.object({
    targetType: z.enum(['thread', 'comment', 'message']),
    targetId: z.number().int().positive(),
    targetVersion: z.number().int().positive(),
    actionId: z.string().min(1).max(64),
    value: z.string().max(2000).optional(),
  }),
  responses: { 202: interactionSchema },
  handler: (ctx) => {
    const { deps, input } = ctx;
    const { db } = deps;
    const b = input.body;
    const user = ctx.user!;
    const row = ctx.mutate(loadPost(ctx, b.targetType, b.targetId).target, () => {
      const post = loadPost(ctx, b.targetType, b.targetId);
      if (post.creator == null || post.creator === user.id) throw problem('not-found');
      if (post.version !== b.targetVersion) throw stale('This post changed since you loaded it');
      // An author that lost access to the place doesn't learn who clicked there.
      const authorSees = post.conversationId != null ? canSeeConversation(db, post.creator, post.conversationId) : canSeeThread(db, post.creator, post.threadId!);
      if (!authorSees) throw stale("This post's author can no longer see it");
      const element = interactiveElements(readParts(post.parts)).get(b.actionId);
      if (!element) throw stale('This post no longer has that action');
      const value = element.kind === 'button' ? element.value : b.value;
      if (element.kind === 'button' && b.value !== undefined && b.value !== element.value) throw stale("That button's value changed");
      if (element.kind === 'select' && (value === undefined || !element.values.includes(value))) throw stale('That option is no longer offered');
      const t = now();
      const res = run(db, `INSERT INTO interactions (workspace_id, target_type, target_id, target_version, action_id, value, user_id, agent_user_id, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, post.target.workspaceId!, b.targetType, b.targetId, b.targetVersion, b.actionId, value ?? null, user.id, post.creator, t);
      const r = getInteraction(db, Number(res.lastInsertRowid))!;
      emit(deps, 'interaction.created', r, interactionJson(r, post), [post.creator]);
      noteAudit(ctx.requestId, { targetType: 'interaction', targetId: r.id });
      return { r, post };
    });
    return { status: 202, body: interactionJson(row.r, row.post) };
  },
});

const get = defineRoute({
  operationId: 'getInteraction',
  method: 'GET',
  path: '/interactions/:id',
  summary: 'Read an interaction',
  tags: ['interactions'],
  stability: 'beta',
  params: idParams(),
  responses: { 200: interactionSchema },
  handler: (ctx) => {
    const r = getInteraction(ctx.deps.db, ctx.input.params.id);
    if (!r || (r.user_id !== ctx.user!.id && r.agent_user_id !== ctx.user!.id)) throw problem('not-found');
    const post = loadPost(ctx, r.target_type, r.target_id);
    ctx.authorize(post.target);
    return { body: interactionJson(r, post) };
  },
});

const respond = defineRoute({
  operationId: 'respondToInteraction',
  method: 'POST',
  path: '/interactions/:id/respond',
  summary: 'Answer a click on your post, optionally replacing its parts',
  tags: ['interactions'],
  scopes: ['interactions:write'],
  idempotent: true,
  mcp: true,
  stability: 'beta',
  params: idParams(),
  problems: ['not-found', 'conflict', 'validation'],
  body: z.object({
    status: z.enum(['done', 'error']),
    message: z.string().trim().max(500).optional(),
    parts: partsSchema.optional(),
  }),
  responses: { 200: interactionSchema },
  handler: (ctx) => {
    const { deps, input } = ctx;
    const { db } = deps;
    const user = ctx.user!;
    const found = getInteraction(db, input.params.id);
    if (!found || found.agent_user_id !== user.id) throw problem('not-found');
    if (input.body.parts) authorizeEdit(ctx, found.target_type, loadPost(ctx, found.target_type, found.target_id));
    const out = ctx.mutate(loadPost(ctx, found.target_type, found.target_id).target, () => {
      const r = getInteraction(db, found.id)!;
      if (r.status !== 'pending') throw problem('conflict', { code: 'already_answered', detail: 'This interaction already has a response' });
      const post = loadPost(ctx, r.target_type, r.target_id);
      if (input.body.parts) replaceParts(deps, r.target_type, r.target_id, post, input.body.parts, user.id);
      run(db, 'UPDATE interactions SET status = ?, message = ?, responded_at = ? WHERE id = ?', input.body.status, input.body.message ?? null, now(), r.id);
      const fresh = getInteraction(db, r.id)!;
      const json = interactionJson(fresh, post);
      emit(deps, 'interaction.updated', fresh, json, [fresh.user_id, fresh.agent_user_id]);
      noteAudit(ctx.requestId, { targetType: 'interaction', targetId: r.id });
      return json;
    });
    return { body: out };
  },
});

export default [create, get, respond] as RouteEntry[];
