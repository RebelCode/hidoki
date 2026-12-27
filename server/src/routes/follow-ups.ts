import { z } from 'zod';
import { noteAudit } from '../api/audit.ts';
import type { Target } from '../api/boundary.ts';
import { cursorParam, decodeCursor, limitParam, listSchema, page, parseQuery } from '../api/lists.ts';
import { problem } from '../api/problems.ts';
import { defineRoute, type HandlerContext, type RouteEntry } from '../api/registry.ts';
import { hasScope } from '../auth/credentials.ts';
import { all, now, one, run } from '../db/db.ts';
import type { FollowUpRow, FollowUpTargetType } from '../db/rows.ts';
import { forbidden, notFound } from '../errors.ts';
import { isAdmin, requireRole } from '../permissions.ts';
import { localDay, userTimezone } from '../services/auto-read.ts';
import { blockedBy } from '../services/blocks.ts';
import {
  canSeeTarget,
  dueNow,
  emitFollowUpDeleted,
  emitFollowUpUpdated,
  followUpJson,
  getFollowUp,
  isDay,
  loadTarget,
  NOTE_MAX,
  notifyFollowUp,
  postSummary,
  surface,
  surfaceDue,
  type FollowUpTarget,
} from '../services/follow-ups.ts';
import { publishThreadState } from '../services/notify.ts';
import { VISIBLE_CHANNELS_SQL, VISIBLE_CONVERSATIONS_SQL } from '../services/search-index.ts';
import { followUpSchema } from './follow-up-schema.ts';
import { idParams, requireScope } from './threads.ts';

export { followUpSchema };

// Follow-ups (services/follow-ups.ts). Anyone who can see a post can ask someone who can also see it
// to follow up on it. The assignee, the person who asked and admins can complete or reopen one; the
// person who asked and admins can also change its due day, note or assignee, and remove it.

type Ctx = HandlerContext<any, any, any>;

const targetType = z.enum(['thread', 'comment', 'message']);
const day = z.string().refine(isDay, 'A day as YYYY-MM-DD');
const note = z.string().trim().max(NOTE_MAX);



const createBody = () => z.object({
  targetType,
  targetId: z.number().int().positive(),
  assigneeId: z.number().int().positive(),
  dueOn: day.nullable().optional(),
  note: note.optional(),
  // 'suggestion': a person is creating this from an AI suggestion. It's still their request.
  source: z.enum(['person', 'suggestion']).optional(),
});

const patchBody = () => z.object({
  state: z.enum(['open', 'done']).optional(),
  dueOn: day.nullable().optional(),
  assigneeId: z.number().int().positive().optional(),
  note: note.optional(),
});

const writeScope = (t: FollowUpTargetType) => (t === 'message' ? 'messages:write' : 'threads:write');
const readScope = (t: FollowUpTargetType) => (t === 'message' ? 'messages:read' : 'threads:read');
const canRead = (ctx: Ctx, t: FollowUpTargetType) => !ctx.credential || hasScope(ctx.credential, readScope(t)) || hasScope(ctx.credential, writeScope(t));

function fieldError(pointer: string, detail: string, code = 'invalid') {
  return problem('validation', { detail: '1 field failed validation', errors: [{ pointer, detail, code }] });
}

// The place a follow-up lives, for the boundary: approval policies and channel-fenced credentials
// judge it by its post's thread or conversation, like a post there.
function placeOf(t: Pick<FollowUpTarget, 'threadId' | 'channelId' | 'conversationId' | 'workspaceId'>): Target {
  if (t.conversationId != null) return { type: 'conversation', id: t.conversationId, workspaceId: t.workspaceId, conversationId: t.conversationId };
  return { type: 'thread', id: t.threadId!, workspaceId: t.workspaceId, channelId: t.channelId };
}

// The post, visible to the caller and inside the credential's limits; 404 otherwise.
function seenTarget(ctx: Ctx, type: FollowUpTargetType, id: number): FollowUpTarget {
  const t = loadTarget(ctx.deps.db, type, id);
  if (!t || !canSeeTarget(ctx.deps.db, ctx.user!.id, { thread_id: t.threadId, conversation_id: t.conversationId })) throw notFound('Post not found');
  ctx.authorize(placeOf(t));
  return t;
}

