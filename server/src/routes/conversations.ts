import { z } from 'zod';
import { noteAudit } from '../api/audit.ts';
import { requireFreshPosition } from '../api/positions.ts';
import { problem } from '../api/problems.ts';
import { cursorParam, decodeCursor, isLegacy, legacyForPlainSessions, legacyTime, limitParam, listSchema, page, parseQuery, timeParam } from '../api/lists.ts';
import { defineRoute, type HandlerContext, type RouteEntry } from '../api/registry.ts';
import { channelFenced, hasScope } from '../auth/credentials.ts';
import { all, nextId, now, one, run, tx, type DB } from '../db/db.ts';
import { badRequest, forbidden, notFound } from '../errors.ts';
import { blockers } from '../services/blocks.ts';
import { ok } from '../http.ts';
import { isAdmin, requireRole, visibleUserIdsForConversation } from '../permissions.ts';
import {
  attachmentsSchema,
  authorStamp,
  conversationJson,
  conversationTranscript,
  emptyDuplicateSql,
  hasPostsSql,
  installConversationChecks,
  MAX_CONTENT,
  normalizeAttachments,
  postMessage,
  publishConversation,
  requireConversation,
  type ConversationRow,
  CONVERSATION_KINDS,
  conversationKindSql,
  type ConversationKind,
} from '../services/conversations.ts';
import { inviteNeedsApproval, invitePolicy, matchingPolicy } from '../services/approvals.ts';
import { inChunks } from '../services/bulk.ts';
import { publishUnread } from '../services/notify.ts';
import { postConversationSystemMessage, userName } from '../services/system-messages.ts';
import { enqueueTwist } from '../sync/twist/outbox.ts';
import { assertWorkspaceMembers } from './groups.ts';

const memberIds = z.array(z.number().int().positive()).max(200);
const id = z.coerce.number().int().positive();
const wsParams = z.object({ ws: id });
const convParams = z.object({ id });

// Integration bots only join 1-to-1 conversations. Agents are bot users too, but they're first-class members
// that approval policies already govern in groups, so the rule leaves them alone.
function assertNoBotInGroup(db: DB, memberIds: number[]): void {
  if (memberIds.length <= 2) return;
  const hasBot = one(db, "SELECT 1 FROM users WHERE kind = 'integration' AND id IN (SELECT value FROM json_each(?))", JSON.stringify(memberIds));
  if (hasBot) throw badRequest('Bots can only be in conversations with one other person', 'invalid_user');
}

export const conversationSchema = z.looseObject({
  object: z.literal('conversation').optional(),
  id: z.number(),
  workspaceId: z.number(),
  title: z.string().nullable(),
  userIds: z.array(z.number()),
  kind: z.enum(CONVERSATION_KINDS),
  lastActiveAt: z.number(),
  lastObjIndex: z.number(),
  lastReadObjIndex: z.number(),
  unread: z.boolean(),
  archived: z.boolean(),
  mutedUntil: z.number().nullable(),
});
const conversationBody = z.object({ conversation: conversationSchema });
const okBody = z.object({ ok: z.literal(true) });

type Ctx = HandlerContext<any, any, any>;

// The new version names each object's type; legacy keeps today's bytes.
export const tagged = <T extends object>(ctx: Ctx, object: string, json: T) => (isLegacy(ctx) ? json : { object, ...json });

const target = (conv: ConversationRow) => ({ type: 'conversation', id: conv.id, workspaceId: conv.workspace_id, conversationId: conv.id });

// Loads a conversation the caller is in, then checks the credential may reach it (scopes are
// checked before the handler; the channel list and workspace binding here).
export function loadConversation(ctx: Ctx, conversationId: number): ConversationRow {
  const conv = requireConversation(ctx.deps.db, ctx.user!.id, conversationId);
  ctx.authorize(target(conv));
  return conv;
}

export const withConversationChecks = (entries: RouteEntry[]): RouteEntry[] =>
  entries.map((e) => ({ ...e, handler: (deps) => (installConversationChecks(deps.boundary), e.handler(deps)) }));

const reload = (ctx: Ctx, id: number) => one<ConversationRow>(ctx.deps.db, 'SELECT * FROM conversations WHERE id = ?', id)!;
const convJson = (ctx: Ctx, conv: ConversationRow) => tagged(ctx, 'conversation', conversationJson(ctx.deps.db, conv, ctx.user!.id));

