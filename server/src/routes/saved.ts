import { z } from 'zod';
import { cursorParam, decodeCursor, limitParam, listSchema, page, parseQuery } from '../api/lists.ts';
import { problem } from '../api/problems.ts';
import { defineRoute, type HandlerContext, type RouteEntry } from '../api/registry.ts';
import type { Target } from '../api/boundary.ts';
import { hasScope } from '../auth/credentials.ts';
import { all, now, one, run } from '../db/db.ts';
import type { SavedItemRow, SavedTargetType } from '../db/rows.ts';
import { notFound } from '../errors.ts';
import { requireRole } from '../permissions.ts';
import { publishThreadState, setThreadState } from '../services/notify.ts';
import {
  clearReminderReason,
  emitSavedDeleted,
  emitSavedUpdated,
  getSavedItem,
  loadTarget,
  REMIND_MAX_AHEAD_SEC,
  REMIND_MIN_LEAD_SEC,
  SAVED_TARGETS,
  savedItemJson,
  type SavedTarget,
} from '../services/saved-items.ts';
import { VISIBLE_CHANNELS_SQL, VISIBLE_CONVERSATIONS_SQL } from '../services/search-index.ts';
import { enqueueTwist } from '../sync/twist/outbox.ts';
import { requireScope, threadTarget } from './threads.ts';

// Saved as a Later list (API: saved items). Threads, comments and messages can be saved, each with
// a state (open or completed), a due date and a reminder. A thread is saved while it's starred,
// so POST /threads/:id/star and these routes agree, and Twist sync keeps working.

type Ctx = HandlerContext<any, any, any>;

const typeSchema = z.enum(SAVED_TARGETS);
const stateSchema = z.enum(['open', 'completed']);

export const savedItemSchema = () => z.looseObject({
  object: z.literal('saved_item'),
  targetType: typeSchema,
  targetId: z.number().int(),
  threadId: z.number().int().nullable(),
  conversationId: z.number().int().nullable(),
  state: stateSchema,
  dueAt: z.number().int().nullable(),
  remindAt: z.number().int().nullable(),
  remindedAt: z.number().int().nullable(),
  savedAt: z.number().int(),
  completedAt: z.number().int().nullable(),
  thread: z.looseObject({}).optional(),
  comment: z.looseObject({}).optional(),
  message: z.looseObject({}).optional(),
  conversation: z.looseObject({}).optional(),
}).meta({ id: 'SavedItem' });

const wsParams = z.object({ ws: z.coerce.number().int().positive() });
const itemParams = z.object({ targetType: typeSchema, targetId: z.coerce.number().int().positive() });
const readScope = (type: SavedTargetType) => (type === 'message' ? 'messages:read' : 'threads:read');

function fieldError(pointer: string, detail: string, code = 'invalid') {
  return problem('validation', {
    detail: '1 field failed validation',
    errors: [{ pointer, detail, code }],
    legacy: { status: 400, code: 'validation_error', message: detail },
  });
}

export function checkRemindAt(remindAt: number, at = now()) {
  if (remindAt <= at + REMIND_MIN_LEAD_SEC) throw fieldError('/remindAt', 'Pick a time in the future.', 'remind_at_past');
  if (remindAt >= at + REMIND_MAX_AHEAD_SEC) throw fieldError('/remindAt', 'Pick a time within a year.', 'remind_at_too_far');
}

const targetOf = (t: SavedTarget): Target => (t.type === 'message'
  ? { type: 'conversation', id: t.conversation.id, workspaceId: t.conversation.workspace_id, conversationId: t.conversation.id }
  : threadTarget(t.thread));

const workspaceOf = (t: SavedTarget) => (t.type === 'message' ? t.conversation.workspace_id : t.thread.workspace_id);

// The post, visible to the caller and inside the credential's limits; 404 otherwise.
function requireTarget(ctx: Ctx, type: SavedTargetType, id: number): SavedTarget {
  requireScope(ctx.credential, readScope(type));
  const t = loadTarget(ctx.deps.db, ctx.user!.id, type, id);
  if (!t) throw notFound();
  ctx.authorize(targetOf(t));
  return t;
}

const BIG = Number.MAX_SAFE_INTEGER;

type ListRow = SavedItemRow & { k1: number; k2: number };

let operations: RouteEntry[] | undefined;

export default function savedOperations(): RouteEntry[] {
  return (operations ??= build());
}