// A person (not a bot or agent) in the workspace who can see the post.
function checkAssignee(ctx: Ctx, t: FollowUpTarget, assigneeId: number): void {
  const { db } = ctx.deps;
  const u = one<{ name: string; kind: string | null; bot: number }>(db,
    `SELECT u.name, u.kind, u.bot FROM users u JOIN workspace_users wu ON wu.user_id = u.id AND wu.workspace_id = ? AND wu.removed = 0
     WHERE u.id = ? AND u.removed = 0`, t.workspaceId, assigneeId);
  if (!u) throw fieldError('/assigneeId', 'Pick someone in this workspace.', 'not_member');
  if ((u.kind ?? 'human') !== 'human' || u.bot) throw fieldError('/assigneeId', "Follow-ups are for people, not apps or agents.", 'not_a_person');
  if (!canSeeTarget(db, assigneeId, { thread_id: t.threadId, conversation_id: t.conversationId })) {
    const first = u.name.split(' ')[0] || u.name;
    throw problem('bad-request', { code: 'assignee_cannot_see', detail: `${first} can't see this ${t.conversationId != null ? 'conversation' : 'thread'}` });
  }
}

// Due days are in the assignee's zone; a day that has gone by for both people is refused.
function checkDue(ctx: Ctx, dueOn: string, assigneeId: number) {
  const { db } = ctx.deps;
  const at = now();
  const earliest = [localDay(userTimezone(db, assigneeId), at), localDay(ctx.user!.timezone || 'UTC', at)].sort()[0]!;
  if (dueOn < earliest) throw fieldError('/dueOn', 'Pick today or a later day.', 'due_past');
}

const alreadyOpen = (name: string) => problem('conflict', { code: 'follow_up_exists', detail: `${name.split(' ')[0] || name} already has a follow-up on this` });

function loadOwn(ctx: Ctx, id: number): { row: FollowUpRow; target: FollowUpTarget | undefined; admin: boolean } {
  const { db } = ctx.deps;
  const row = getFollowUp(db, id);
  if (!row || !canRead(ctx, row.target_type)) throw notFound();
  const user = ctx.user!;
  const admin = isAdmin(db, row.workspace_id, user.id);
  // The person who asked still sees (and can remove) a follow-up after losing sight of its post;
  // everyone else, admins included, needs to see the post.
  if (!canSeeTarget(db, user.id, row) && row.creator_id !== user.id) throw notFound();
  requireRole(db, row.workspace_id, user.id);
  const target = loadTarget(db, row.target_type, row.target_id);
  if (!target) throw notFound();
  ctx.authorize(placeOf(target));
  return { row, target, admin };
}

const nameOf = (ctx: Ctx, id: number) => one<{ name: string }>(ctx.deps.db, 'SELECT name FROM users WHERE id = ?', id)?.name ?? 'Someone';

let operations: RouteEntry[] | undefined;

export default function followUpOperations(): RouteEntry[] {
  return (operations ??= build());
}