// ?kind= takes a comma list such as "direct,self". The result is sorted and de-duplicated so the
// same set always hashes to the same cursor filter.
function parseKinds(raw: string): ConversationKind[] | null {
  const parts = raw.split(',').map((p) => p.trim()).filter(Boolean);
  if (!parts.length || parts.some((p) => !(CONVERSATION_KINDS as readonly string[]).includes(p))) return null;
  return [...new Set(parts as ConversationKind[])].sort();
}
const KINDS_HINT = 'Use a comma list of direct, group and self';
const kindParam = z.string().max(100).transform((v, ctx) => {
  const kinds = parseKinds(v);
  if (!kinds) {
    ctx.addIssue({ code: 'custom', message: KINDS_HINT });
    return z.NEVER;
  }
  return kinds;
});
function legacyKinds(raw: string | undefined): ConversationKind[] | undefined {
  if (raw === undefined || raw === '') return undefined;
  const kinds = parseKinds(raw);
  if (!kinds) throw badRequest(`kind: ${KINDS_HINT}`);
  return kinds;
}

const listQuery = z.object({
  kind: kindParam.optional(),
  archived: z.enum(['0', '1', 'all']).default('0'),
  unreadOnly: z.enum(['0', '1']).optional(),
  since: timeParam.optional(),
  until: timeParam.optional(),
  limit: limitParam,
  cursor: cursorParam,
});

const listConversations = defineRoute({
  operationId: 'listConversations',
  method: 'GET',
  path: '/workspaces/:ws/conversations',
  summary: "List the caller's conversations, read or unread, most recently active first. Filter by kind: direct (two people), group (three or more) or self (a note to yourself)",
  tags: ['conversations'],
  scopes: ['messages:read'],
  params: wsParams,
  query: z.looseObject({
    archived: z.string().optional(), unreadOnly: z.string().optional(), since: z.string().optional(), until: z.string().optional(),
    limit: z.string().optional(), cursor: z.string().optional(),
    kind: z.string().optional().describe('Comma list of direct, group and self, for example direct,self'),
  }),
  responses: { 200: z.union([listSchema(conversationSchema), z.object({ conversations: z.array(conversationSchema) })]) },
  mcp: true,
  handler: (ctx) => {
    const { db } = ctx.deps;
    const user = ctx.user!;
    const wsId = ctx.input.params.ws;
    ctx.authorize({ workspaceId: wsId });
    requireRole(db, wsId, user.id);
    const legacy = isLegacy(ctx);
    const q = legacy ? null : parseQuery(listQuery, ctx.c.req.query());
    const archived = q?.archived ?? ctx.c.req.query('archived') ?? '0';
    const where = ['c.workspace_id = ?'];
    const params: (number | string)[] = [user.id, wsId];
    if (archived === '1') where.push('cu.archived = 1');
    else if (archived !== 'all') where.push('cu.archived = 0');
    const unreadOnly = (q ? q.unreadOnly : ctx.c.req.query('unreadOnly')) === '1';
    if (unreadOnly) where.push('cu.last_read_obj_index < c.last_obj_index');
    const since = q ? q.since : legacyTime(ctx.c.req.query('since'), 'since');
    const until = q ? q.until : legacyTime(ctx.c.req.query('until'), 'until');
    if (since !== undefined) (where.push('c.last_active_at >= ?'), params.push(since));
    if (until !== undefined) (where.push('c.last_active_at < ?'), params.push(until));
    const kinds = q ? q.kind : legacyKinds(ctx.c.req.query('kind'));
    if (kinds) (where.push(`(${conversationKindSql}) IN (SELECT value FROM json_each(?))`), params.push(JSON.stringify(kinds)));
    // A channel-limited credential reaches no conversation.
    if (ctx.credential && channelFenced(ctx.credential)) where.push('0');
    where.push(`NOT ${emptyDuplicateSql}`);
    const filters = { archived, unreadOnly, since, until, kind: kinds?.join(',') };
    const start = q && decodeCursor(q.cursor, filters, ['number', 'number']);
    if (start) {
      where.push('(c.last_active_at < ? OR (c.last_active_at = ? AND c.id < ?))');
      params.push(start[0]!, start[0]!, start[1]!);
    }
    const rows = all<ConversationRow>(db,
      `SELECT c.* FROM conversations c
       JOIN conversation_users cu ON cu.conversation_id = c.id AND cu.user_id = ?
       WHERE ${where.join(' AND ')}
       ORDER BY c.last_active_at DESC, c.id DESC${q ? ' LIMIT ?' : ''}`, ...params, ...(q ? [q.limit + 1] : []));
    if (!q) return { body: { conversations: rows.map((conv) => conversationJson(db, conv, user.id)) } };
    return { body: page(rows, q.limit, (r) => [r.last_active_at, r.id], filters, (r) => convJson(ctx, r)) };
  },
});