function build(): RouteEntry[] {
  const item = savedItemSchema();

  const list = defineRoute({
    operationId: 'listSavedItems',
    method: 'GET',
    path: '/workspaces/:ws/saved',
    summary: 'List your saved threads, comments and messages, in progress or completed',
    tags: ['inbox'],
    mcp: true,
    scopes: ['inbox:read'],
    params: wsParams,
    query: z.object({ state: z.string().optional(), limit: z.string().optional(), cursor: z.string().optional() }),
    responses: { 200: listSchema(item) },
    problems: ['not-found'],
    handler: (ctx) => {
      const { db } = ctx.deps;
      const ws = ctx.input.params.ws;
      const userId = ctx.user!.id;
      ctx.authorize({ workspaceId: ws });
      requireRole(db, ws, userId);
      const q = parseQuery(z.object({ state: stateSchema.default('open'), limit: limitParam, cursor: cursorParam }), ctx.c.req.query());
      const cred = ctx.credential;
      const fence = cred?.channelIds ?? null;
      const kinds = SAVED_TARGETS.filter((k) => !cred || (hasScope(cred, readScope(k)) && !(k === 'message' && fence)));
      const filters = { ws, state: q.state, kinds };
      const after = decodeCursor(q.cursor, filters, ['number', 'number', 'string', 'number']) as [number, number, string, number] | null;
      // In progress: soonest due first, then most recently saved. Completed: most recently completed.
      const k1 = q.state === 'open' ? `coalesce(due_at, ${BIG})` : '-coalesce(completed_at, 0)';
      const k2 = q.state === 'open' ? '-created_at' : '0';
      const rows = all<ListRow>(db,
        `SELECT *, ${k1} AS k1, ${k2} AS k2 FROM (
           SELECT si.user_id, t.workspace_id, 'thread' AS target_type, t.id AS target_id, t.id AS thread_id, NULL AS conversation_id,
             coalesce(si.state, 'open') AS state, si.due_at, si.remind_at, si.reminded_at, coalesce(si.created_at, s.updated_at) AS created_at,
             si.completed_at, t.channel_id
           FROM thread_user_state s JOIN threads t ON t.id = s.thread_id AND t.deleted = 0
           LEFT JOIN saved_items si ON si.user_id = s.user_id AND si.target_type = 'thread' AND si.target_id = s.thread_id
           WHERE s.user_id = ? AND s.starred = 1 AND t.workspace_id = ? AND t.channel_id IN (${VISIBLE_CHANNELS_SQL})
           UNION ALL
           SELECT si.user_id, si.workspace_id, si.target_type, si.target_id, si.thread_id, si.conversation_id, si.state, si.due_at, si.remind_at,
             si.reminded_at, si.created_at, si.completed_at, ct.channel_id
           FROM saved_items si
           LEFT JOIN comments c ON si.target_type = 'comment' AND c.id = si.target_id AND c.deleted = 0
           LEFT JOIN threads ct ON ct.id = c.thread_id AND ct.deleted = 0
           LEFT JOIN conversation_messages m ON si.target_type = 'message' AND m.id = si.target_id AND m.deleted = 0
           WHERE si.user_id = ? AND si.workspace_id = ? AND si.target_type != 'thread' AND (
             (ct.id IS NOT NULL AND ct.channel_id IN (${VISIBLE_CHANNELS_SQL}))
             OR (m.id IS NOT NULL AND m.conversation_id IN (${VISIBLE_CONVERSATIONS_SQL})))
         )
         WHERE state = ? AND target_type IN (SELECT value FROM json_each(?))
           AND (target_type = 'message' OR ? IS NULL OR channel_id IN (SELECT value FROM json_each(?)))
           ${after ? 'AND (k1 > ? OR (k1 = ? AND (k2 > ? OR (k2 = ? AND (target_type > ? OR (target_type = ? AND target_id > ?))))))' : ''}
         ORDER BY k1, k2, target_type, target_id LIMIT ?`,
        userId, ws, userId, ws, userId, ws, userId, ws, userId, ws, q.state, JSON.stringify(kinds), fence ? 1 : null, JSON.stringify(fence ?? []),
        ...(after ? [after[0], after[0], after[1], after[1], after[2], after[2], after[3]] : []), q.limit + 1);
      return {
        body: page(rows, q.limit, (r) => [r.k1, r.k2, r.target_type, r.target_id], filters,
          ({ k1: _a, k2: _b, ...r }) => savedItemJson(db, r as SavedItemRow, userId)),
      };
    },
  });

  const save = defineRoute({
    operationId: 'saveItem',
    method: 'PUT',
    path: '/saved-items/:targetType/:targetId',
    summary: 'Save a thread, comment or message, or change its state, due date or reminder',
    tags: ['inbox', 'state'],
    mcp: true,
    idempotent: true,
    scopes: ['inbox:write'],
    params: itemParams,
    body: z.object({
      state: stateSchema.optional(),
      dueAt: z.number().int().positive().nullable().optional(),
      remindAt: z.number().int().positive().nullable().optional(),
    }),
    responses: { 200: item },
    problems: ['validation', 'not-found'],
    handler: (ctx) => {
      const { deps, input } = ctx;
      const { db } = deps;
      const userId = ctx.user!.id;
      const { targetType: type, targetId: id } = input.params;
      const b = input.body;
      const target = requireTarget(ctx, type, id);
      const ws = workspaceOf(target);
      requireRole(db, ws, userId);
      if (b.remindAt != null) checkRemindAt(b.remindAt);
      const row = ctx.mutate(targetOf(target), () => {
        const at = now();
        let cur = getSavedItem(db, userId, type, id);
        if (type === 'thread' && !cur) {
          // Saving a thread stars it, as POST /threads/:id/star does; any details from an earlier save go.
          run(db, "DELETE FROM saved_items WHERE user_id = ? AND target_type = 'thread' AND target_id = ?", userId, id);
          setThreadState(db, id, userId, { starred: 1 });
          enqueueTwist(db, ws, { kind: 'thread_state', localId: id, op: 'set', userId, payload: { starred: true } });
          publishThreadState(deps, ws, id, userId);
          cur = getSavedItem(db, userId, type, id);
        }
        const base: SavedItemRow = cur ?? {
          user_id: userId, workspace_id: ws, target_type: type, target_id: id,
          thread_id: target.type === 'message' ? null : target.thread.id,
          conversation_id: target.type === 'message' ? target.conversation.id : null,
          state: 'open', due_at: null, remind_at: null, reminded_at: null, created_at: at, completed_at: null,
        };
        const next: SavedItemRow = { ...base };
        if (b.dueAt !== undefined) next.due_at = b.dueAt;
        if (b.remindAt !== undefined && b.remindAt !== base.remind_at) {
          next.remind_at = b.remindAt;
          next.reminded_at = null;
        }
        if (b.state !== undefined && b.state !== base.state) {
          next.state = b.state;
          next.completed_at = b.state === 'completed' ? at : null;
          // Completing clears its reminder.
          if (b.state === 'completed') {
            next.remind_at = null;
            next.reminded_at = null;
          }
        }
        run(db,
          `INSERT INTO saved_items (user_id, workspace_id, target_type, target_id, thread_id, conversation_id, state, due_at, remind_at, reminded_at, created_at, completed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(user_id, target_type, target_id) DO UPDATE SET state = excluded.state, due_at = excluded.due_at, remind_at = excluded.remind_at,
             reminded_at = excluded.reminded_at, completed_at = excluded.completed_at`,
          userId, next.workspace_id, type, id, next.thread_id, next.conversation_id, next.state, next.due_at, next.remind_at, next.reminded_at,
          next.created_at, next.completed_at);
        // A fired reminder that's completed or replaced no longer holds the thread in the Inbox.
        if (base.reminded_at != null && next.reminded_at == null && next.thread_id != null) clearReminderReason(deps, userId, next.thread_id, ws);
        emitSavedUpdated(deps, next);
        return next;
      });
      return { body: savedItemJson(db, row, userId, target) };
    },
  });

  const unsave = defineRoute({
    operationId: 'unsaveItem',
    method: 'DELETE',
    path: '/saved-items/:targetType/:targetId',
    summary: 'Remove a thread, comment or message from Saved',
    tags: ['inbox', 'state'],
    mcp: true,
    idempotent: true,
    scopes: ['inbox:write'],
    params: itemParams,
    responses: { 200: z.object({ ok: z.literal(true) }) },
    problems: ['not-found'],
    handler: (ctx) => {
      const { deps, input } = ctx;
      const { db } = deps;
      const userId = ctx.user!.id;
      const { targetType: type, targetId: id } = input.params;
      const target = requireTarget(ctx, type, id);
      const ws = workspaceOf(target);
      requireRole(db, ws, userId);
      ctx.mutate(targetOf(target), () => {
        const row = one<SavedItemRow>(db, 'SELECT * FROM saved_items WHERE user_id = ? AND target_type = ? AND target_id = ?', userId, type, id);
        run(db, 'DELETE FROM saved_items WHERE user_id = ? AND target_type = ? AND target_id = ?', userId, type, id);
        if (type === 'thread') {
          setThreadState(db, id, userId, { starred: 0 });
          enqueueTwist(db, ws, { kind: 'thread_state', localId: id, op: 'set', userId, payload: { starred: false } });
          publishThreadState(deps, ws, id, userId);
        }
        emitSavedDeleted(deps, {
          user_id: userId, workspace_id: ws, target_type: type, target_id: id,
          thread_id: target.type === 'message' ? null : target.thread.id, conversation_id: target.type === 'message' ? target.conversation.id : null,
        });
        if (row?.reminded_at != null && row.thread_id != null) clearReminderReason(deps, userId, row.thread_id, ws);
      });
      return { body: { ok: true as const } };
    },
  });

  return [list, save, unsave];
}
