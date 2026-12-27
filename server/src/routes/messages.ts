import { z } from 'zod';
import { writeAuthorStamp } from '../services/agents.ts';
import { cursorParam, decodeCursor, isLegacy, legacyForPlainSessions, limitParam, listSchema, page, parseQuery } from '../api/lists.ts';
import { defineRoute, type HandlerContext } from '../api/registry.ts';
import { all, jsonParse, now, one, run, tx } from '../db/db.ts';
import { unlinkFiles } from '../services/files.ts';
import { badRequest, forbidden, notFound } from '../errors.ts';
import { ok } from '../http.ts';
import { canSeeConversation, isAdmin } from '../permissions.ts';
import { reactionsFor } from './reactions.ts';
import {
  attachmentsSchema,
  authorStamp,
  loadMessageJson,
  MAX_CONTENT,
  messageJson,
  normalizeAttachments,
  postMessage,
  queueMessagePreview,
  replaceMessageFiles,
  requireConversation,
  type MessageRow,
} from '../services/conversations.ts';
import { indexMessage, unindex } from '../services/search-index.ts';
import { requireFreshPosition } from '../api/positions.ts';
import { indexEpoch } from '../sync/twist/history-store.ts';
import { enqueueTwist } from '../sync/twist/outbox.ts';
import { isNativeSystemMessage } from '../services/system-messages.ts';
import { loadConversation, tagged, withConversationChecks } from './conversations.ts';
import { authorParts, partSchema, partsSchema } from '../services/parts.ts';
import { changePostPreview, linkPreviewSchema } from '../services/link-preview.ts';
import { noteAudit } from '../api/audit.ts';
import { deletePollsFor, keepPollOnEdit, withoutPollParts } from '../services/polls.ts';
import { pollInputSchema } from '../services/poll-input.ts';
import { deleteFollowUpsOf, followUpsForTargets } from '../services/follow-ups.ts';
import { followUpSchema } from './follow-up-schema.ts';

type Ctx = HandlerContext<any, any, any>;

const id = z.coerce.number().int().positive();
const convParams = z.object({ id });

export const messageSchema = z.looseObject({
  object: z.literal('message').optional(),
  id: z.number(),
  conversationId: z.number().optional(),
  workspaceId: z.number().optional(),
  creator: z.number().nullable().optional(),
  content: z.string().optional(),
  postedAt: z.number().optional(),
  objIndex: z.number(),
  deleted: z.boolean(),
  linkPreview: linkPreviewSchema().optional(),
  parts: z.array(partSchema).optional(),
  followUps: z.array(followUpSchema()).optional(),
});
const messageBody = z.object({ message: messageSchema });

const qInt = (v: string | undefined) => {
  if (v === undefined || v === '') return null;
  const n = Number(v);
  if (!Number.isInteger(n)) throw badRequest('Expected an integer', 'validation_error');
  return n;
};

const listQuery = z.object({
  afterObjIndex: z.coerce.number().int().optional(),
  beforeObjIndex: z.coerce.number().int().optional(),
  includeDeleted: z.enum(['0', '1']).default('0'),
  order: z.enum(['asc', 'desc']).optional(),
  limit: limitParam,
  cursor: cursorParam,
});