const createConversation = defineRoute({
  operationId: 'createConversation',
  method: 'POST',
  path: '/workspaces/:ws/conversations',
  summary: 'Start a conversation, or reopen the untitled one with the same people',
  tags: ['conversations'],
  mcp: true,
  scopes: ['messages:write'],
  params: wsParams,
  body: z.object({
    userIds: memberIds.min(1),
    title: z.string().trim().max(200).nullish(),
    content: z.string().max(MAX_CONTENT).optional(),
    attachments: attachmentsSchema.optional(),
  }),
  responses: { 200: conversationBody, 201: conversationBody },
  // A conversation started with a message is a post.
  postsFor: (b) => (b?.content || b?.attachments?.length ? 1 : 0),
  handler: (ctx) => {
    const { deps, input, user } = ctx;
    const { db } = deps;
    const wsId = input.params.ws;
    const body = input.body;
    ctx.authorize({ workspaceId: wsId });
    if (ctx.credential && channelFenced(ctx.credential)) throw problem('forbidden', { detail: "A credential limited to channels can't start a conversation" });
    requireRole(db, wsId, user!.id, 'USER');
    const title = body.title || null;
    const attachments = body.content || body.attachments?.length ? normalizeAttachments(db, wsId, body.attachments ?? []) : null;
    const others = assertWorkspaceMembers(db, wsId, body.userIds).filter((uid) => uid !== user!.id);
    if (others.length === 0) throw badRequest('A conversation needs at least one other person', 'invalid_user');
    if (others.length === 1 && blockers(db, user!.id, others).size > 0) throw forbidden("You can't message this person");
    const members = [user!.id, ...others];
    assertNoBotInGroup(db, members);
    // The untitled conversation with the same people, reopened rather than duplicated. It's found
    // before the write, so content posted into it meets that conversation's approval policy.
    // With several: a two-person private chat before a former group, then one with posts over an
    // empty one, then the one with the most history, then the oldest.
    const existing = title ? undefined : one<{ id: number }>(db,
      `SELECT c.id FROM conversations c
       WHERE c.workspace_id = ? AND (c.title IS NULL OR c.title = '')
       AND (SELECT count(*) FROM conversation_users WHERE conversation_id = c.id) = ?
       AND (SELECT count(*) FROM conversation_users WHERE conversation_id = c.id
            AND user_id IN (SELECT value FROM json_each(?))) = ?
       ORDER BY (? = 2 AND c.private = 1) DESC, ${hasPostsSql('c')} DESC, c.last_obj_index DESC, c.id
       LIMIT 1`, wsId, members.length, JSON.stringify(members), members.length, members.length);
    if (!existing && others.length > 1 && invitePolicy(db, ctx.credential, wsId)) {
      throw inviteNeedsApproval('Agents add people here only with approval; start the conversation with one person, then add the others with POST /conversations/{id}/users');
    }
    if (existing && attachments && ctx.credential && matchingPolicy(db, ctx.credential, { conversationId: existing.id }, 'createMessage')) {
      throw problem('conflict', {
        code: 'approval_required',
        detail: 'Agents post in this conversation only with approval; send the message with POST /conversations/' + existing.id + '/messages',
      });
    }
    const { id, created } = ctx.mutate({ workspaceId: wsId }, () => {
      const res = tx(db, () => {
        if (existing) {
          run(db, 'UPDATE conversation_users SET archived = 0 WHERE conversation_id = ? AND user_id = ?', existing.id, user!.id);
          return { id: existing.id, created: false };
        }
        const id = nextId(db, 'conversations');
        const t = now();
        run(db, 'INSERT INTO conversations (id, workspace_id, title, private, creator, created_at, last_active_at) VALUES (?, ?, ?, 1, ?, ?, ?)',
          id, wsId, title, user!.id, t, t);
        for (const uid of members) run(db, 'INSERT INTO conversation_users (conversation_id, user_id) VALUES (?, ?)', id, uid);
        return { id, created: true };
      });
      noteAudit(ctx.requestId, { targetType: 'conversation', targetId: res.id });
      if (attachments) {
        postMessage(deps, { conversationId: res.id, creator: user!.id, content: body.content ?? '', attachments, markReadFor: user!.id, stamp: authorStamp(user!, ctx.credential) });
      }
      if (res.created) publishConversation(deps, reload(ctx, res.id), 'conversation.created');
      return res;
    });
    return { status: created ? 201 : 200, body: { conversation: convJson(ctx, reload(ctx, id)) } };
  },
});

