import type { MiddlewareHandler } from 'hono';
import { z } from 'zod';
import type { Target } from '../api/boundary.ts';
import { decodeCursor, encodeCursor, limitParam, listSchema } from '../api/lists.ts';
import { problem } from '../api/problems.ts';
import { defineRoute, type HandlerContext } from '../api/registry.ts';
import { BRAND } from '../brand.ts';
import { all, one, type DB } from '../db/db.ts';
import type { Env } from '../http.ts';
import { canSeeConversation, canSeeThread } from '../permissions.ts';
import { canManageAgent, getAgent } from '../services/agents.ts';
import { requireConversation } from '../services/conversations.ts';
import {
  acknowledgeCancel, claimRun, finishRun, getRun, managesRun, reportProgress, requestCancel, runJson, runJsonFor, seesRun, settleRun, type RunRow,
} from '../services/dispatch.ts';
import { requireScope, requireThread, threadTarget } from './threads.ts';

// Runs (API-SPEC 3.12, P9): the agent claims a run, reports progress under its lease, and
// finishes it; a person stops it. The agent's owner or an admin may drive a run too, to clear one
// that's stuck. Run-linked writes elsewhere name the run in the Hidoki-Run header.

export const RUN_HEADER = `${BRAND.name}-Run`;

// Hidoki-Run: <run id>;gen=<generation> becomes the request's delegation, which the boundary checks.
export function runDelegation(): MiddlewareHandler<Env> {
  return async (c, next) => {
    const raw = c.req.header(RUN_HEADER);
    if (raw !== undefined) {
      const m = /^\s*(\d{1,15})\s*;\s*gen\s*=\s*(\d{1,15})\s*$/i.exec(raw);
      if (!m) {
        const message = `${RUN_HEADER} must look like "<run id>;gen=<generation>"`;
        throw problem('bad-request', { code: 'invalid_run_header', detail: message, legacy: { status: 400, code: 'invalid_run_header', message } });
      }
      c.set('delegation', { runId: Number(m[1]), generation: Number(m[2]) });
    }
    await next();
  };
}

const int = () => z.number().int();
const planStep = z.object({ title: z.string().trim().min(1).max(200), status: z.enum(['pending', 'in_progress', 'done', 'failed']) });
const runSchema = z.object({
  object: z.literal('run'), id: int(), agentId: int(), workspaceId: int(), trigger: z.string(),
  source: z.object({ type: z.string(), id: int() }).nullable(), threadId: int().nullable(), channelId: int().nullable(), conversationId: int().nullable(),
  status: z.enum(['pending', 'working', 'awaiting_input', 'completed', 'failed', 'cancelled', 'stale']), statusText: z.string(),
  plan: z.array(planStep).nullable(), cancelRequested: z.boolean(), chainDepth: int(), createdAt: int(), claimedAt: int().nullable(),
  finishedAt: int().nullable(), updatedAt: int(), generation: int().optional(), leaseUntil: int().nullable().optional(),
  cancelRequestedAt: int().nullable().optional(), parentRunId: int().nullable().optional(), triggeredBy: int().nullable().optional(),
});
const idParams = z.object({ id: z.coerce.number().int().positive() });
const generation = z.number().int().nonnegative();

type Ctx = Pick<HandlerContext<any, any, any>, 'deps' | 'user' | 'credential' | 'authorize'>;

const notFound = () => problem('not-found', { detail: 'Run not found' });
const runTarget = (r: RunRow): Target =>
  ({ type: 'run', id: r.id, workspaceId: r.workspace_id, channelId: r.channel_id, conversationId: r.conversation_id });
const readScope = (r: RunRow) => (r.conversation_id != null ? 'messages:read' : 'threads:read');

// The run as the caller may see it: everything for the agent and whoever manages it, status and
// plan for people who can see its thread or conversation, and 404 for everyone else.
function loadRun(ctx: Ctx, id: number): { r: RunRow; full: boolean } {
  const { db } = ctx.deps;
  const found = getRun(db, id);
  if (!found) throw notFound();
  const r = settleRun(db, found);
  const full = managesRun(db, r, ctx.user!.id);
  if (!full && !seesRun(db, r, ctx.user!.id)) throw notFound();
  ctx.authorize(runTarget(r));
  if (!full) requireScope(ctx.credential, readScope(r));
  return { r, full };
}

// Claim, progress, finish and the stop acknowledgement belong to whoever runs the agent.
function drivenRun(ctx: Ctx, id: number): RunRow {
  const { r, full } = loadRun(ctx, id);
  if (!full) throw notFound();
  return r;
}