function build(): RouteEntry[] {
  const followUp = followUpSchema();

  const create = defineRoute({
    operationId: 'createFollowUp',
    method: 'POST',
    path: '/follow-ups',
    summary: "Ask someone to follow up on a thread's first post, a comment or a message, with an optional due day",
    tags: ['follow-ups'],
    idempotent: true,
    mcp: true,
    body: createBody(),
    responses: { 201: followUp },
    problems: ['validation', 'bad-request', 'not-found', 'forbidden', 'conflict'],
    handler: (ctx) => {
      const { deps, input } = ctx;
      const { db } = deps;
      const b = input.body;
      const user = ctx.user!;
      requireScope(ctx.credential, writeScope(b.targetType));
      const target = seenTarget(ctx, b.targetType, b.targetId);
      requireRole(db, target.workspaceId, user.id);
      checkAssignee(ctx, target, b.assigneeId);
      if (b.dueOn) checkDue(ctx, b.dueOn, b.assigneeId);
      const row = ctx.mutate(placeOf(target), () => {
        if (one(db, "SELECT 1 FROM follow_ups WHERE target_type = ? AND target_id = ? AND assignee_id = ? AND state = 'open'", b.targetType, b.targetId, b.assigneeId)) {
          throw alreadyOpen(nameOf(ctx, b.assigneeId));
        }
        const at = now();
        const tz = userTimezone(db, b.assigneeId);
        // Created on or after its due day's 09:00: this is the due-day surfacing, so it isn't repeated.
        const surfaced = b.dueOn && dueNow({ due_on: b.dueOn, surfaced_on: null, state: 'open' }, tz, at) ? localDay(tz, at) : null;
        const id = Number(run(db,
          `INSERT INTO follow_ups (workspace_id, target_type, target_id, thread_id, conversation_id, assignee_id, creator_id, note, due_on, surfaced_on, source, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          target.workspaceId, b.targetType, b.targetId, target.threadId, target.conversationId, b.assigneeId, user.id, b.note ?? '', b.dueOn ?? null,
          surfaced, b.source ?? 'person', at).lastInsertRowid);
        noteAudit(ctx.requestId, { targetType: 'follow_up', targetId: id });
        const row = getFollowUp(db, id)!;
        // A follow-up for yourself is a to-do on the post: it goes to your Inbox too, without a notification.
        surface(deps, row);
        emitFollowUpUpdated(deps, row);
        return row;
      });
      notifyFollowUp(deps, row, 'created', user.id);
      return { status: 201, body: followUpJson(db, row, { post: postSummary(db, row, user.id) }) };
    },
  });

  const get = defineRoute({
    operationId: 'getFollowUp',
    method: 'GET',
    path: '/follow-ups/:id',
    summary: 'Read a follow-up',
    tags: ['follow-ups'],
    params: idParams(),
    responses: { 200: followUp },
    problems: ['not-found'],
    handler: (ctx) => {
      const { row } = loadOwn(ctx, ctx.input.params.id);
      return { body: followUpJson(ctx.deps.db, row, { post: postSummary(ctx.deps.db, row, ctx.user!.id) }) };
    },
  });

  const update = defineRoute({
    operationId: 'updateFollowUp',
    method: 'PATCH',
    path: '/follow-ups/:id',
    summary: 'Complete or reopen a follow-up, or change its due day, note or assignee',
    tags: ['follow-ups'],
    mcp: true,
    params: idParams(),
    body: patchBody(),
    responses: { 200: followUp },
    problems: ['validation', 'bad-request', 'not-found', 'forbidden', 'conflict'],
    handler: (ctx) => {
      const { deps, input } = ctx;
      const { db } = deps;
      const b = input.body;
      const user = ctx.user!;
      const { row: cur, target, admin } = loadOwn(ctx, input.params.id);
      if (!canSeeTarget(db, user.id, cur)) throw forbidden("You can't see this post any more, so you can only remove the follow-up");
      requireScope(ctx.credential, writeScope(cur.target_type));
      const isCreator = cur.creator_id === user.id;
      const isAssignee = cur.assignee_id === user.id;
      if (b.state !== undefined && !isCreator && !isAssignee && !admin) throw forbidden('Only the assignee, the person who asked or an admin can do this');
      const other = b.dueOn !== undefined || b.assigneeId !== undefined || b.note !== undefined;
      if (other && !isCreator && !admin) throw forbidden('Only the person who asked or an admin can change this follow-up');
      const assigneeId = b.assigneeId ?? cur.assignee_id;
      if (b.assigneeId !== undefined && b.assigneeId !== cur.assignee_id) checkAssignee(ctx, target!, b.assigneeId);
      const dueOn = b.dueOn === undefined ? cur.due_on : b.dueOn;
      if (b.dueOn && b.dueOn !== cur.due_on) checkDue(ctx, b.dueOn, assigneeId);
      const state = b.state ?? cur.state;
      const reassigned = assigneeId !== cur.assignee_id;
      const rescheduled = dueOn !== cur.due_on;
      const completed = state === 'done' && cur.state === 'open';
      const reopened = state === 'open' && cur.state === 'done';
      const row = ctx.mutate(placeOf(target!), () => {
        if ((reassigned || reopened) && state === 'open' && one(db,
          "SELECT 1 FROM follow_ups WHERE target_type = ? AND target_id = ? AND assignee_id = ? AND state = 'open' AND id != ?", cur.target_type, cur.target_id, assigneeId, cur.id)) {
          throw alreadyOpen(nameOf(ctx, assigneeId));
        }
        const at = now();
        run(db,
          `UPDATE follow_ups SET assignee_id = ?, note = ?, due_on = ?, state = ?, completed_at = ?, completed_by = ?, surfaced_on = ? WHERE id = ?`,
          assigneeId, b.note ?? cur.note, dueOn, state,
          completed ? at : reopened ? null : cur.completed_at, completed ? user.id : reopened ? null : cur.completed_by,
          rescheduled || reassigned ? null : cur.surfaced_on, cur.id);
        const changes: Record<string, readonly [unknown, unknown]> = {};
        if (reassigned) changes.assigneeId = [cur.assignee_id, assigneeId];
        if (rescheduled) changes.dueOn = [cur.due_on, dueOn];
        if (b.note !== undefined && b.note !== cur.note) changes.note = [cur.note, b.note];
        if (state !== cur.state) changes.state = [cur.state, state];
        // Someone else's follow-up changed by an admin is marked so in the audit log.
        noteAudit(ctx.requestId, { targetType: 'follow_up', targetId: cur.id, changes, ...(admin && !isCreator && !isAssignee ? { detail: { asAdmin: true } } : {}) });
        const row = getFollowUp(db, cur.id)!;
        if (reassigned && row.state === 'open') surface(deps, row);
        for (const uid of new Set([cur.assignee_id, row.assignee_id])) {
          if (row.thread_id != null) publishThreadState(deps, row.workspace_id, row.thread_id, uid);
        }
        emitFollowUpUpdated(deps, row);
        return row;
      });
      if (completed) notifyFollowUp(deps, row, 'completed', user.id);
      if (reassigned && row.state === 'open') notifyFollowUp(deps, row, 'created', user.id);
      // A due day moved to today, after 09:00 there: it comes back at once rather than on the next sweep.
      if ((rescheduled || reopened) && row.state === 'open') {
        const tz = userTimezone(db, row.assignee_id);
        const when = dueNow(row, tz);
        if (when) surfaceDue(deps, row, tz, now(), when === 'due' && row.assignee_id !== user.id);
      }
      return { body: followUpJson(db, getFollowUp(db, row.id)!, { post: postSummary(db, row, user.id) }) };
    },
  });

  const remove = defineRoute({
    operationId: 'deleteFollowUp',
    method: 'DELETE',
    path: '/follow-ups/:id',
    summary: 'Remove a follow-up',
    tags: ['follow-ups'],
    params: idParams(),
    responses: { 200: z.object({ object: z.literal('follow_up'), id: z.number().int(), deleted: z.literal(true) }) },
    problems: ['not-found', 'forbidden'],
    handler: (ctx) => {
      const { deps } = ctx;
      const { db } = deps;
      const user = ctx.user!;
      const { row, target, admin } = loadOwn(ctx, ctx.input.params.id);
      requireScope(ctx.credential, writeScope(row.target_type));
      if (row.creator_id !== user.id && !admin) throw forbidden('Only the person who asked or an admin can remove a follow-up');
      ctx.mutate(placeOf(target!), () => {
        run(db, 'DELETE FROM follow_ups WHERE id = ?', row.id);
        noteAudit(ctx.requestId, { targetType: 'follow_up', targetId: row.id });
        if (row.thread_id != null) publishThreadState(deps, row.workspace_id, row.thread_id, row.assignee_id);
        emitFollowUpDeleted(deps, row);
      });
      return { body: { object: 'follow_up' as const, id: row.id, deleted: true as const } };
    },
  });

  const list = defineRoute({
    operationId: 'listFollowUps',
    method: 'GET',
    path: '/workspaces/:ws/follow-ups',
    summary: 'List follow-ups assigned to you (role=assignee) or asked by you (role=creator); with threadId or conversationId, role=all lists every one there',
    tags: ['follow-ups'],
    mcp: true,
    params: z.object({ ws: z.coerce.number().int().positive() }),
    query: z.object({
      role: z.string().optional(), state: z.string().optional(), threadId: z.string().optional(), conversationId: z.string().optional(),
      limit: z.string().optional(), cursor: z.string().optional(),
    }),
    responses: { 200: listSchema(followUp) },
    problems: ['validation', 'not-found'],
    handler: (ctx) => {
      const { db } = ctx.deps;
      const ws = ctx.input.params.ws;
      const user = ctx.user!;
      ctx.authorize({ workspaceId: ws });
      requireRole(db, ws, user.id);
      const q = parseQuery(z.object({
        role: z.enum(['assignee', 'creator', 'all']).default('assignee'),
        state: z.enum(['open', 'done', 'all']).default('open'),
        threadId: z.coerce.number().int().positive().optional(),
        conversationId: z.coerce.number().int().positive().optional(),
        limit: limitParam,
        cursor: cursorParam,
      }), ctx.c.req.query());
      if (q.role === 'all' && q.threadId == null && q.conversationId == null) {
        throw problem('validation', { detail: '1 field failed validation', errors: [{ pointer: '/role', detail: 'role=all needs a threadId or conversationId', code: 'invalid', location: 'query' }] });
      }
      const where = ['f.workspace_id = ?'];
      const params: (number | string)[] = [ws];
      if (q.role === 'assignee') (where.push('f.assignee_id = ?'), params.push(user.id));
      if (q.role === 'creator') (where.push('f.creator_id = ?'), params.push(user.id));
      if (q.state !== 'all') (where.push('f.state = ?'), params.push(q.state));
      if (q.threadId != null) (where.push('f.thread_id = ?'), params.push(q.threadId));
      if (q.conversationId != null) (where.push('f.conversation_id = ?'), params.push(q.conversationId));
      // Only follow-ups on posts the caller can still see, within the credential's scopes and channels.
      const fenced = ctx.credential?.channelIds;
      const threads = canRead(ctx, 'thread')
        ? `EXISTS (SELECT 1 FROM threads t WHERE t.id = f.thread_id AND t.deleted = 0 AND t.channel_id IN (${VISIBLE_CHANNELS_SQL})
           ${fenced ? 'AND t.channel_id IN (SELECT value FROM json_each(?))' : ''})
           AND (f.target_type != 'comment' OR EXISTS (SELECT 1 FROM comments c WHERE c.id = f.target_id AND c.deleted = 0))`
        : '0';
      const messages = canRead(ctx, 'message') && !fenced
        ? `f.conversation_id IN (${VISIBLE_CONVERSATIONS_SQL}) AND EXISTS (SELECT 1 FROM conversation_messages m WHERE m.id = f.target_id AND m.deleted = 0)`
        : '0';
      where.push(`((f.thread_id IS NOT NULL AND ${threads}) OR (f.conversation_id IS NOT NULL AND ${messages}))`);
      if (threads !== '0') params.push(user.id, ws, ...(fenced ? [JSON.stringify(fenced)] : []));
      if (messages !== '0') params.push(user.id, ws);
      // Open: by due day (overdue, then today, then later), then those with no due day, newest first.
      // Completed: most recently completed first.
      const done = q.state === 'done';
      const filters = { ws, role: q.role, state: q.state, threadId: q.threadId ?? null, conversationId: q.conversationId ?? null };
      const after = decodeCursor(q.cursor, filters, ['number', 'string', 'number', 'number']);
      const keySql = done
        ? { cols: ['0', "''", 'coalesce(f.completed_at, 0)', 'f.id'], dirs: ['>', '>', '<', '<'] }
        : { cols: ['(f.due_on IS NULL)', "coalesce(f.due_on, '')", '-f.created_at', '-f.id'], dirs: ['>', '>', '>', '>'] };
      if (after) {
        const [c0, c1, c2, c3] = keySql.cols;
        const [d0, d1, d2, d3] = keySql.dirs;
        where.push(`(${c0} ${d0} ? OR (${c0} = ? AND (${c1} ${d1} ? OR (${c1} = ? AND (${c2} ${d2} ? OR (${c2} = ? AND ${c3} ${d3} ?))))))`);
        params.push(after[0]!, after[0]!, after[1]!, after[1]!, after[2]!, after[2]!, after[3]!);
      }
      const order = done ? 'coalesce(f.completed_at, 0) DESC, f.id DESC' : "(f.due_on IS NULL), coalesce(f.due_on, ''), -f.created_at, -f.id";
      const rows = all<FollowUpRow & { tz: string | null }>(db,
        `SELECT f.*, u.timezone AS tz FROM follow_ups f LEFT JOIN users u ON u.id = f.assignee_id WHERE ${where.join(' AND ')} ORDER BY ${order} LIMIT ?`,
        ...params, q.limit + 1);
      const blocked = blockedBy(db, user.id);
      const at = now();
      const key = (r: FollowUpRow): (number | string)[] => (done
        ? [0, '', r.completed_at ?? 0, r.id]
        : [r.due_on == null ? 1 : 0, r.due_on ?? '', -r.created_at, -r.id]);
      return {
        body: page(rows, q.limit, key, filters, ({ tz, ...r }) => followUpJson(db, r, { at, timezone: tz ?? 'UTC', post: postSummary(db, r, user.id, blocked) })),
      };
    },
  });

  return [list, create, get, update, remove];
}