const getConversation = defineRoute({
  operationId: 'getConversation',
  versioned: 'conversations',
  method: 'GET',
  path: '/conversations/:id',
  summary: 'Get a conversation',
  tags: ['conversations'],
  mcp: true,
  scopes: ['messages:read'],
  params: convParams,
  responses: { 200: conversationBody },
  handler: (ctx) => ({ body: { conversation: convJson(ctx, loadConversation(ctx, ctx.input.params.id)) } }),
});

const updateConversation = defineRoute({
  operationId: 'updateConversation',
  versioned: 'conversations',
  method: 'PATCH',
  path: '/conversations/:id',
  summary: "Set or clear a conversation's title",
  tags: ['conversations'],
  mcp: true,
  scopes: ['messages:write'],
  params: convParams,
  body: z.object({ title: z.string().trim().max(200).nullable() }),
  responses: { 200: conversationBody },
  handler: (ctx) => {
    const { deps, user } = ctx;
    const conv = requireConversation(deps.db, user!.id, ctx.input.params.id);
    const next = ctx.input.body.title || null;
    ctx.mutate(target(conv), () => {
      run(deps.db, 'UPDATE conversations SET title = ? WHERE id = ?', next, conv.id);
      if ((conv.title || null) !== next) {
        noteAudit(ctx.requestId, { changes: { title: [conv.title, next] } });
        const type = !next ? 'TITLE_REMOVED' : conv.title ? 'TITLE_CHANGED' : 'TITLE_SET';
        postConversationSystemMessage(deps, conv.id, type, { id: user!.id, name: user!.name },
          !next ? { oldTitle: conv.title } : conv.title ? { newTitle: next, oldTitle: conv.title } : { title: next });
      }
      publishConversation(deps, reload(ctx, conv.id), 'conversation.updated');
    });
    return { body: { conversation: convJson(ctx, reload(ctx, conv.id)) } };
  },
});

const addConversationUsers = defineRoute({
  operationId: 'addConversationUsers',
  method: 'POST',
  path: '/conversations/:id/users',
  summary: 'Add people to a conversation',
  tags: ['conversations'],
  mcp: true,
  scopes: ['messages:write'],
  params: convParams,
  body: z.object({ userIds: memberIds.min(1) }),
  responses: { 200: conversationBody },
  handler: (ctx) => {
    const { deps, user } = ctx;
    const { db } = deps;
    const conv = requireConversation(db, user!.id, ctx.input.params.id);
    requireRole(db, conv.workspace_id, user!.id, 'USER');
    ctx.mutate(target(conv), () => {
      const ids = assertWorkspaceMembers(db, conv.workspace_id, ctx.input.body.userIds);
      assertNoBotInGroup(db, [...new Set([
        ...all<{ user_id: number }>(db, 'SELECT user_id FROM conversation_users WHERE conversation_id = ?', conv.id).map((r) => r.user_id),
        ...ids,
      ])]);
      const added = ids.filter((uid) => !one(db, 'SELECT 1 FROM conversation_users WHERE conversation_id = ? AND user_id = ?', conv.id, uid));
      for (const uid of added) {
        run(db, 'INSERT INTO conversation_users (conversation_id, user_id, last_read_obj_index) VALUES (?, ?, ?)', conv.id, uid, reload(ctx, conv.id).last_obj_index);
        postConversationSystemMessage(deps, conv.id, 'USER_ADDED', { id: user!.id, name: user!.name }, { userId: uid, userName: userName(db, uid) });
      }
      run(db, `UPDATE conversation_users SET last_read_obj_index = ? WHERE conversation_id = ? AND user_id IN (SELECT value FROM json_each(?))`,
        reload(ctx, conv.id).last_obj_index, conv.id, JSON.stringify(added));
      if (added.length) {
        const fresh = reload(ctx, conv.id);
        publishConversation(deps, fresh, 'conversation.created', added);
        publishConversation(deps, fresh, 'conversation.updated', visibleUserIdsForConversation(db, conv.id).filter((uid) => !added.includes(uid)));
      }
    });
    return { body: { conversation: convJson(ctx, reload(ctx, conv.id)) } };
  },
});

