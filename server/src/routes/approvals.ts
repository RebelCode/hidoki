import { z } from 'zod';
import { noteAudit } from '../api/audit.ts';
import { cursorParam, decodeCursor, limitParam, listSchema, page, parseQuery } from '../api/lists.ts';
import { insufficientScope } from '../api/boundary.ts';
import { problem } from '../api/problems.ts';
import { defineRoute, type HandlerContext, type RouteEntry } from '../api/registry.ts';
import { all, now, one, run } from '../db/db.ts';
import { notFound } from '../errors.ts';
import type { Deps } from '../http.ts';
import { canSeeChannel, canSeeConversation, canSeeThread, isAdmin } from '../permissions.ts';
import { checkGroups } from './threads.ts';
import { hasScope } from '../auth/credentials.ts';
import {
  APPROVAL_TTL_SEC, DECIDE_OPERATION, KIND_SCOPES, POLICY_KINDS, notificationView, MAX_APPROVAL_TTL_SEC, approvalJson, approvalTarget, canSeeApproval, createCustomApproval,
  decisionMade, emitDecided, executeApproval, expireDue, getApproval, getPolicy, isApprover, policyJson, readOneTap, refreshApproval, seesPlace, spendOneTap, type ApprovalRow, type Approvers,
  type Place,
  type PolicyRow,
} from '../services/approvals.ts';

// Approvals and approval policies (API-SPEC 3.12). Deciding is session-only and needs a fresh
// session; policies are an admin's, from a session, so no agent can lift its own gate.

const id = z.coerce.number().int().positive();
const int = () => z.number().int();
const approvalSchema = () => z.looseObject({
  object: z.literal('approval'), id: int(), workspaceId: int(), kind: z.enum(['gated', 'custom']), highImpact: z.boolean(),
  status: z.enum(['pending', 'approved', 'denied', 'expired', 'cancelled', 'executing', 'executed', 'failed']),
  title: z.string(), body: z.string().nullable(), command: z.unknown(), commandHash: z.string(), requestedBy: int(),
  threadId: int().nullable(), channelId: int().nullable(), conversationId: int().nullable(), createdAt: int(), expiresAt: int(),
  decidedBy: int().nullable(), decidedAt: int().nullable(), note: z.string().nullable(), result: z.unknown(),
});
const policySchema = () => z.looseObject({
  object: z.literal('approval_policy'), id: int(), workspaceId: int(), kind: z.enum(POLICY_KINDS),
  channelId: int().nullable(), conversationId: int().nullable(), createdAt: int(),
});
const approversInput = z.object({
  users: z.array(z.number().int().positive()).max(50).optional(),
  groups: z.array(z.number().int().positive()).max(20).optional(),
  admins: z.boolean().optional(),
}).strict();

type Ctx = Pick<HandlerContext<any, any, any>, 'deps' | 'user' | 'credential' | 'authorize'>;

// Approval JSON names a move's destination only to a caller who can see it.
const viewerOf = (ctx: Pick<Ctx, 'deps' | 'user'>) => ({ db: ctx.deps.db, userId: ctx.user!.id });

const memberOf = (deps: Deps, workspaceId: number, userId: number) =>
  !!one(deps.db, 'SELECT 1 FROM workspace_users WHERE workspace_id = ? AND user_id = ? AND removed = 0', workspaceId, userId);

// The approval, current (expired if overdue), visible to the caller and inside the credential's limits; 404 otherwise.
function loadApproval(ctx: Ctx, approvalId: number): ApprovalRow {
  const a = refreshApproval(ctx.deps, approvalId);
  if (!a || !canSeeApproval(ctx.deps.db, a, ctx.user!.id)) throw notFound('Approval not found');
  ctx.authorize(approvalTarget(a));
  return a;
}

// Named people must be humans in the workspace who can see where the request sits; an empty rule
// falls back to the workspace's admins (and only those who can see the place ever decide).
function checkApprovers(deps: Deps, workspaceId: number, a: Approvers | undefined, fallback: Approvers, place: Place): Approvers {
  if (!a || (!a.users?.length && !a.groups?.length && !a.admins)) return fallback;
  for (const u of a.users ?? []) {
    const ok = one(deps.db, "SELECT 1 FROM users u JOIN workspace_users wu ON wu.user_id = u.id AND wu.workspace_id = ? AND wu.removed = 0 WHERE u.id = ? AND u.removed = 0 AND u.kind = 'human'", workspaceId, u);
    if (!ok) throw problem('validation', { detail: 'Approvers must be people in this workspace', errors: [{ pointer: '/approvers/users', detail: 'User ' + u + " isn't a person in this workspace", code: 'not_a_member' }] });
    if (!seesPlace(deps.db, place, u)) {
      throw problem('validation', { detail: 'Approvers must be able to see where the request sits', errors: [{ pointer: '/approvers/users', detail: 'User ' + u + " can't see this place", code: 'cannot_see_place' }] });
    }
  }
  return { users: [...new Set(a.users ?? [])], groups: checkGroups(deps.db, workspaceId, a.groups ?? []), admins: a.admins === true };
}