const ACTIVE = "status IN ('pending', 'working', 'awaiting_input')";

function activeRuns(db: DB, where: string, id: number, userId: number) {
  return all<RunRow>(db, `SELECT * FROM runs WHERE ${where} = ? AND ${ACTIVE} ORDER BY id`, id)
    .map((r) => settleRun(db, r))
    .filter((r) => ['pending', 'working', 'awaiting_input'].includes(r.status))
    .map((r) => runJsonFor(db, r, userId)!);
}

// Open runs, then mentions and DMs the agent hasn't read, for agents that start from a cron or a CLI.
function agentInbox(db: DB, agentId: number, workspaceId: number, channelIds: readonly number[] | null) {
  const inChannels = (channelId: number) => !channelIds || channelIds.includes(channelId);
  // A channel-pinned key sees runs in its channels only, and no DM runs.
  const runs = all<RunRow>(db, `SELECT * FROM runs WHERE agent_id = ? AND ${ACTIVE} AND cancel_requested_at IS NULL ORDER BY id`, agentId)
    .filter((r) => (r.channel_id != null ? inChannels(r.channel_id) : !channelIds) && seesRun(db, r, agentId))
    .map((r) => settleRun(db, r)).filter((r) => ['pending', 'working', 'awaiting_input'].includes(r.status)).map((r) => runJson(r, true));
  const mentions = all<{ id: number; target_type: string; target_id: number; created_at: number; thread_id: number | null; channel_id: number | null;
    conversation_id: number | null; obj_index: number | null; read: number | null }>(db,
    `SELECT m.id, m.target_type, m.target_id, m.created_at,
       coalesce(c.thread_id, t.id) AS thread_id, coalesce(c.channel_id, t.channel_id) AS channel_id, cm.conversation_id,
       coalesce(c.obj_index, CASE WHEN t.id IS NOT NULL THEN 0 END, cm.obj_index) AS obj_index,
       coalesce(s.last_read_obj_index, cu.last_read_obj_index, -1) AS read
     FROM mentions m
     LEFT JOIN comments c ON m.target_type = 'comment' AND c.id = m.target_id AND c.deleted = 0
     LEFT JOIN threads t ON m.target_type = 'thread' AND t.id = m.target_id AND t.deleted = 0
     LEFT JOIN conversation_messages cm ON m.target_type = 'message' AND cm.id = m.target_id AND cm.deleted = 0
     LEFT JOIN thread_user_state s ON s.thread_id = coalesce(c.thread_id, t.id) AND s.user_id = m.user_id
     LEFT JOIN conversation_users cu ON cu.conversation_id = cm.conversation_id AND cu.user_id = m.user_id
     WHERE m.user_id = ? AND m.workspace_id = ? ORDER BY m.created_at DESC, m.id DESC LIMIT 200`, agentId, workspaceId)
    .filter((m) => m.obj_index != null && (m.read ?? -1) < m.obj_index)
    .filter((m) => m.thread_id != null
      ? canSeeThread(db, agentId, m.thread_id) && inChannels(m.channel_id!)
      : !channelIds && m.conversation_id != null && canSeeConversation(db, agentId, m.conversation_id))
    .map((m) => ({ targetType: m.target_type, targetId: m.target_id, threadId: m.thread_id, conversationId: m.conversation_id, createdAt: m.created_at }));
  const conversations = channelIds ? [] : all<{ id: number; last_obj_index: number; read: number }>(db,
    `SELECT cv.id, cv.last_obj_index, cu.last_read_obj_index AS read FROM conversation_users cu
     JOIN conversations cv ON cv.id = cu.conversation_id AND cv.workspace_id = ?
     WHERE cu.user_id = ? AND cu.last_read_obj_index < cv.last_obj_index ORDER BY cv.last_active_at DESC LIMIT 200`, workspaceId, agentId)
    .map((c) => ({ conversationId: c.id, lastObjIndex: c.last_obj_index, lastReadObjIndex: c.read }));
  return { object: 'agent_inbox' as const, runs, mentions, conversations };
}

const listBody = { 200: listSchema(runSchema) };