const removeConversationUser = defineRoute({
  operationId: 'removeConversationUser',
  method: 'DELETE',
  path: '/conversations/:id/users/:uid',
  summary: 'Leave a conversation, or remove someone from it',
  tags: ['conversations'],
  mcp: true,
  scopes: ['messages:write'],
  params: z.object({ id, uid: id }),
  responses: { 200: okBody },
  handler: (ctx) => {
    const { deps, user } = ctx;
    const { db } = deps;
    const conv = requireConversation(db, user!.id, ctx.input.params.id);
    const uid = ctx.input.params.uid;
    if (uid !== user!.id && conv.creator !== user!.id && !isAdmin(db, conv.workspace_id, user!.id)) {
      throw forbidden('Only the creator or an admin can remove someone else');
    }
    if (!one(db, 'SELECT 1 FROM conversation_users WHERE conversation_id = ? AND user_id = ?', conv.id, uid)) throw notFound('User is not in this conversation');
    ctx.mutate(target(conv), () => {
      noteAudit(ctx.requestId, { targetType: 'user', targetId: uid });
      run(db, 'DELETE FROM conversation_users WHERE conversation_id = ? AND user_id = ?', conv.id, uid);
      postConversationSystemMessage(deps, conv.id, uid === user!.id ? 'USER_LEFT' : 'USER_REMOVED',
        { id: user!.id, name: user!.name }, { userId: uid, userName: userName(db, uid) });
      const after = reload(ctx, conv.id);
      publishConversation(deps, after, 'conversation.updated', [...visibleUserIdsForConversation(db, conv.id)]);
      deps.events.toUsers([uid], 'conversation.updated', conv.workspace_id, { ...conversationJson(db, after, uid), removed: true });
    });
    return { body: ok };
  },
});

const archiveRoute = (action: 'archive' | 'unarchive', value: 0 | 1) => defineRoute({
  operationId: `${action}Conversation`,
  method: 'POST',
  path: `/conversations/:id/${action}`,
  summary: action === 'archive' ? 'Archive a conversation for the caller' : 'Unarchive a conversation for the caller',
  tags: ['conversations', 'state'],
  mcp: true,
  scopes: ['inbox:write'],
  idempotent: true,
  params: convParams,
  responses: { 200: conversationBody },
  handler: (ctx) => {
    const { deps, user } = ctx;
    const conv = requireConversation(deps.db, user!.id, ctx.input.params.id);
    const json = ctx.mutate(target(conv), () => {
      run(deps.db, 'UPDATE conversation_users SET archived = ? WHERE conversation_id = ? AND user_id = ?', value, conv.id, user!.id);
      enqueueTwist(deps.db, conv.workspace_id, { kind: 'conversation_state', localId: conv.id, op: 'set', userId: user!.id, payload: { archived: !!value } });
      const json = conversationJson(deps.db, conv, user!.id);
      publishUnread(deps, conv.workspace_id, [user!.id]);
      deps.events.toUsers([user!.id], 'conversation.updated', conv.workspace_id, json);
      return json;
    });
    return { body: { conversation: tagged(ctx, 'conversation', json) } };
  },
});