const conflict = (code: string, detail: string) => problem('conflict', { code, detail });

const listApprovals = defineRoute({
  operationId: 'listApprovals',
  method: 'GET',
  path: '/workspaces/:ws/approvals',
  summary: 'List the approvals the caller can see, newest first',
  tags: ['approvals'],
  scopes: ['approvals:request'],
  params: z.object({ ws: id }),
  query: z.object({}).passthrough(),
  responses: { 200: listSchema(approvalSchema()) },
  handler: (ctx) => {
    const { deps, input, c } = ctx;
    const ws = input.params.ws;
    const user = ctx.user!;
    if (!memberOf(deps, ws, user.id)) throw notFound('Workspace not found');
    ctx.authorize({ workspaceId: ws });
    const q = parseQuery(z.object({
      limit: limitParam,
      cursor: cursorParam,
      status: z.enum(['pending', 'approved', 'denied', 'expired', 'cancelled', 'executing', 'executed', 'failed']).optional(),
      role: z.enum(['approver', 'requester', 'any']).default('any'),
      threadId: z.coerce.number().int().positive().optional(),
      conversationId: z.coerce.number().int().positive().optional(),
    }), c.req.query());
    expireDue(deps, ws);
    const filters = { ws, status: q.status ?? null, role: q.role, threadId: q.threadId ?? null, conversationId: q.conversationId ?? null };
    const cursor = decodeCursor(q.cursor, filters, ['number']);
    const where = ['workspace_id = ?'];
    const params: (number | string)[] = [ws];
    if (q.status) (where.push('status = ?'), params.push(q.status));
    if (q.threadId) (where.push('thread_id = ?'), params.push(q.threadId));
    if (q.conversationId) (where.push('conversation_id = ?'), params.push(q.conversationId));
    if (q.role === 'requester') (where.push('requested_by = ?'), params.push(user.id));
    // The caller's view and the credential's channel list first, then the role.
    const keep = (a: ApprovalRow) => {
      if (!canSeeApproval(deps.db, a, user.id)) return false;
      const cr = ctx.credential;
      if (cr?.channelIds && !(a.channel_id != null && cr.channelIds.includes(a.channel_id))) return false;
      if (q.role === 'approver') return a.requested_by !== user.id && isApprover(deps.db, a, user.id);
      return true;
    };
    // Visibility is per row, so read in batches until the page fills.
    const rows: ApprovalRow[] = [];
    let before = cursor ? (cursor[0] as number) : Number.MAX_SAFE_INTEGER;
    for (let batch = 0; batch < 20 && rows.length <= q.limit; batch++) {
      const chunk = all<ApprovalRow>(deps.db, 'SELECT * FROM approvals WHERE ' + where.join(' AND ') + ' AND id < ? ORDER BY id DESC LIMIT 200', ...params, before);
      for (const a of chunk) if (keep(a)) rows.push(a);
      if (chunk.length < 200) break;
      before = chunk.at(-1)!.id;
    }
    return { body: page(rows.slice(0, q.limit + 1), q.limit, (a) => [a.id], filters, (a) => approvalJson(a, viewerOf(ctx))) };
  },
});

const getOne = defineRoute({
  operationId: 'getApproval',
  method: 'GET',
  path: '/approvals/:id',
  summary: 'Read an approval: its status, the exact command and the result',
  tags: ['approvals'],
  // approvals:request, or none for the credential whose gated write made it, so a writer can poll
  // the approvalId it was given. Without the scope, a missing id and someone else's look the same.
  mcp: true,
  params: z.object({ id }),
  responses: { 200: approvalSchema() },
  handler: (ctx) => {
    const { credential } = ctx;
    const approvalId = ctx.input.params.id;
    if (credential && !hasScope(credential, 'approvals:request')
      && !(credential.id != null && one(ctx.deps.db, 'SELECT 1 FROM approvals WHERE id = ? AND credential_id = ?', approvalId, credential.id))) {
      throw insufficientScope(['approvals:request']);
    }
    return { body: approvalJson(loadApproval(ctx, approvalId), viewerOf(ctx)) };
  },
});