const listMessages = defineRoute({
  operationId: 'listMessages',
  method: 'GET',
  path: '/conversations/:id/messages',
  summary: 'List the messages in a conversation, newest first unless reading forward',
  tags: ['messages'],
  scopes: ['messages:read'],
  params: convParams,
  query: z.looseObject({
    afterObjIndex: z.string().optional(), beforeObjIndex: z.string().optional(), includeDeleted: z.string().optional(),
    order: z.string().optional(), limit: z.string().optional(), cursor: z.string().optional(),
  }),
  responses: { 200: z.union([listSchema(messageSchema), z.object({ messages: z.array(messageSchema) })]) },
  mcp: true,
  handler: (ctx) => {
    const { db } = ctx.deps;
    const conv = loadConversation(ctx, ctx.input.params.id);
    const chat = { kind: 'message', ws: conv.workspace_id, id: conv.id } as const;
    const json = (rows: MessageRow[]) => {
      const live = rows.filter((m) => !m.deleted).map((m) => m.id);
      const reactions = reactionsFor(db, 'message', live);
      const followUps = followUpsForTargets(db, 'message', live);
      return (m: MessageRow) => tagged(ctx, 'message', m.deleted ? { id: m.id, objIndex: m.obj_index, deleted: true }
        : messageJson(m, reactions.get(m.id), ctx.deps.db, ctx.user!.id, followUps.get(m.id) ?? []));
    };
    if (isLegacy(ctx)) {
      const c = ctx.c;
      const after = qInt(c.req.query('afterObjIndex'));
      const before = qInt(c.req.query('beforeObjIndex'));
      requireFreshPosition(ctx, db, chat, after, 'afterObjIndex');
      const limit = Math.min(Math.max(qInt(c.req.query('limit')) ?? 100, 1), 200);
      const gone = c.req.query('includeDeleted') === '1' ? '' : 'deleted = 0 AND ';
      const rows = after !== null
        ? all<MessageRow>(db,
          `SELECT * FROM conversation_messages WHERE conversation_id = ? AND ${gone}obj_index > ? AND (? IS NULL OR obj_index < ?) ORDER BY obj_index LIMIT ?`,
          conv.id, after, before, before, limit)
        : all<MessageRow>(db,
          `SELECT * FROM conversation_messages WHERE conversation_id = ? AND ${gone}(? IS NULL OR obj_index < ?) ORDER BY obj_index DESC LIMIT ?`,
          conv.id, before, before, limit).reverse();
      return { body: { messages: rows.map(json(rows)) } };
    }
    const q = parseQuery(listQuery, ctx.c.req.query());
    const order = q.order ?? (q.afterObjIndex !== undefined ? 'asc' : 'desc');
    const filters = { after: q.afterObjIndex, before: q.beforeObjIndex, includeDeleted: q.includeDeleted, order, ...indexEpoch(db, conv.workspace_id, 'message', conv.id) };
    const start = decodeCursor(q.cursor, filters, ['number']);
    if (!start) requireFreshPosition(ctx, db, chat, q.afterObjIndex, 'afterObjIndex');
    const where = ['conversation_id = ?'];
    const params: number[] = [conv.id];
    if (q.includeDeleted !== '1') where.push('deleted = 0');
    if (q.afterObjIndex !== undefined) (where.push('obj_index > ?'), params.push(q.afterObjIndex));
    if (q.beforeObjIndex !== undefined) (where.push('obj_index < ?'), params.push(q.beforeObjIndex));
    if (start) (where.push(order === 'asc' ? 'obj_index > ?' : 'obj_index < ?'), params.push(start[0] as number));
    const rows = all<MessageRow>(db,
      `SELECT * FROM conversation_messages WHERE ${where.join(' AND ')} ORDER BY obj_index ${order === 'asc' ? 'ASC' : 'DESC'} LIMIT ?`,
      ...params, q.limit + 1);
    return { body: page(rows, q.limit, (m) => [m.obj_index], filters, json(rows)) };
  },
});

const createMessage = defineRoute({
  operationId: 'createMessage',
  method: 'POST',
  path: '/conversations/:id/messages',
  summary: 'Post a message in a conversation',
  tags: ['messages'],
  scopes: ['messages:write'],
  params: convParams,
  body: z.object({
    content: z.string().max(MAX_CONTENT).default(''),
    attachments: attachmentsSchema.default([]),
    parts: partsSchema.optional(),
    poll: pollInputSchema().optional(),
  }),
  responses: { 201: messageBody },
  mcp: true,
  handler: (ctx) => {
    const { deps, user, input } = ctx;
    const conv = requireConversation(deps.db, user!.id, input.params.id);
    if (!input.body.content.trim() && input.body.attachments.length === 0 && !input.body.parts && !input.body.poll) throw badRequest('Message is empty', 'validation_error');
    const attachments = normalizeAttachments(deps.db, conv.workspace_id, input.body.attachments);
    const row = ctx.mutate({ type: 'conversation', id: conv.id, workspaceId: conv.workspace_id, conversationId: conv.id }, () => {
      const row = postMessage(deps, {
        conversationId: conv.id, creator: user!.id, content: input.body.content, attachments, markReadFor: user!.id, stamp: authorStamp(user!, ctx.credential),
        parts: input.body.parts, poll: input.body.poll,
      });
      return row;
    });
    return { status: 201, body: { message: tagged(ctx, 'message', loadMessageJson(deps.db, row)) } };
  },
});

const loadMessage = (ctx: Ctx, messageId: number) => {
  const m = one<MessageRow>(ctx.deps.db, 'SELECT * FROM conversation_messages WHERE id = ?', messageId);
  if (!m || !canSeeConversation(ctx.deps.db, ctx.user!.id, m.conversation_id)) throw notFound('Message not found');
  return m;
};
const messageTarget = (m: MessageRow) => ({ type: 'message', id: m.id, workspaceId: m.workspace_id, conversationId: m.conversation_id });