const markConversationRead = defineRoute({
  operationId: 'markConversationRead',
  method: 'POST',
  path: '/conversations/:id/read',
  summary: 'Mark a conversation read up to a message',
  tags: ['conversations', 'state'],
  mcp: true,
  scopes: ['inbox:write'],
  idempotent: true,
  params: convParams,
  body: z.object({ objIndex: z.number().int().optional() }),
  responses: { 200: conversationBody },
  handler: (ctx) => {
    const { deps, user } = ctx;
    const conv = requireConversation(deps.db, user!.id, ctx.input.params.id);
    const targetIndex = Math.min(ctx.input.body.objIndex ?? conv.last_obj_index, conv.last_obj_index);
    const json = ctx.mutate(target(conv), () => {
      run(deps.db,
        'UPDATE conversation_users SET last_read_obj_index = max(last_read_obj_index, ?) WHERE conversation_id = ? AND user_id = ?',
        targetIndex, conv.id, user!.id);
      if (targetIndex >= conv.last_obj_index) enqueueTwist(deps.db, conv.workspace_id, { kind: 'conversation_state', localId: conv.id, op: 'set', userId: user!.id, payload: { read: true, objIndex: targetIndex } });
      const json = conversationJson(deps.db, conv, user!.id);
      publishUnread(deps, conv.workspace_id, [user!.id]);
      deps.events.toUsers([user!.id], 'conversation.updated', conv.workspace_id, json);
      return json;
    });
    return { body: { conversation: tagged(ctx, 'conversation', json) } };
  },
});

const markConversationUnread = defineRoute({
  operationId: 'markConversationUnread',
  method: 'POST',
  path: '/conversations/:id/unread',
  summary: 'Mark a conversation unread from a message',
  tags: ['conversations', 'state'],
  mcp: true,
  scopes: ['inbox:write'],
  idempotent: true,
  params: convParams,
  body: z.object({ objIndex: z.number().int().min(0).optional() }),
  responses: { 200: conversationBody },
  handler: (ctx) => {
    const { deps, user } = ctx;
    const { db } = deps;
    const conv = requireConversation(db, user!.id, ctx.input.params.id);
    const objIndex = ctx.input.body.objIndex;
    const json = ctx.mutate(target(conv), () => {
      const alive = one<{ i: number | null }>(db, 'SELECT max(obj_index) AS i FROM conversation_messages WHERE conversation_id = ? AND deleted = 0', conv.id)?.i ?? 0;
      const readUpTo = Math.max((objIndex === undefined ? alive : Math.min(objIndex, conv.last_obj_index)) - 1, -1);
      run(db, 'UPDATE conversation_users SET last_read_obj_index = ? WHERE conversation_id = ? AND user_id = ?', readUpTo, conv.id, user!.id);
      const json = conversationJson(db, conv, user!.id);
      publishUnread(deps, conv.workspace_id, [user!.id]);
      deps.events.toUsers([user!.id], 'conversation.updated', conv.workspace_id, json);
      return json;
    });
    return { body: { conversation: tagged(ctx, 'conversation', json) } };
  },
});

const markAllConversationsRead = defineRoute({
  operationId: 'markAllConversationsRead',
  method: 'POST',
  path: '/workspaces/:ws/conversations/mark-all-read',
  summary: "Mark every one of the caller's conversations read",
  tags: ['conversations', 'state'],
  mcp: true,
  scopes: ['inbox:write'],
  idempotent: true,
  params: wsParams,
  responses: { 200: z.object({ ok: z.literal(true), count: z.number() }) },
  handler: async (ctx) => {
    const { deps, user } = ctx;
    const { db } = deps;
    const wsId = ctx.input.params.ws;
    ctx.authorize({ workspaceId: wsId });
    requireRole(db, wsId, user!.id);
    // A channel-limited credential reaches no conversation, so it marks none.
    const reach = ctx.credential && channelFenced(ctx.credential) ? 'AND 0' : '';
    const count = await inChunks(ctx, { workspaceId: wsId },
      (after, limit) => all<ConversationRow>(db,
        `SELECT c.* FROM conversations c JOIN conversation_users cu ON cu.conversation_id = c.id AND cu.user_id = ?
         WHERE c.workspace_id = ? AND cu.last_read_obj_index < c.last_obj_index ${reach} AND c.id > ?
         ORDER BY c.id LIMIT ?`, user!.id, wsId, after, limit),
      (rows) => {
        for (const conv of rows) {
          run(db, 'UPDATE conversation_users SET last_read_obj_index = ? WHERE conversation_id = ? AND user_id = ?', conv.last_obj_index, conv.id, user!.id);
          enqueueTwist(db, wsId, { kind: 'conversation_state', localId: conv.id, op: 'set', userId: user!.id, payload: { read: true, objIndex: conv.last_obj_index } });
        }
        for (const conv of rows) deps.events.toUsers([user!.id], 'conversation.updated', wsId, conversationJson(db, reload(ctx, conv.id), user!.id));
      },
      () => publishUnread(deps, wsId, [user!.id]));
    return { body: { ...ok, count } };
  },
});