const create = defineRoute({
  operationId: 'createApproval',
  method: 'POST',
  path: '/workspaces/:ws/approvals',
  summary: 'Ask people to approve something done outside Hidoki; the command is stored exactly as sent',
  tags: ['approvals'],
  scopes: ['approvals:request'],
  idempotent: true,
  mcp: true,
  params: z.object({ ws: id }),
  body: z.object({
    title: z.string().trim().min(1).max(300),
    body: z.string().max(10_000).optional(),
    command: z.json(),
    approvers: approversInput.optional(),
    expiresIn: z.number().int().min(60).max(MAX_APPROVAL_TTL_SEC).optional(),
    threadId: z.number().int().positive().optional(),
    conversationId: z.number().int().positive().optional(),
  }).refine((b) => !(b.threadId && b.conversationId), { message: 'Give a threadId or a conversationId, not both', path: ['conversationId'] }),
  responses: { 202: approvalSchema() },
  handler: (ctx) => {
    const { deps, input } = ctx;
    const user = ctx.user!;
    const ws = input.params.ws;
    if (!memberOf(deps, ws, user.id)) throw notFound('Workspace not found');
    const b = input.body;
    if (JSON.stringify(b.command).length > 64 * 1024) throw problem('too-large', { detail: 'The command is over 64 KB' });
    let channelId: number | null = null;
    if (b.threadId) {
      const t = one<{ channel_id: number; workspace_id: number }>(deps.db, 'SELECT channel_id, workspace_id FROM threads WHERE id = ? AND deleted = 0', b.threadId);
      if (!t || t.workspace_id !== ws || !canSeeThread(deps.db, user.id, b.threadId)) throw notFound('Thread not found');
      channelId = t.channel_id;
    }
    if (b.conversationId) {
      const conv = one<{ workspace_id: number }>(deps.db, 'SELECT workspace_id FROM conversations WHERE id = ?', b.conversationId);
      if (!conv || conv.workspace_id !== ws || !canSeeConversation(deps.db, user.id, b.conversationId)) throw notFound('Conversation not found');
    }
    ctx.authorize({ workspaceId: ws, channelId, conversationId: b.conversationId ?? null });
    const owner = one<{ owner_id: number | null }>(deps.db, 'SELECT owner_id FROM agents WHERE user_id = ?', user.id)?.owner_id ?? null;
    const approvers = checkApprovers(deps, ws, b.approvers, owner != null ? { users: [owner], admins: true } : { admins: true },
      { threadId: b.threadId ?? null, conversationId: b.conversationId ?? null });
    const a = createCustomApproval(deps, ctx, {
      workspaceId: ws, title: b.title, body: b.body ?? null, command: b.command, approvers, expiresIn: b.expiresIn ?? APPROVAL_TTL_SEC,
      threadId: b.threadId ?? null, channelId, conversationId: b.conversationId ?? null,
    });
    // 202 like a gated call: the request waits on a person (MCP answers pending_approval).
    return { status: 202, body: approvalJson(a, viewerOf(ctx)), headers: { location: '/api/v1/approvals/' + a.id } };
  },
});