const updateMessage = defineRoute({
  operationId: 'updateMessage',
  versioned: 'conversation_messages',
  method: 'PATCH',
  path: '/messages/:id',
  summary: 'Edit a message',
  tags: ['messages'],
  mcp: true,
  scopes: ['messages:write'],
  params: z.object({ id }),
  body: z.object({
    content: z.string().max(MAX_CONTENT).optional(),
    attachments: attachmentsSchema.optional(),
    parts: partsSchema.optional(),
  }),
  responses: { 200: messageBody },
  handler: (ctx) => {
    const { deps, user, input } = ctx;
    const { db } = deps;
    const m = loadMessage(ctx, input.params.id);
    if (m.deleted) throw notFound('Message not found');
    if (m.creator !== user!.id || isNativeSystemMessage(m.system_message)) throw forbidden('Only the author can edit a message');
    const edit = withoutPollParts(input.body.parts);
    const withParts = edit?.length ? authorParts(db, user!.id, input.body.content ?? '', edit) : null;
    // A message's poll stays whatever the edit says.
    const kept = keepPollOnEdit(m.parts, { content: input.body.content, parts: withParts ? JSON.parse(withParts.parts!) : undefined });
    const content = kept?.content ?? withParts?.content ?? input.body.content ?? m.content;
    const attachments = input.body.attachments ? normalizeAttachments(db, m.workspace_id, input.body.attachments) : jsonParse<object[]>(m.attachments, []);
    if (!content.trim() && attachments.length === 0) throw badRequest('Message is empty', 'validation_error');
    const json = ctx.mutate(messageTarget(m), () => {
      tx(db, () => {
        run(db, 'UPDATE conversation_messages SET content = ?, attachments = ?, parts = coalesce(?, parts), last_edited_at = ? WHERE id = ?',
          content, JSON.stringify(attachments), kept?.parts ?? withParts?.parts ?? null, now(), m.id);
        if (input.body.attachments) replaceMessageFiles(db, m.id, jsonParse<object[]>(m.attachments, []), attachments, user!.id);
        writeAuthorStamp(db, 'conversation_messages', m.id, authorStamp(user!, ctx.credential));
        enqueueTwist(db, m.workspace_id, { kind: 'message', localId: m.id, op: 'update', userId: user!.id });
      });
      const row = one<MessageRow>(db, 'SELECT * FROM conversation_messages WHERE id = ?', m.id)!;
      indexMessage(db, row);
      const json = loadMessageJson(db, row);
      deps.events.toConversation(m.conversation_id, 'message.updated', json);
      queueMessagePreview(deps, m.id);
      return json;
    });
    return { body: { message: tagged(ctx, 'message', json) } };
  },
});

const deleteMessage = defineRoute({
  operationId: 'deleteMessage',
  versioned: 'conversation_messages',
  method: 'DELETE',
  path: '/messages/:id',
  summary: 'Delete a message',
  tags: ['messages'],
  mcp: true,
  scopes: ['messages:write'],
  params: z.object({ id }),
  responses: { 200: z.object({ ok: z.literal(true) }) },
  handler: (ctx) => {
    const { deps, user } = ctx;
    const { db } = deps;
    const m = loadMessage(ctx, ctx.input.params.id);
    if (m.deleted) throw notFound('Message not found');
    if (m.creator !== user!.id && !isAdmin(db, m.workspace_id, user!.id)) throw forbidden('Only the author or an admin can delete a message');
    ctx.mutate(messageTarget(m), () => {
      run(db, "UPDATE conversation_messages SET deleted = 1, content = '', attachments = '[]' WHERE id = ?", m.id);
      deletePollsFor(db, 'message', m.id);
      deleteFollowUpsOf(deps, 'message', m.id);
      unlinkFiles(db, 'message', m.id);
      enqueueTwist(db, m.workspace_id, { kind: 'message', localId: m.id, op: 'delete', userId: user!.id });
      run(db, "DELETE FROM reactions WHERE target_type = 'message' AND target_id = ?", m.id);
      unindex(db, 'message', m.id);
      deps.events.toConversation(m.conversation_id, 'message.deleted', { id: m.id, conversationId: m.conversation_id });
    });
    return { body: ok };
  },
});

// Removing a link preview hides it for everyone; restoring brings it back from the cache.
const messagePreviewRoutes = (['DELETE', 'POST'] as const).map((method) => defineRoute({
  operationId: method === 'DELETE' ? 'removeMessageLinkPreview' : 'restoreMessageLinkPreview',
  method,
  path: '/messages/:id/link-preview',
  summary: method === 'DELETE' ? "Remove a message's link preview for everyone" : "Bring back a message's removed link preview",
  tags: ['messages'],
  scopes: ['messages:write'],
  params: z.object({ id }),
  responses: { 200: messageBody },
  handler: (ctx) => {
    const { deps, user } = ctx;
    const { db } = deps;
    const m = loadMessage(ctx, ctx.input.params.id);
    if (m.deleted) throw notFound('Message not found');
    if (m.creator !== user!.id && !isAdmin(db, m.workspace_id, user!.id)) throw forbidden('Only the author or an admin can change this link preview');
    const json = ctx.mutate(messageTarget(m), () => {
      changePostPreview(db, 'message', m.id, method === 'DELETE' ? 'remove' : 'restore');
      if (m.creator !== user!.id) noteAudit(ctx.requestId, { detail: { author: m.creator } });
      const row = one<MessageRow>(db, 'SELECT * FROM conversation_messages WHERE id = ?', m.id)!;
      const json = loadMessageJson(db, row);
      deps.events.toConversation(m.conversation_id, 'message.updated', json);
      return json;
    });
    return { body: { message: tagged(ctx, 'message', json) } };
  },
}));

export default withConversationChecks(legacyForPlainSessions([listMessages, createMessage, updateMessage, deleteMessage, ...messagePreviewRoutes]));