const muteConversation = defineRoute({
  operationId: 'muteConversation',
  method: 'POST',
  path: '/conversations/:id/mute',
  summary: 'Mute a conversation until a time, or unmute it with null',
  tags: ['conversations', 'state'],
  mcp: true,
  scopes: ['inbox:write'],
  idempotent: true,
  params: convParams,
  body: z.object({ until: z.number().int().nonnegative().nullable() }),
  responses: { 200: conversationBody },
  handler: (ctx) => {
    const { deps, user } = ctx;
    const conv = requireConversation(deps.db, user!.id, ctx.input.params.id);
    const json = ctx.mutate(target(conv), () => {
      run(deps.db, 'UPDATE conversation_users SET muted_until = ? WHERE conversation_id = ? AND user_id = ?', ctx.input.body.until || null, conv.id, user!.id);
      const json = conversationJson(deps.db, conv, user!.id);
      publishUnread(deps, conv.workspace_id, [user!.id]);
      deps.events.toUsers([user!.id], 'conversation.updated', conv.workspace_id, json);
      return json;
    });
    return { body: { conversation: tagged(ctx, 'conversation', json) } };
  },
});

const transcriptPost = z.object({
  id: z.number(), objIndex: z.number(), authorId: z.number().nullable(), author: z.string(), ai: z.boolean(), postedAt: z.number(), text: z.string(),
  reactions: z.record(z.string(), z.array(z.object({ id: z.number(), name: z.string() }))),
});

const getConversationTranscript = defineRoute({
  operationId: 'getConversationTranscript',
  method: 'GET',
  path: '/conversations/:id/transcript',
  summary: "A compact rendering of a conversation for a model's context window",
  tags: ['conversations'],
  scopes: ['messages:read'],
  params: convParams,
  query: z.object({
    format: z.enum(['markdown', 'json']).default('markdown'),
    sinceObjIndex: z.coerce.number().int().min(-1).optional(),
    since: timeParam.optional(),
    maxChars: z.coerce.number().int().min(200).max(500_000).default(50_000),
  }),
  responses: {
    200: z.object({
      object: z.literal('transcript'),
      format: z.enum(['markdown', 'json']),
      conversationId: z.number(),
      truncated: z.boolean(),
      markdown: z.string().optional(),
      title: z.string().optional(),
      participants: z.array(z.object({ id: z.number(), name: z.string(), ai: z.boolean() })).optional(),
      posts: z.array(transcriptPost).optional(),
      omitted: z.number().optional(),
    }),
  },
  mcp: true,
  handler: (ctx) => {
    const conv = loadConversation(ctx, ctx.input.params.id);
    const q = ctx.input.query;
    requireFreshPosition(ctx, ctx.deps.db, { kind: 'message', ws: conv.workspace_id, id: conv.id }, q.sinceObjIndex, 'sinceObjIndex');
    const links = !!ctx.credential && hasScope(ctx.credential, 'files:read');
    const t = conversationTranscript(ctx.deps.db, conv, { sinceObjIndex: q.sinceObjIndex, since: q.since, maxChars: q.maxChars, links, publicUrl: ctx.deps.config.publicUrl });
    const head = { object: 'transcript' as const, format: q.format, conversationId: conv.id, truncated: t.truncated };
    if (q.format === 'markdown') return { body: { ...head, markdown: t.markdown } };
    return { body: { ...head, title: t.title, participants: t.participants, posts: t.posts, omitted: t.omitted } };
  },
});

export default withConversationChecks([
  ...legacyForPlainSessions([
    listConversations, createConversation, getConversation, updateConversation, addConversationUsers, removeConversationUser,
    archiveRoute('archive', 1), archiveRoute('unarchive', 0), markConversationRead, markConversationUnread, markAllConversationsRead,
    muteConversation,
  ]),
  getConversationTranscript,
]);