const decide = defineRoute({
  operationId: DECIDE_OPERATION,
  method: 'POST',
  path: '/approvals/:id/decision',
  summary: 'Approve or deny, naming the command hash the card showed; a gated command runs at once',
  tags: ['approvals'],
  sessionOnly: true,
  params: z.object({ id }),
  // source: 'notification' when a notification's button sent it. Such an approve is refused unless the
  // notification showed everything the request would do.
  body: z.object({
    decision: z.enum(['approve', 'deny']), commandHash: z.string().min(1).max(200), note: z.string().max(2000).optional(),
    source: z.enum(['card', 'notification']).optional(),
    // The token the notification carried; a decision from a notification needs it.
    token: z.string().max(1000).optional(),
  }),
  responses: { 200: approvalSchema() },
  handler: async (ctx) => {
    const { deps, input } = ctx;
    const user = ctx.user!;
    const a = loadApproval(ctx, input.params.id);
    const status = input.body.decision === 'approve' ? 'approved' : 'denied';
    if (a.requested_by === user.id) throw problem('forbidden', { code: 'requester_cannot_decide', detail: "You can't decide your own request" });
    if (!isApprover(deps.db, a, user.id)) throw problem('forbidden', { code: 'not_an_approver', detail: "You're not one of this request's approvers" });
    if (input.body.commandHash !== a.command_hash) throw conflict('command_changed', "The command changed since you saw it; reload the card and decide again");
    const fromNotification = input.body.source === 'notification' ? readOneTap(deps.db, input.body.token, a, user.id) : null;
    if (input.body.source === 'notification' && !fromNotification) {
      throw conflict('review_required', "This notification can't decide any more; open the request to decide");
    }
    if (input.body.source === 'notification' && status === 'approved' && !notificationView(a).oneTap) {
      throw conflict('review_required', "The notification doesn't show all of this request; open it to approve");
    }
    if (a.status === 'expired') throw conflict('approval_expired', 'This request expired');
    if (a.status === 'cancelled') throw conflict('approval_cancelled', 'This request was withdrawn');
    if (a.status !== 'pending') {
      // A retry of the same decision by the same person: say where it stands, and run it if it's still due.
      const same = a.decided_by === user.id && (status === 'denied' ? a.status === 'denied' : a.status !== 'denied');
      if (!same) throw conflict('already_decided', 'Someone already decided this request');
      return { body: approvalJson(a.kind === 'gated' && a.status === 'approved' ? await executeApproval(deps, a.id) : a, viewerOf(ctx)) };
    }
    const decided = ctx.mutate(approvalTarget(a), () => {
      if (fromNotification && !spendOneTap(deps.db, fromNotification.nonce, fromNotification.expiresAt)) {
        throw conflict('review_required', "This notification can't decide any more; open the request to decide");
      }
      const t = now();
      const changed = Number(run(deps.db,
        "UPDATE approvals SET status = ?, decided_by = ?, decided_at = ?, decided_session = ?, note = ?, updated_at = ?, finished_at = CASE WHEN ? = 'denied' THEN ? END WHERE id = ? AND status = 'pending' AND command_hash = ?",
        status, user.id, t, ctx.credential!.tokenHash.slice(0, 16), input.body.note ?? null, t, status, t, a.id, a.command_hash).changes);
      if (!changed) throw conflict('already_decided', 'Someone already decided this request');
      noteAudit(ctx.requestId, { approvalId: a.id, changes: { status: [a.status, status] } });
      const row = getApproval(deps.db, a.id)!;
      decisionMade(deps, row, user.id);
      return row;
    });
    if (decided.kind === 'gated' && decided.status === 'approved') return { body: approvalJson(await executeApproval(deps, decided.id), viewerOf(ctx)) };
    return { body: approvalJson(decided, viewerOf(ctx)) };
  },
});

// The requester's own moves on a custom approval: claim it once after approval, report the outcome, or withdraw it.
function loadOwn(ctx: Ctx, approvalId: number): ApprovalRow {
  const a = loadApproval(ctx, approvalId);
  if (a.requested_by !== ctx.user!.id) throw notFound('Approval not found');
  return a;
}

const claim = defineRoute({
  operationId: 'claimApproval',
  method: 'POST',
  path: '/approvals/:id/claim',
  summary: 'Claim an approved custom request once; returns the stored command and its execution key',
  tags: ['approvals'],
  scopes: ['approvals:request'],
  params: z.object({ id }),
  responses: { 200: z.object({ approval: approvalSchema(), command: z.unknown(), executionKey: z.string() }) },
  handler: (ctx) => {
    const { deps } = ctx;
    const a = loadOwn(ctx, ctx.input.params.id);
    if (a.kind !== 'custom') throw conflict('not_custom', 'A gated request runs on approval; there is nothing to claim');
    const claimed = ctx.mutate(approvalTarget(a), () => {
      const t = now();
      if (!Number(run(deps.db, "UPDATE approvals SET status = 'executing', executing_at = ?, updated_at = ? WHERE id = ? AND status = 'approved'", t, t, a.id).changes)) {
        const current = getApproval(deps.db, a.id)!;
        throw conflict('not_claimable', current.status === 'pending' ? "This request hasn't been approved yet" : 'This request was already claimed or decided');
      }
      noteAudit(ctx.requestId, { approvalId: a.id, changes: { status: ['approved', 'executing'] } });
      return getApproval(deps.db, a.id)!;
    });
    return { body: { approval: approvalJson(claimed, viewerOf(ctx)), command: approvalJson(claimed, viewerOf(ctx)).command, executionKey: 'apr_' + a.id } };
  },
});