export default [
  defineRoute({
    operationId: 'getRun',
    method: 'GET',
    path: '/runs/:id',
    summary: 'Get a run',
    tags: ['runs'],
    scopes: ['runs:write'],
    stability: 'beta',
    params: idParams,
    responses: { 200: runSchema },
    handler: (ctx) => {
      const { r } = loadRun(ctx, ctx.input.params.id);
      return { body: runJsonFor(ctx.deps.db, r, ctx.user!.id)! };
    },
  }),

  defineRoute({
    operationId: 'listAgentRuns',
    method: 'GET',
    path: '/agents/:id/runs',
    summary: "List an agent's runs, newest first",
    tags: ['runs'],
    scopes: ['runs:write'],
    stability: 'beta',
    params: idParams,
    query: z.object({ status: z.enum(['active', 'all']).default('all'), limit: limitParam, cursor: z.string().max(1000).optional() }),
    responses: listBody,
    handler: (ctx) => {
      const { db } = ctx.deps;
      const user = ctx.user!;
      const agent = getAgent(db, ctx.input.params.id);
      const self = user.id === ctx.input.params.id;
      if (!agent || !(self || ((user as { kind?: string }).kind === 'human' && canManageAgent(db, agent, user.id)))) throw problem('not-found', { detail: 'Agent not found' });
      ctx.authorize({ workspaceId: agent.workspace_id });
      const q = ctx.input.query;
      const filters = { agentId: agent.user_id, status: q.status };
      const before = decodeCursor(q.cursor, filters, ['number']) as number[] | null;
      // A channel-pinned key sees runs in its channels only, and no DM runs, as in the inbox.
      const pinned = ctx.credential?.channelIds ?? null;
      const rows = all<RunRow>(db,
        `SELECT * FROM runs WHERE agent_id = ? ${q.status === 'active' ? `AND ${ACTIVE}` : ''} ${pinned ? 'AND channel_id IN (SELECT value FROM json_each(?))' : ''}
         ${before ? 'AND id < ?' : ''} ORDER BY id DESC LIMIT ?`,
        agent.user_id, ...(pinned ? [JSON.stringify(pinned)] : []), ...(before ? [before[0]!] : []), q.limit + 1).map((r) => settleRun(db, r));
      const page = rows.slice(0, q.limit);
      const next = rows.length > q.limit ? encodeCursor([page.at(-1)!.id], filters) : null;
      // The agent may have lost a channel or DM since the run began; a page can come back short of the limit.
      return { body: { object: 'list' as const, data: page.filter((r) => seesRun(db, r, agent.user_id)).map((r) => runJson(r, true)), nextCursor: next } };
    },
  }),

  defineRoute({
    operationId: 'listThreadRuns',
    method: 'GET',
    path: '/threads/:id/runs',
    summary: "List the agent runs open in a thread, for the run chips under its posts",
    tags: ['runs'],
    scopes: ['threads:read'],
    stability: 'beta',
    params: idParams,
    responses: listBody,
    handler: (ctx) => {
      const { db } = ctx.deps;
      const thread = requireThread(db, ctx.user!.id, ctx.input.params.id);
      ctx.authorize(threadTarget(thread));
      return { body: { object: 'list' as const, data: activeRuns(db, 'thread_id', thread.id, ctx.user!.id), nextCursor: null } };
    },
  }),

  defineRoute({
    operationId: 'listConversationRuns',
    method: 'GET',
    path: '/conversations/:id/runs',
    summary: 'List the agent runs open in a conversation',
    tags: ['runs'],
    scopes: ['messages:read'],
    stability: 'beta',
    params: idParams,
    responses: listBody,
    handler: (ctx) => {
      const { db } = ctx.deps;
      const conv = requireConversation(db, ctx.user!.id, ctx.input.params.id);
      ctx.authorize({ type: 'conversation', id: conv.id, workspaceId: conv.workspace_id, conversationId: conv.id });
      return { body: { object: 'list' as const, data: activeRuns(db, 'conversation_id', conv.id, ctx.user!.id), nextCursor: null } };
    },
  }),

  defineRoute({
    operationId: 'claimRun',
    method: 'POST',
    path: '/runs/:id/claim',
    summary: 'Claim a pending run and take a 60-second lease on it',
    tags: ['runs'],
    scopes: ['runs:write'],
    stability: 'beta',
    params: idParams,
    body: z.object({}),
    responses: { 200: runSchema },
    problems: ['conflict', 'not-found'],
    handler: (ctx) => {
      const r = drivenRun(ctx, ctx.input.params.id);
      const claimed = ctx.mutate(runTarget(r), () => claimRun(ctx.deps.db, r.id));
      return { body: runJson(claimed, true) };
    },
  }),

  defineRoute({
    operationId: 'reportRunProgress',
    method: 'POST',
    path: '/runs/:id/progress',
    summary: 'Report status and plan, renewing the lease; or say the run waits for input',
    tags: ['runs'],
    scopes: ['runs:write'],
    mcp: true,
    stability: 'beta',
    params: idParams,
    body: z.object({
      generation,
      statusText: z.string().trim().max(500).optional(),
      plan: z.array(planStep).max(50).nullable().optional(),
      awaitingInput: z.boolean().optional(),
    }),
    responses: { 200: runSchema },
    problems: ['stale-run', 'not-found'],
    handler: (ctx) => {
      const r = drivenRun(ctx, ctx.input.params.id);
      const { generation: gen, ...progress } = ctx.input.body;
      const updated = ctx.mutate(runTarget(r), () => reportProgress(ctx.deps.db, r, gen, progress));
      return { body: runJson(updated, true) };
    },
  }),

  defineRoute({
    operationId: 'finishRun',
    method: 'POST',
    path: '/runs/:id/finish',
    summary: 'Finish a run as completed or failed',
    tags: ['runs'],
    scopes: ['runs:write'],
    stability: 'beta',
    params: idParams,
    body: z.object({ generation, status: z.enum(['completed', 'failed']), statusText: z.string().trim().max(500).optional() }),
    responses: { 200: runSchema },
    problems: ['stale-run', 'not-found'],
    handler: (ctx) => {
      const r = drivenRun(ctx, ctx.input.params.id);
      const { generation: gen, ...outcome } = ctx.input.body;
      const done = ctx.mutate(runTarget(r), () => finishRun(ctx.deps.db, r, gen, outcome));
      return { body: runJson(done, true) };
    },
  }),

  defineRoute({
    operationId: 'stopRun',
    method: 'POST',
    path: '/runs/:id/cancel',
    summary: 'Stop a run: its writes are refused at once, and it ends when the agent acknowledges or its lease lapses',
    tags: ['runs'],
    scopes: ['runs:write'],
    stability: 'beta',
    params: idParams,
    body: z.object({}),
    responses: { 200: runSchema },
    handler: (ctx) => {
      const { r } = loadRun(ctx, ctx.input.params.id);
      if ((ctx.user as { kind?: string }).kind !== 'human') throw problem('forbidden', { detail: 'People stop runs; an agent finishes its own' });
      const stopped = ctx.mutate(runTarget(r), () => requestCancel(ctx.deps.db, r, ctx.user!.id));
      return { body: runJsonFor(ctx.deps.db, stopped, ctx.user!.id)! };
    },
  }),

  defineRoute({
    operationId: 'acknowledgeRunCancel',
    method: 'POST',
    path: '/runs/:id/cancelled',
    summary: 'Acknowledge a stop: the run ends cancelled',
    tags: ['runs'],
    scopes: ['runs:write'],
    stability: 'beta',
    params: idParams,
    body: z.object({ generation: generation.optional() }),
    responses: { 200: runSchema },
    problems: ['conflict', 'stale-run', 'not-found'],
    handler: (ctx) => {
      const r = drivenRun(ctx, ctx.input.params.id);
      const done = ctx.mutate(runTarget(r), () => acknowledgeCancel(ctx.deps.db, r, ctx.input.body.generation));
      return { body: runJson(done, true) };
    },
  }),

  defineRoute({
    operationId: 'getAgentInbox',
    method: 'GET',
    path: '/agents/me/inbox',
    summary: "The calling agent's open runs, unread mentions and unread DMs",
    tags: ['runs'],
    scopes: ['inbox:read'],
    mcp: true,
    stability: 'beta',
    responses: {
      200: z.object({
        object: z.literal('agent_inbox'),
        runs: z.array(runSchema),
        mentions: z.array(z.object({ targetType: z.string(), targetId: int(), threadId: int().nullable(), conversationId: int().nullable(), createdAt: int() })),
        conversations: z.array(z.object({ conversationId: int(), lastObjIndex: int(), lastReadObjIndex: int() })),
      }),
    },
    handler: (ctx) => {
      const { db } = ctx.deps;
      const user = ctx.user!;
      const agent = (user as { kind?: string }).kind === 'agent' ? one<{ workspace_id: number }>(db, 'SELECT workspace_id FROM agents WHERE user_id = ?', user.id) : undefined;
      if (!agent) throw problem('not-found', { detail: 'Only an agent has an agent inbox' });
      ctx.authorize({ workspaceId: agent.workspace_id });
      return { body: agentInbox(db, user.id, agent.workspace_id, ctx.credential?.channelIds ?? null) };
    },
  }),
];