const result = defineRoute({
  operationId: 'reportApprovalResult',
  method: 'POST',
  path: '/approvals/:id/result',
  summary: 'Report how a claimed custom request went',
  tags: ['approvals'],
  scopes: ['approvals:request'],
  params: z.object({ id }),
  body: z.object({ status: z.enum(['executed', 'failed']), result: z.json().optional() }),
  responses: { 200: approvalSchema() },
  handler: (ctx) => {
    const { deps, input } = ctx;
    const a = loadOwn(ctx, input.params.id);
    if (JSON.stringify(input.body.result ?? null).length > 64 * 1024) throw problem('too-large', { detail: 'The result is over 64 KB' });
    const done = ctx.mutate(approvalTarget(a), () => {
      const t = now();
      if (!Number(run(deps.db, "UPDATE approvals SET status = ?, result = ?, finished_at = ?, updated_at = ? WHERE id = ? AND status = 'executing' AND kind = 'custom'",
        input.body.status, JSON.stringify(input.body.result ?? null), t, t, a.id).changes)) {
        throw conflict('not_claimed', 'Claim the request before reporting its result');
      }
      noteAudit(ctx.requestId, { approvalId: a.id, changes: { status: ['executing', input.body.status] } });
      const row = getApproval(deps.db, a.id)!;
      emitDecided(deps, row, 'approval.executed');
      return row;
    });
    return { body: approvalJson(done, viewerOf(ctx)) };
  },
});

const cancel = defineRoute({
  operationId: 'cancelApproval',
  method: 'POST',
  path: '/approvals/:id/cancel',
  summary: 'Withdraw a pending request',
  tags: ['approvals'],
  scopes: ['approvals:request'],
  params: z.object({ id }),
  responses: { 200: approvalSchema() },
  handler: (ctx) => {
    const { deps } = ctx;
    const a = loadOwn(ctx, ctx.input.params.id);
    const done = ctx.mutate(approvalTarget(a), () => {
      const t = now();
      if (!Number(run(deps.db, "UPDATE approvals SET status = 'cancelled', finished_at = ?, updated_at = ? WHERE id = ? AND status = 'pending'", t, t, a.id).changes)) {
        throw conflict('already_decided', 'Only a pending request can be withdrawn');
      }
      noteAudit(ctx.requestId, { approvalId: a.id, changes: { status: ['pending', 'cancelled'] } });
      const row = getApproval(deps.db, a.id)!;
      emitDecided(deps, row);
      return row;
    });
    return { body: approvalJson(done, viewerOf(ctx)) };
  },
});

function requireAdmin(deps: Deps, workspaceId: number, userId: number): void {
  if (!memberOf(deps, workspaceId, userId)) throw notFound('Workspace not found');
  if (!isAdmin(deps.db, workspaceId, userId)) throw problem('forbidden', { code: 'admin_required', detail: 'Only workspace admins manage approval policies' });
}

const listPolicies = defineRoute({
  operationId: 'listApprovalPolicies',
  method: 'GET',
  path: '/workspaces/:ws/approval-policies',
  summary: "List the workspace's approval policies",
  tags: ['approvals'],
  sessionOnly: true,
  params: z.object({ ws: id }),
  responses: { 200: listSchema(policySchema()) },
  handler: (ctx) => {
    const { deps, input } = ctx;
    requireAdmin(deps, input.params.ws, ctx.user!.id);
    const rows = all<PolicyRow>(deps.db, 'SELECT * FROM approval_policies WHERE workspace_id = ? ORDER BY id', input.params.ws)
      .filter((p) => seesPlace(deps.db, { channelId: p.channel_id, conversationId: p.conversation_id }, ctx.user!.id));
    return { body: { object: 'list' as const, data: rows.map(policyJson), nextCursor: null } };
  },
});

const createPolicy = defineRoute({
  operationId: 'createApprovalPolicy',
  method: 'POST',
  path: '/workspaces/:ws/approval-policies',
  summary: 'Make agents ask before posting, deleting, moving threads, changing channels or adding people, in one place or the whole workspace',
  tags: ['approvals'],
  sessionOnly: true,
  params: z.object({ ws: id }),
  // kind defaults to agent_post. A post policy names one channel or conversation, an invite policy
  // (adding people to conversations and channels) neither, and the others either one place or
  // neither for the whole workspace.
  body: z.object({
    kind: z.enum(POLICY_KINDS).default('agent_post'),
    channelId: z.number().int().positive().optional(),
    conversationId: z.number().int().positive().optional(),
    approvers: approversInput.optional(),
  }).refine((b) => !(b.channelId && b.conversationId), { message: 'Give at most one of channelId and conversationId', path: ['channelId'] })
    .refine((b) => KIND_SCOPES[b.kind].workspace || !!b.channelId || !!b.conversationId, { message: 'Give exactly one of channelId and conversationId', path: ['channelId'] })
    .refine((b) => KIND_SCOPES[b.kind].place || (!b.channelId && !b.conversationId), { message: 'This kind of policy covers the whole workspace; leave out channelId and conversationId', path: ['channelId'] }),
  responses: { 201: policySchema() },
  handler: (ctx) => {
    const { deps, input } = ctx;
    const user = ctx.user!;
    const ws = input.params.ws;
    requireAdmin(deps, ws, user.id);
    const b = input.body;
    // An admin gates only places they can see, so a policy can't disclose a private channel or DM.
    if (b.channelId && (one<{ w: number }>(deps.db, 'SELECT workspace_id AS w FROM channels WHERE id = ?', b.channelId)?.w !== ws || !canSeeChannel(deps.db, user.id, b.channelId))) {
      throw notFound('Channel not found');
    }
    if (b.conversationId && (one<{ w: number }>(deps.db, 'SELECT workspace_id AS w FROM conversations WHERE id = ?', b.conversationId)?.w !== ws
      || !canSeeConversation(deps.db, user.id, b.conversationId))) {
      throw notFound('Conversation not found');
    }
    const approvers = checkApprovers(deps, ws, b.approvers, { admins: true }, { channelId: b.channelId ?? null, conversationId: b.conversationId ?? null });
    const existing = b.channelId || b.conversationId
      ? one(deps.db, 'SELECT 1 FROM approval_policies WHERE kind = ? AND (channel_id = ? OR conversation_id = ?)', b.kind, b.channelId ?? -1, b.conversationId ?? -1)
      : one(deps.db, 'SELECT 1 FROM approval_policies WHERE kind = ? AND workspace_id = ? AND channel_id IS NULL AND conversation_id IS NULL', b.kind, ws);
    if (existing) throw conflict('policy_exists', 'A policy of this kind already covers this place');
    const policy = ctx.mutate({ type: 'approval_policy', workspaceId: ws, channelId: b.channelId ?? null, conversationId: b.conversationId ?? null }, () => {
      const res = run(deps.db, 'INSERT INTO approval_policies (workspace_id, kind, channel_id, conversation_id, approvers, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        ws, b.kind, b.channelId ?? null, b.conversationId ?? null, JSON.stringify(approvers), user.id, now());
      const id = Number(res.lastInsertRowid);
      noteAudit(ctx.requestId, { targetType: 'approval_policy', targetId: id });
      return getPolicy(deps.db, id)!;
    });
    return { status: 201, body: policyJson(policy) };
  },
});

const deletePolicy = defineRoute({
  operationId: 'deleteApprovalPolicy',
  method: 'DELETE',
  path: '/approval-policies/:id',
  summary: 'Remove an approval policy; pending requests stay as they are',
  tags: ['approvals'],
  sessionOnly: true,
  params: z.object({ id }),
  responses: { 200: z.object({ object: z.literal('approval_policy'), id: int(), deleted: z.literal(true) }) },
  handler: (ctx) => {
    const { deps, input } = ctx;
    const p = getPolicy(deps.db, input.params.id);
    if (!p || !memberOf(deps, p.workspace_id, ctx.user!.id) || !seesPlace(deps.db, { channelId: p.channel_id, conversationId: p.conversation_id }, ctx.user!.id)) {
      throw notFound('Policy not found');
    }
    requireAdmin(deps, p.workspace_id, ctx.user!.id);
    ctx.mutate({ type: 'approval_policy', id: p.id, workspaceId: p.workspace_id, channelId: p.channel_id, conversationId: p.conversation_id }, () => {
      run(deps.db, 'DELETE FROM approval_policies WHERE id = ?', p.id);
    });
    return { body: { object: 'approval_policy' as const, id: p.id, deleted: true as const } };
  },
});

export const approvalOperations: RouteEntry[] = [listApprovals, getOne, create, decide, claim, result, cancel, listPolicies, createPolicy, deletePolicy];
export default approvalOperations;

