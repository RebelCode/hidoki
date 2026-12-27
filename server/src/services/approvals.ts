import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Boundary, Delegation, MutationContext, Operation, Target } from '../api/boundary.ts';
import { ensureAuditKey, freshAuditScope, noteAudit } from '../api/audit.ts';
import { problem, problemBody, toProblem } from '../api/problems.ts';
import { callOperation, onNeedsApproval, registeredRoutes, type ApprovalRequest, type HandlerContext, type Result, type RouteEntry } from '../api/registry.ts';
import { CURRENT_VERSION } from '../api/versions.ts';
import type { Credential, Resource, StoredKind } from '../auth/credentials.ts';
import { isFresh, reauthRequired } from '../auth/fresh.ts';
import { newRequestId } from '../auth/middleware.ts';
import { legacyRetired } from '../auth/sessions.ts';
import { all, jsonParse, now, one, run, type DB } from '../db/db.ts';
import { BRAND } from '../brand.ts';
import type { UserRow } from '../db/rows.ts';
import { HttpError } from '../errors.ts';
import type { Api, Deps } from '../http.ts';
import { canSeeConversation, canSeeThread, canTakeRuns, canSeeChannel, isAdmin, visibleUserIdsForChannel, visibleUserIdsForConversation, visibleUserIdsForThread } from '../permissions.ts';
import { agentOwner } from './agents.ts';
import { eventLogFor } from './event-log.ts';
import { groupMemberIds } from './notify.ts';
import { deliverPush, publishNotification, type PushPayload } from './push.ts';
import { onEndpointDisabled } from './webhook-delivery.ts';
import { fireTrigger, getRun, reportProgress, staleRun } from './dispatch.ts';

// Approvals (API-SPEC 3.12). Approval belongs to the operation: a boundary check answers
// needs-approval for an agent posting where a policy gates it, the registry hands the validated
// call here, and it's stored as an exact, immutable command. A person decides from a fresh session,
// and the server runs that command once, as the agent, after rechecking the agent's authority.

export const APPROVAL_TTL_SEC = 24 * 3600;
export const MAX_APPROVAL_TTL_SEC = 7 * 24 * 3600;
// A gated execution that never finished (the process died mid-way) is retried after this long.
const STUCK_EXECUTION_SEC = 60;
// A run that has called an outside service (checkWrite in the executor marks it) is never run again:
// the issue or page may exist already. Past this it's taken as lost (a restart) and marked failed.
// It's well past the longest such call (a model draft, then GitHub or Notion).
const OUTSIDE_STUCK_SEC = 600;
// Phase 1 has one policy kind: an agent posting in a given channel or conversation. Posting covers
// every operation that writes or moves content into the place, so an approved post can't be
// edited into something else, nor a thread moved in from an ungated channel. For a move the
// boundary sees both the destination and the source.
export const POSTING_OPERATIONS: ReadonlySet<string> = new Set([
  'createThread', 'createComment', 'createMessage', 'updateThread', 'updateComment', 'updateMessage', 'moveThread', 'bulkMoveThreads',
  // Renaming a conversation or adding people to it posts a system message there.
  'updateConversation', 'addConversationUsers',
  // So does filing a GitHub issue from a thread or saving its notes to Notion, and each sends the
  // thread's content outside, so a held call reaches neither service until it's approved.
  'createThreadGithubIssue', 'saveThreadToNotion',
  // Send later: scheduling (or rescheduling, or sending at once) a post is held like the post itself.
  'createScheduledPost', 'updateScheduledPost', 'sendScheduledPostNow',
  // Recurring threads post as their author on a schedule, and a template posts a thread now.
  'createRecurringThread', 'updateRecurringThread', 'postRecurringThreadNow', 'postThreadFromTemplate',
  // Follow-ups: asking someone to do something about a post (or changing who, when or whether it's
  // done) is held like a post, so an agent can't create one, nor an AI suggestion become one, without
  // the policy's approvers.
  'createFollowUp', 'updateFollowUp',
]);
// Phase 2 adds kinds beyond posting. A post policy sits on one channel or conversation; delete, move
// and channel-change policies on one place or the whole workspace; an invite policy on the
// workspace. An operation can fall under several kinds; the first kind in this order with a policy
// for the place gates it, and within a kind the place's own policy comes before the workspace's.
export const POLICY_KINDS = ['agent_post', 'agent_delete', 'agent_move', 'agent_channel', 'agent_invite'] as const;
export type PolicyKind = (typeof POLICY_KINDS)[number];
export const KIND_OPERATIONS: Record<PolicyKind, readonly string[]> = {
  agent_post: [...POSTING_OPERATIONS],
  // Deleting a channel is admin-only and an agent can't be an admin, so it isn't here: the gate
  // would only store a request naming a channel (maybe a private one) that could never run.
  agent_delete: ['deleteThread', 'deleteComment', 'deleteMessage'],
  agent_move: ['moveThread', 'bulkMoveThreads'],
  agent_channel: ['updateChannel', 'archiveChannel', 'unarchiveChannel', 'setChannelMembers'],
  // Workspace invites are admin-only and an agent can't be an admin, so for agents inviting means
  // adding people to a conversation or a channel.
  agent_invite: ['addConversationUsers', 'setChannelMembers'],
};
// Where each kind's policy can sit.
export const KIND_SCOPES: Record<PolicyKind, { place: boolean; workspace: boolean }> = {
  agent_post: { place: true, workspace: false },
  agent_delete: { place: true, workspace: true },
  agent_move: { place: true, workspace: true },
  agent_channel: { place: true, workspace: true },
  agent_invite: { place: false, workspace: true },
};
export const GATED_OPERATIONS: ReadonlySet<string> = new Set(Object.values(KIND_OPERATIONS).flat());
// Deleting and inviting are high-impact (API-SPEC 3.12): the approver decides from the card, never
// with one tap on a notification. Adding people to a conversation shows them its history.
export const HIGH_IMPACT_OPERATIONS: ReadonlySet<string> = new Set(['deleteThread', 'deleteComment', 'deleteMessage', 'addConversationUsers']);
const OBJECT_OF: Record<string, string> = {
  createThread: 'thread', updateThread: 'thread', moveThread: 'thread', createComment: 'comment', updateComment: 'comment',
  createMessage: 'message', updateMessage: 'message', updateConversation: 'conversation', addConversationUsers: 'conversation',
  deleteThread: 'thread', deleteComment: 'comment', deleteMessage: 'message', updateChannel: 'channel',
  setChannelMembers: 'channel', archiveChannel: 'channel', unarchiveChannel: 'channel', bulkMoveThreads: 'channel',
  createThreadGithubIssue: 'github_issue', saveThreadToNotion: 'thread',
  createScheduledPost: 'scheduled_post', updateScheduledPost: 'scheduled_post', sendScheduledPostNow: 'scheduled_post',
  createRecurringThread: 'recurring_thread', updateRecurringThread: 'recurring_thread', postRecurringThreadNow: 'thread', postThreadFromTemplate: 'thread',
  createFollowUp: 'follow_up', updateFollowUp: 'follow_up',
};
export const DECIDE_OPERATION = 'decideApproval';

export type Approvers = { users?: number[]; groups?: number[]; admins?: boolean };
export type ApprovalStatus = 'pending' | 'approved' | 'denied' | 'expired' | 'cancelled' | 'executing' | 'executed' | 'failed';

export type PolicyRow = {
  id: number; workspace_id: number; kind: PolicyKind; channel_id: number | null; conversation_id: number | null; approvers: string;
  created_by: number | null; created_at: number;
};

export type ApprovalRow = {
  id: number; workspace_id: number; requested_by: number; credential_id: number | null; run_id: number | null; run_generation: number | null;
  delegation: string | null; kind: 'gated' | 'custom'; policy_id: number | null; operation_id: string | null; api_version: string | null;
  title: string; body: string | null; command: string; command_hash: string; approvers: string; status: ApprovalStatus;
  decided_by: number | null; decided_at: number | null; decided_session: string | null; note: string | null; expires_at: number;
  thread_id: number | null; channel_id: number | null; conversation_id: number | null; result: string | null;
  executing_at: number | null; outside_at: number | null; finished_at: number | null; created_at: number; updated_at: number;
};

// What a gated approval stores: the operation and its validated, canonical input plus the target.
export type GatedCommand = {
  operationId: string; method: string; params: unknown; query: unknown; body: unknown; target: Target;
  // A move also records where the thread was when the request was made; the card names both.
  from?: { channelId: number };
  // And the policies of both ends then: if either changes before it runs, it doesn't.
  policies?: { source: number | null; destination: number | null };
  // A bulk move records each thread's channel and every policy that gated it, for the same check.
  sources?: Record<string, number>;
  policyIds?: number[];
  // Notes for Notion also record the channel's destination then (from holds the channel, as does an
  // issue's): a thread moved, or a destination changed, refuses the approved call.
  destination?: string | null;
  // A call that posts what's stored elsewhere (POSTS_STORED) names only an id, and its author may
  // still edit that. The words are kept here for the card, with a hash of everything the post would
  // carry; if that changed by the time it runs, it doesn't.
  post?: { title: string | null; content: string; attachments: unknown[]; poll?: Record<string, unknown>; hash: string };
};

type StoredPost = {
  title: string | null; content: string; recipients: string | null; groups: string | null; notify_audience: string | null;
  attachments?: string; parts?: string | null; poll?: string | null;
};
const POST_FIELDS = 'title, content, recipients, groups, notify_audience';
const POSTS_STORED: Record<string, string> = {
  postThreadFromTemplate: `SELECT ${POST_FIELDS} FROM thread_templates WHERE id = ?`,
  postRecurringThreadNow: `SELECT ${POST_FIELDS} FROM recurring_threads WHERE id = ?`,
  sendScheduledPostNow: `SELECT ${POST_FIELDS}, attachments, parts, poll FROM scheduled_posts WHERE id = ?`,
};

function storedPost(db: DB, operationId: string, params: unknown): GatedCommand['post'] {
  const sql = POSTS_STORED[operationId];
  const row = sql ? one<StoredPost>(db, sql, Number((params as { id?: number } | null)?.id)) : undefined;
  return row && {
    title: row.title, content: row.content, attachments: jsonParse<unknown[]>(row.attachments ?? null, []),
    ...(row.poll ? { poll: jsonParse<Record<string, unknown>>(row.poll, {}) } : {}), hash: commandHash({ ...row }),
  };
}

const PINNED_TO_CHANNEL = new Set(['createThreadGithubIssue', 'saveThreadToNotion']);

// The Notion page or data source a channel's notes go to, or null when it has none.
const notionTargetOf = (db: DB, channelId: number | null | undefined): string | null =>
  channelId == null ? null : one<{ target_id: string }>(db, 'SELECT target_id FROM channel_notion_destinations WHERE channel_id = ?', channelId)?.target_id ?? null;

const canonical = (v: unknown): string => {
  if (Array.isArray(v)) return '[' + v.map((x) => canonical(x ?? null)).join(',') + ']';
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return '{' + Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => JSON.stringify(k) + ':' + canonical(o[k])).join(',') + '}';
  }
  return JSON.stringify(v ?? null);
};

export const commandHash = (command: unknown) => 'sha256:' + createHash('sha256').update(canonical(command)).digest('base64url');

export const getApproval = (db: DB, id: number) => one<ApprovalRow>(db, 'SELECT * FROM approvals WHERE id = ?', id);
export const getPolicy = (db: DB, id: number) => one<PolicyRow>(db, 'SELECT * FROM approval_policies WHERE id = ?', id);

const userKind = (db: DB, id: number) => one<{ kind: string }>(db, 'SELECT kind FROM users WHERE id = ?', id)?.kind;
const userName = (db: DB, id: number) => one<{ name: string }>(db, 'SELECT name FROM users WHERE id = ?', id)?.name ?? 'Someone';

export function parseApprovers(raw: string | null | undefined): Approvers {
  const a = jsonParse<Approvers>(raw ?? null, {});
  return {
    users: Array.isArray(a.users) ? a.users.filter((n) => Number.isSafeInteger(n)) : [],
    groups: Array.isArray(a.groups) ? a.groups.filter((n) => Number.isSafeInteger(n)) : [],
    admins: a.admins === true,
  };
}

// A request can carry several rules (a move between two gated channels needs an approver of both):
// stored as { all: [rule, rule] }, or as one rule.
export function approverRules(raw: string | null | undefined): Approvers[] {
  const parsed = jsonParse<{ all?: unknown }>(raw ?? null, {});
  if (Array.isArray(parsed.all) && parsed.all.length) return parsed.all.map((r) => parseApprovers(JSON.stringify(r)));
  return [parseApprovers(raw)];
}

const storeRules = (rules: Approvers[]) => JSON.stringify(rules.length === 1 ? rules[0] : { all: rules });

// The people an approver rule names, now: humans still in the workspace.
export function approverIds(db: DB, workspaceId: number, approvers: Approvers): number[] {
  const ids = new Set<number>([...(approvers.users ?? []), ...groupMemberIds(db, workspaceId, approvers.groups ?? [])]);
  if (approvers.admins) {
    for (const r of all<{ user_id: number }>(db, "SELECT user_id FROM workspace_users WHERE workspace_id = ? AND role = 'ADMIN' AND removed = 0", workspaceId)) ids.add(r.user_id);
  }
  if (!ids.size) return [];
  return all<{ id: number }>(db,
    "SELECT u.id FROM users u JOIN workspace_users wu ON wu.user_id = u.id AND wu.workspace_id = ? AND wu.removed = 0 WHERE u.removed = 0 AND u.kind = 'human' AND u.id IN (SELECT value FROM json_each(?)) ORDER BY u.id",
    workspaceId, JSON.stringify([...ids])).map((r) => r.id);
}

export type Place = { threadId?: number | null; channelId?: number | null; conversationId?: number | null };
const placeOf = (a: Pick<ApprovalRow, 'thread_id' | 'channel_id' | 'conversation_id'>): Place =>
  ({ threadId: a.thread_id, channelId: a.channel_id, conversationId: a.conversation_id });
export const hasPlace = (p: Place) => p.threadId != null || p.conversationId != null || p.channelId != null;

// Whether someone can see the thread, conversation or channel an approval's card sits in.
export function seesPlace(db: DB, p: Place, userId: number): boolean {
  if (p.threadId != null) return canSeeThread(db, userId, p.threadId);
  if (p.conversationId != null) return canSeeConversation(db, userId, p.conversationId);
  if (p.channelId != null) return canSeeChannel(db, userId, p.channelId);
  return true;
}

// The approvers of a request: its rule, narrowed to people who can see where it sits.
// The approvers of a request: people every one of its rules names, narrowed to those who can see where it sits.
export function approversOf(db: DB, a: Pick<ApprovalRow, 'workspace_id' | 'approvers' | 'thread_id' | 'channel_id' | 'conversation_id'>): number[] {
  const [first, ...rest] = approverRules(a.approvers).map((r) => approverIds(db, a.workspace_id, r));
  const both = (first ?? []).filter((id) => rest.every((ids) => ids.includes(id)));
  return both.filter((id) => seesPlace(db, placeOf(a), id));
}

export const isApprover = (db: DB, a: Pick<ApprovalRow, 'workspace_id' | 'approvers' | 'thread_id' | 'channel_id' | 'conversation_id'>, userId: number) =>
  approversOf(db, a).includes(userId);

// Who may read an approval: its requester; otherwise only someone who can see the thread,
// conversation or channel it sits in (its viewers, approvers, admins and the requester's owner
// alike), so an agent's request never shows its owner a place they can't see. A request with no
// place is for the requester's owner, its approvers and the workspace's admins.
// A move belongs to its destination as well as to where it sits: whoever can see where the thread
// is going may read the card too, and moveTitle keeps each channel's name from anyone who can't see it.
export function canSeeApproval(db: DB, a: ApprovalRow, userId: number): boolean {
  if (a.requested_by === userId) return true;
  if (!one(db, 'SELECT 1 FROM workspace_users WHERE workspace_id = ? AND user_id = ? AND removed = 0', a.workspace_id, userId)) return false;
  const command = a.kind === 'gated' ? jsonParse<GatedCommand | null>(a.command, null) : null;
  const destination = command?.operationId === 'moveThread' ? Number((command.body as { channelId?: number } | null)?.channelId) : NaN;
  if (Number.isSafeInteger(destination) && destination > 0 && canSeeChannel(db, userId, destination)) return true;
  const place = placeOf(a);
  if (hasPlace(place)) return seesPlace(db, place, userId);
  return agentOwner(db, a.requested_by) === userId || isAdmin(db, a.workspace_id, userId) || isApprover(db, a, userId);
}

export const approvalTarget = (a: Pick<ApprovalRow, 'id' | 'workspace_id' | 'channel_id' | 'conversation_id'>): Target =>
  ({ type: 'approval', id: a.id, workspaceId: a.workspace_id, channelId: a.channel_id, conversationId: a.conversation_id });

// Someone who reads a move only because they can see its destination (canSeeApproval): the thread
// and the channel it's leaving are out of their view, and so is anything that came of the request.
export function seesMoveDestinationOnly(db: DB, a: ApprovalRow, userId: number): boolean {
  if (a.kind !== 'gated' || a.requested_by === userId) return false;
  const command = jsonParse<GatedCommand | null>(a.command, null);
  if (command?.operationId !== 'moveThread') return false;
  const source = command.from?.channelId ?? a.channel_id;
  return (hasPlace(placeOf(a)) && !seesPlace(db, placeOf(a), userId)) || (source != null && !canSeeChannel(db, userId, source));
}

// viewer: who the JSON is for. A move's destination is named only to someone who can see it, and
// to someone who sees only the destination the card is its redacted title and state.
export function approvalJson(a: ApprovalRow, viewer?: { db: DB; userId: number }) {
  const command = jsonParse<unknown>(a.command, null);
  const rules = approverRules(a.approvers);
  const title = a.kind === 'gated' && viewer && (command as GatedCommand | null)?.operationId === 'moveThread'
    ? moveTitle(viewer.db, userName(viewer.db, a.requested_by), command as GatedCommand, viewer.userId) : a.title;
  if (viewer && seesMoveDestinationOnly(viewer.db, a, viewer.userId)) {
    return { ...approvalBody(a, title, rules, null), body: null, threadId: null, channelId: null, note: null, result: null };
  }
  // A custom request is the agent's own words. In a place where agents post only with approval,
  // only the people deciding it (and the agent and its owner) read them; the place sees that it asked.
  if (a.kind === 'custom' && viewer && placeGated(viewer.db, a) && !decides(viewer.db, a, viewer.userId)) {
    return { ...approvalBody(a, userName(viewer.db, a.requested_by) + ' is asking for approval', rules), body: null, command: null };
  }
  return approvalBody(a, title, rules, command);
}

// Whether an agent's request sits where a policy gates its posts.
function placeGated(db: DB, a: ApprovalRow): boolean {
  if (userKind(db, a.requested_by) !== 'agent') return false;
  if (a.conversation_id != null) return !!one(db, "SELECT 1 FROM approval_policies WHERE kind = 'agent_post' AND conversation_id = ?", a.conversation_id);
  if (a.channel_id != null) return !!one(db, "SELECT 1 FROM approval_policies WHERE kind = 'agent_post' AND channel_id = ?", a.channel_id);
  return false;
}

const decides = (db: DB, a: ApprovalRow, userId: number) =>
  a.requested_by === userId || agentOwner(db, a.requested_by) === userId || isApprover(db, a, userId);

function approvalBody(a: ApprovalRow, title: string, rules: Approvers[], command: unknown = jsonParse<unknown>(a.command, null)) {
  return {
    object: 'approval' as const,
    id: a.id,
    workspaceId: a.workspace_id,
    kind: a.kind,
    status: a.status,
    highImpact: isHighImpact(a),
    title,
    body: a.body,
    command,
    commandHash: a.command_hash,
    requestedBy: a.requested_by,
    runId: a.run_id,
    approvers: rules[0]!,
    approverRules: rules,
    threadId: a.thread_id,
    channelId: a.channel_id,
    conversationId: a.conversation_id,
    createdAt: a.created_at,
    expiresAt: a.expires_at,
    decidedBy: a.decided_by,
    decidedAt: a.decided_at,
    note: a.note,
    result: jsonParse<unknown>(a.result, null),
  };
}

export const isHighImpact = (a: Pick<ApprovalRow, 'kind' | 'operation_id'>) => a.kind === 'gated' && HIGH_IMPACT_OPERATIONS.has(a.operation_id ?? '');

export function policyJson(p: PolicyRow) {
  return {
    object: 'approval_policy' as const,
    id: p.id,
    workspaceId: p.workspace_id,
    kind: p.kind,
    channelId: p.channel_id,
    conversationId: p.conversation_id,
    approvers: parseApprovers(p.approvers),
    createdBy: p.created_by,
    createdAt: p.created_at,
  };
}

export const approvalPath = (workspaceId: number, id: number) => '/w/' + workspaceId + '/approvals/' + id;

// approval.* events go to the requester, its owner and the approvers, and to whoever sees the
// thread or conversation, whose card shows the state. The log keeps ids only.
function emit(deps: Pick<Deps, 'db'>, type: string, a: ApprovalRow): void {
  const { db } = deps;
  const users = new Set<number>([a.requested_by, ...approversOf(db, a)]);
  const owner = agentOwner(db, a.requested_by);
  if (owner != null) users.add(owner);
  // Who sees only a move's destination hears of it through an event naming the approval alone.
  const brief = [...users].filter((id) => seesMoveDestinationOnly(db, a, id));
  for (const id of brief) users.delete(id);
  const viewers = a.thread_id != null ? visibleUserIdsForThread(db, a.thread_id)
    : a.conversation_id != null ? visibleUserIdsForConversation(db, a.conversation_id)
    : a.channel_id != null ? visibleUserIdsForChannel(db, a.channel_id) : [];
  const data = { object: 'approval', id: a.id, status: a.status, workspaceId: a.workspace_id, threadId: a.thread_id, channelId: a.channel_id, conversationId: a.conversation_id };
  const audience = {
    users: [...users],
    ...(a.conversation_id != null ? { conversation: a.conversation_id } : a.channel_id != null ? { channel: a.channel_id } : {}),
  };
  eventLogFor(db).record(
    { type, workspaceId: a.workspace_id, data, audience, threadId: a.thread_id, channelId: a.channel_id, conversationId: a.conversation_id },
    { userIds: [...new Set([...users, ...viewers])], event: { type, workspaceId: a.workspace_id, data } },
  );
  if (brief.length) {
    const only = { object: 'approval', id: a.id, status: a.status, workspaceId: a.workspace_id, threadId: null, channelId: null, conversationId: null };
    eventLogFor(db).record({ type, workspaceId: a.workspace_id, data: only, audience: { users: brief } }, { userIds: brief, event: { type, workspaceId: a.workspace_id, data: only } });
  }
}

export const emitDecided = (deps: Pick<Deps, 'db'>, a: ApprovalRow, type = 'approval.decided') => emit(deps, type, a);

// A denied request, or an approved custom one, goes back to the agent at once; an approved gated
// one goes back once it has run.
export function decisionMade(deps: Deps, a: ApprovalRow, by: number): void {
  emit(deps, 'approval.decided', a);
  if (a.status === 'denied' || a.kind === 'custom') triggerAgent(deps, a, by);
}

const systemOperation = (operationId: string): Operation => ({ operationId, method: 'POST', scopes: [], sessionOnly: false, mutating: true });

// How long a finished approval is kept, and how often the background sweep runs.
export const FINISHED_RETENTION_SEC = 30 * 24 * 3600;
const SWEEP_EVERY_MS = 30_000;
const PRUNE_EVERY_SEC = 3600;
const SWEEP_BATCH = 100;

// Expiry and stuck-execution recovery happen when an approval is read, so every path sees the
// current state; nothing waits on a timer.
export function refreshApproval(deps: Deps, id: number): ApprovalRow | undefined {
  const a = getApproval(deps.db, id);
  if (!a) return undefined;
  const t = now();
  if (a.status === 'pending' && a.expires_at <= t) {
    deps.boundary.mutate({ operation: systemOperation('expireApproval'), credential: null, user: null, target: approvalTarget(a), delegation: null, requestId: newRequestId() }, () => {
      const changed = Number(run(deps.db, "UPDATE approvals SET status = 'expired', updated_at = ?, finished_at = ? WHERE id = ? AND status = 'pending'", t, t, id).changes);
      if (changed) emit(deps, 'approval.decided', getApproval(deps.db, id)!);
    });
    return getApproval(deps.db, id);
  }
  if (a.kind === 'gated' && a.status === 'executing' && a.outside_at != null) {
    if (a.outside_at < t - OUTSIDE_STUCK_SEC) {
      failExecution(deps, a, problem('conflict', {
        code: 'outcome_unknown', detail: "This stopped after calling the outside service, so it won't run again. Check there whether it went through.",
      }));
    }
    return getApproval(deps.db, id);
  }
  if (a.kind === 'gated' && a.status === 'executing' && (a.executing_at ?? 0) < t - STUCK_EXECUTION_SEC) {
    if (Number(run(deps.db, "UPDATE approvals SET status = 'approved', updated_at = ? WHERE id = ? AND status = 'executing' AND executing_at = ?", t, id, a.executing_at).changes)) {
      void executeApproval(deps, id);
    }
    return getApproval(deps.db, id);
  }
  return a;
}

// Expires every overdue approval in a workspace before a list reads it.
export function expireDue(deps: Deps, workspaceId: number): void {
  const due = all<{ id: number }>(deps.db, "SELECT id FROM approvals WHERE workspace_id = ? AND status = 'pending' AND expires_at <= ? LIMIT 1000", workspaceId, now());
  for (const d of due) refreshApproval(deps, d.id);
}

// Pushes go out after the transaction that caused them, and never after the database closed.
function later(deps: Pick<Deps, 'db' | 'config' | 'hub'>, workspaceId: number, userIds: number[], payload: PushPayload, what: string): void {
  setImmediate(() => {
    if (!deps.db.isOpen) return;
    publishNotification(deps, workspaceId, userIds, payload)
      .then(() => deliverPush(deps, userIds, payload, { isOnline: (id) => deps.hub.isOnline(id) }))
      .catch((err) => console.error(what, err));
  });
}

// A request made inside a run leaves the run awaiting input (API-SPEC 3.12); the caller holds the
// transaction. The run check already passed for this call, so the run is current.
function awaitDecision(db: DB, delegation: Delegation): void {
  if (delegation?.runId == null || delegation.generation == null) return;
  const r = getRun(db, delegation.runId);
  if (r && r.status === 'working') reportProgress(db, r, delegation.generation, { awaitingInput: true, statusText: 'Waiting for approval' });
}

// A decision on an agent's request is a dispatch trigger: input on the agent's active run in that
// place, or a new approval run. Keyed by the approval, so it fires once.
function triggerAgent(deps: Deps, a: ApprovalRow, by: number): void {
  const { db } = deps;
  if (!canTakeRuns(db, a.requested_by)) return;
  const agent = one<{ name: string }>(db, 'SELECT name FROM users WHERE id = ?', a.requested_by)!;
  const parent = a.run_id != null ? getRun(db, a.run_id) : undefined;
  fireTrigger(deps, {
    agentId: a.requested_by, agentName: agent.name, workspaceId: a.workspace_id, trigger: 'approval', key: 'approval:' + a.id + ':' + a.requested_by, by,
    sourceType: 'approval', sourceId: a.id, threadId: a.thread_id, channelId: a.channel_id, conversationId: a.conversation_id,
    depth: parent?.chain_depth ?? 0, parentRunId: a.run_id,
  });
}

// Notification categories for approvals (Phase 2): Approve and Deny from the notification itself,
// or, when the notification can't show everything the request would do, Review (which opens the
// card) and Deny. Approve and Deny post the
// decision with the push's commandHash from the person's own session; a refusal (a session older
// than the 10-minute window, say) opens the card instead.
export const APPROVAL_CATEGORY = 'APPROVAL_REQUEST';
export const APPROVAL_REVIEW_CATEGORY = 'APPROVAL_REQUEST_REVIEW';
export const APPROVAL_ACTIONS = { approve: 'APPROVE', deny: 'DENY', review: 'REVIEW' } as const;

// A notification may approve only what it shows in full: the title, and in the body the whole of a
// short post with nothing else in it (no attachments, no one notified). Everything else, high-impact
// or not, needs the card, and the decision route refuses an approve that says it came from a
// notification for anything else.
const ONE_TAP_POST_CHARS = 280;
const POST_TEXT_OPERATIONS = new Set(['createThread', 'createComment', 'createMessage', 'updateThread', 'updateComment', 'updateMessage']);

export function notificationView(a: ApprovalRow): { body: string; oneTap: boolean } {
  const command = a.kind === 'gated' ? jsonParse<GatedCommand | null>(a.command, null) : null;
  if (!command || isHighImpact(a)) return { body: a.title, oneTap: false };
  const body = (command.body ?? {}) as Record<string, unknown>;
  const keys = Object.keys(body);
  if (command.operationId === 'archiveChannel' || command.operationId === 'unarchiveChannel') return { body: a.title, oneTap: true };
  if (command.operationId === 'updateChannel') return { body: a.title, oneTap: keys.length === 1 && keys[0] === 'name' };
  if (POST_TEXT_OPERATIONS.has(command.operationId)) {
    const plain = keys.every((k) => k === 'title' || k === 'content' || k === 'attachments') && !(Array.isArray(body.attachments) && body.attachments.length);
    const text = [body.title, body.content].filter((x): x is string => typeof x === 'string' && x !== '').join('\n');
    if (plain && text && text.length <= ONE_TAP_POST_CHARS) return { body: a.title + '\n' + text, oneTap: true };
  }
  return { body: a.title, oneTap: false };
}

// A notification's own token for deciding from it: bound to the approval, its command and the
// person it went to, good for an hour, and spent once. A decision that says it came from a
// notification needs one, so a client can't decide from a notification it never received.
export const ONE_TAP_TTL_SEC = 3600;
type OneTap = { a: number; h: string; u: number; e: number; n: string };
const oneTapKeys = new WeakMap<DB, Buffer>();
const oneTapMac = (db: DB, body: string) => {
  let key = oneTapKeys.get(db);
  if (!key) oneTapKeys.set(db, (key = createHmac('sha256', ensureAuditKey(db)).update('approval-one-tap:v1').digest()));
  return createHmac('sha256', key).update(body).digest();
};

export function oneTapToken(db: DB, a: Pick<ApprovalRow, 'id' | 'command_hash'>, userId: number, expiresAt = now() + ONE_TAP_TTL_SEC): string {
  const payload: OneTap = { a: a.id, h: a.command_hash, u: userId, e: expiresAt, n: randomBytes(18).toString('base64url') };
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return body + '.' + oneTapMac(db, body).toString('base64url');
}

// The token's nonce and expiry when it's genuine, unexpired and names this approval, command and person.
export function readOneTap(db: DB, token: string | undefined, a: Pick<ApprovalRow, 'id' | 'command_hash'>, userId: number): { nonce: string; expiresAt: number } | null {
  const [body, sig, extra] = (token ?? '').split('.');
  if (!body || !sig || extra !== undefined) return null;
  const given = Buffer.from(sig, 'base64url');
  const expected = oneTapMac(db, body);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  const p = jsonParse<Partial<OneTap> | null>(Buffer.from(body, 'base64url').toString('utf8'), null);
  if (!p || p.a !== a.id || p.h !== a.command_hash || p.u !== userId || typeof p.e !== 'number' || p.e <= now() || typeof p.n !== 'string') return null;
  return { nonce: p.n, expiresAt: p.e };
}

// Spends a token's nonce; false when it was spent already. It shares the butler plans' spent-nonce
// table under its own prefix, and goes with that table's expiry sweep.
export function spendOneTap(db: DB, nonce: string, expiresAt: number): boolean {
  run(db, 'DELETE FROM butler_plan_nonces WHERE expires_at <= ?', now());
  return Number(run(db, 'INSERT OR IGNORE INTO butler_plan_nonces (nonce, user_id, expires_at) VALUES (?, 0, ?)', 'approval:' + nonce, expiresAt).changes) === 1;
}

export function approvalPushFields(a: ApprovalRow): Pick<PushPayload, 'body' | 'category' | 'actions' | 'approval'> {
  const highImpact = isHighImpact(a);
  const { body, oneTap } = notificationView(a);
  const deny = { id: APPROVAL_ACTIONS.deny, title: 'Deny', destructive: true };
  return {
    body,
    category: oneTap ? APPROVAL_CATEGORY : APPROVAL_REVIEW_CATEGORY,
    actions: !oneTap ? [{ id: APPROVAL_ACTIONS.review, title: 'Review', foreground: true }, deny] : [{ id: APPROVAL_ACTIONS.approve, title: 'Approve' }, deny],
    approval: { id: a.id, workspaceId: a.workspace_id, commandHash: a.command_hash, highImpact },
  };
}

// The approvers' push: it opens the approval card, or decides from its buttons.
function pushApprovers(deps: Deps, a: ApprovalRow): void {
  const { db } = deps;
  const ids = approversOf(db, a).filter((id) => id !== a.requested_by);
  const awake = ids.length ? all<{ id: number }>(db,
    'SELECT id FROM users WHERE id IN (SELECT value FROM json_each(?)) AND (snooze_until IS NULL OR snooze_until <= ?)', JSON.stringify(ids), now()).map((r) => r.id) : [];
  if (!awake.length) return;
  const fields = approvalPushFields(a);
  const payload = {
    title: userName(db, a.requested_by) + ' is asking for approval',
    url: deps.config.publicUrl + approvalPath(a.workspace_id, a.id),
    tag: 'approval-' + a.id,
    ...fields,
  };
  // Each person's notification carries a token only they can decide with.
  for (const id of awake) later(deps, a.workspace_id, [id], { ...payload, approval: { ...fields.approval!, oneTapToken: oneTapToken(db, a, id) } }, 'approval push failed');
}

// What a gated card says, from the stored command and never from the agent's own description.
function gatedTitle(db: DB, agentName: string, command: GatedCommand): string {
  const t = command.target;
  if (command.operationId === 'createComment' && t.id != null) {
    const thread = one<{ title: string }>(db, 'SELECT title FROM threads WHERE id = ?', t.id);
    return agentName + ' wants to comment on "' + (thread?.title ?? 'a thread') + '"';
  }
  if (command.operationId === 'createThread' && t.channelId != null) {
    const ch = one<{ name: string }>(db, 'SELECT name FROM channels WHERE id = ?', t.channelId);
    return agentName + ' wants to start a thread in #' + (ch?.name ?? 'a channel');
  }
  if (command.operationId === 'createMessage') return agentName + ' wants to send a message';
  if (command.operationId === 'createScheduledPost' || command.operationId === 'updateScheduledPost' || command.operationId === 'sendScheduledPostNow') {
    const verb = command.operationId === 'sendScheduledPostNow' ? ' wants to send a scheduled post' : command.operationId === 'updateScheduledPost'
      ? ' wants to change a scheduled post' : ' wants to schedule a post';
    if (t.conversationId != null) return agentName + verb + ' in a conversation';
    if (t.type === 'thread' && t.id != null) {
      const thread = one<{ title: string }>(db, 'SELECT title FROM threads WHERE id = ?', t.id);
      return agentName + verb + ' on "' + (thread?.title ?? 'a thread') + '"';
    }
    const ch = t.channelId == null ? undefined : one<{ name: string }>(db, 'SELECT name FROM channels WHERE id = ?', t.channelId);
    return agentName + verb + ' in #' + (ch?.name ?? 'a channel');
  }
  const recurringVerb: Record<string, string> = {
    createRecurringThread: ' wants to set up a recurring thread in #', updateRecurringThread: ' wants to change a recurring thread in #',
    postRecurringThreadNow: ' wants to post a recurring thread now in #', postThreadFromTemplate: ' wants to start a thread from a template in #',
  };
  if (recurringVerb[command.operationId]) {
    const ch = t.channelId == null ? undefined : one<{ name: string }>(db, 'SELECT name FROM channels WHERE id = ?', t.channelId);
    return agentName + recurringVerb[command.operationId] + (ch?.name ?? 'a channel');
  }
  if (command.operationId === 'createFollowUp' || command.operationId === 'updateFollowUp') {
    const verb = command.operationId === 'createFollowUp' ? ' wants to create a follow-up' : ' wants to change a follow-up';
    if (t.conversationId != null) return agentName + verb + ' in a conversation';
    const thread = t.type === 'thread' && t.id != null ? one<{ title: string }>(db, 'SELECT title FROM threads WHERE id = ?', t.id) : undefined;
    return agentName + verb + ' on "' + (thread?.title ?? 'a thread') + '"';
  }
  if (command.operationId === 'updateMessage') return agentName + ' wants to edit a message';
  const threadTitle = (id: unknown) => one<{ title: string }>(db, 'SELECT title FROM threads WHERE id = ?', Number(id))?.title ?? 'a thread';
  const params = (command.params ?? {}) as { id?: number };
  if (command.operationId === 'updateThread') return agentName + ' wants to edit "' + threadTitle(params.id) + '"';
  if (command.operationId === 'updateComment') {
    const c = one<{ thread_id: number }>(db, 'SELECT thread_id FROM comments WHERE id = ?', Number(params.id));
    return agentName + ' wants to edit a comment on "' + threadTitle(c?.thread_id) + '"';
  }
  if (command.operationId === 'moveThread') return moveTitle(db, agentName, command, null);
  if (command.operationId === 'updateConversation') return agentName + ' wants to rename a conversation';
  const channelName = (id: unknown) => '#' + (one<{ name: string }>(db, 'SELECT name FROM channels WHERE id = ?', Number(id))?.name ?? 'a channel');
  const body = (command.body ?? {}) as { name?: unknown; threadIds?: unknown[] };
  if (command.operationId === 'deleteThread') return agentName + ' wants to delete "' + threadTitle(params.id) + '"';
  if (command.operationId === 'deleteComment') {
    const c = one<{ thread_id: number }>(db, 'SELECT thread_id FROM comments WHERE id = ?', Number(params.id));
    return agentName + ' wants to delete a comment on "' + threadTitle(c?.thread_id) + '"';
  }
  if (command.operationId === 'deleteMessage') return agentName + ' wants to delete a message';
  if (command.operationId === 'archiveChannel') return agentName + ' wants to archive ' + channelName(params.id);
  if (command.operationId === 'unarchiveChannel') return agentName + ' wants to unarchive ' + channelName(params.id);
  if (command.operationId === 'updateChannel') {
    return agentName + (typeof body.name === 'string' ? ' wants to rename ' + channelName(params.id) + ' to #' + body.name : ' wants to change ' + channelName(params.id));
  }
  if (command.operationId === 'setChannelMembers') return agentName + " wants to change who's in " + channelName(params.id);
  // Like a single move, the stored title (and the push built from it) names no channel.
  if (command.operationId === 'bulkMoveThreads') {
    const n = Array.isArray(body.threadIds) ? body.threadIds.length : 0;
    return agentName + ' wants to move ' + (n === 1 ? '1 thread' : n + ' threads') + ' to another channel';
  }  if (command.operationId === 'addConversationUsers') return agentName + ' wants to add people to a conversation';
  return agentName + ' wants to run ' + command.operationId;
}

// From the stored command: the thread, where it was, and the destination in its body. Each
// channel's name (and the thread's title) goes only to a viewer who can see it; the stored title
// (and the push built from it) names neither channel.
export function moveTitle(db: DB, agentName: string, command: GatedCommand, viewerId: number | null): string {
  const threadId = Number((command.params as { id?: number } | null)?.id);
  const title = (viewerId == null || canSeeThread(db, viewerId, threadId)
    ? one<{ title: string }>(db, 'SELECT title FROM threads WHERE id = ?', threadId)?.title : undefined) ?? 'a thread';
  const name = (id: number | undefined) => (id == null ? undefined : one<{ name: string }>(db, 'SELECT name FROM channels WHERE id = ?', id)?.name);
  const sourceId = command.from?.channelId;
  const from = viewerId != null && sourceId != null && canSeeChannel(db, viewerId, sourceId) ? name(sourceId) : undefined;
  const destId = (command.body as { channelId?: number } | null)?.channelId;
  const to = viewerId == null ? 'another channel'
    : destId != null && canSeeChannel(db, viewerId, destId) && name(destId) ? '#' + name(destId) : "a channel you can't see";
  return agentName + ' wants to move "' + title + '" from ' + (from ? '#' + from : 'its channel') + ' to ' + to;
}

// Which policy gates a call, and every approver rule it needs. A move is keyed on its destination's
// policy, and when the thread's current channel is gated too, its approvers have to agree as well.
export function gateFor(db: DB, credential: Credential, operationId: string, target: Target | null, input: { params: unknown; body: unknown }):
  {
    policy: PolicyRow; rules: Approvers[]; fromChannelId?: number; policies?: { source: number | null; destination: number | null };
    sources?: Record<string, number>; policyIds?: number[];
  } | undefined {
  if (operationId === 'moveThread') {
    const threadId = Number((input.params as { id?: number } | null)?.id);
    const thread = one<{ channel_id: number; workspace_id: number }>(db, 'SELECT channel_id, workspace_id FROM threads WHERE id = ?', threadId);
    const source = thread?.channel_id;
    const workspaceId = thread?.workspace_id ?? target?.workspaceId ?? null;
    const destId = (input.body as { channelId?: number } | null)?.channelId;
    const dest = destId != null ? matchingPolicy(db, credential, { channelId: destId, workspaceId }, operationId) : undefined;
    const src = source != null ? matchingPolicy(db, credential, { channelId: source, workspaceId }, operationId) : undefined;
    const policy = dest ?? src;
    if (!policy) return undefined;
    const rules = [dest, src].filter((p, i, all): p is PolicyRow => !!p && all.findIndex((q) => q?.id === p.id) === i).map((p) => parseApprovers(p.approvers));
    return { policy, rules, fromChannelId: source, policies: { source: src?.id ?? null, destination: dest?.id ?? null } };
  }
  if (operationId === 'bulkMoveThreads') {
    // A batch is keyed on its destination's policy, else the first gated source's, and needs the
    // approvers of every policy its single moves would.
    const body = (input.body ?? {}) as { channelId?: number; threadIds?: unknown[] };
    const workspaceId = target?.workspaceId ?? null;
    // Only threads in this workspace that the agent can see have a source here; the handler
    // refuses a batch naming any other with a 404.
    const sources: Record<string, number> = {};
    for (const id of workspaceId == null ? [] : body.threadIds ?? []) {
      const thread = one<{ channel_id: number }>(db, 'SELECT channel_id FROM threads WHERE id = ? AND workspace_id = ?', Number(id), workspaceId);
      if (thread && canSeeThread(db, credential.userId, Number(id))) sources[String(id)] = thread.channel_id;
    }
    const found = [body.channelId, ...Object.values(sources)]
      .map((channelId) => (channelId == null ? undefined : matchingPolicy(db, credential, { channelId, workspaceId }, operationId)))
      .filter((p, i, all): p is PolicyRow => !!p && all.findIndex((q) => q?.id === p.id) === i);
    if (!found.length) return undefined;
    return { policy: found[0]!, rules: found.map((p) => parseApprovers(p.approvers)), sources, policyIds: found.map((p) => p.id).sort((x, y) => x - y) };
  }
  const policy = matchingPolicy(db, credential, target, operationId);
  return policy ? { policy, rules: [parseApprovers(policy.approvers)] } : undefined;
}

type NewApproval = {
  workspaceId: number; requestedBy: number; credentialId: number | null; delegation: Delegation; kind: 'gated' | 'custom';
  policyId?: number | null; operationId?: string | null; apiVersion?: string | null; title: string; body?: string | null; command: unknown;
  approvers: Approvers | Approvers[]; expiresIn?: number; threadId?: number | null; channelId?: number | null; conversationId?: number | null;
};

// Writes the approval and its approval.requested event; the caller holds the boundary's transaction.
export function insertApproval(deps: Pick<Deps, 'db'>, o: NewApproval): ApprovalRow {
  const t = now();
  const res = run(deps.db,
    'INSERT INTO approvals (workspace_id, requested_by, credential_id, run_id, run_generation, delegation, kind, policy_id, operation_id, api_version, ' +
    'title, body, command, command_hash, approvers, status, expires_at, thread_id, channel_id, conversation_id, created_at, updated_at) ' +
    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?)",
    o.workspaceId, o.requestedBy, o.credentialId, o.delegation?.runId ?? null, o.delegation?.generation ?? null,
    o.delegation ? JSON.stringify(o.delegation) : null, o.kind, o.policyId ?? null, o.operationId ?? null, o.apiVersion ?? null,
    o.title, o.body ?? null, JSON.stringify(o.command), commandHash(o.command), storeRules(Array.isArray(o.approvers) ? o.approvers : [o.approvers]),
    t + (o.expiresIn ?? APPROVAL_TTL_SEC), o.threadId ?? null, o.channelId ?? null, o.conversationId ?? null, t, t);
  const a = getApproval(deps.db, Number(res.lastInsertRowid))!;
  emit(deps, 'approval.requested', a);
  return a;
}

// Policies gate agents, not people: an assistant acting as a person writes as that person.
export function matchingPolicy(db: DB, credential: Credential, target: Target | null, operationId: string): PolicyRow | undefined {
  if (!target || userKind(db, credential.userId) !== 'agent') return undefined;
  for (const kind of POLICY_KINDS) {
    if (!KIND_OPERATIONS[kind].includes(operationId)) continue;
    const policy = kindPolicy(db, kind, target);
    if (policy) return policy;
  }
  return undefined;
}

// Starting a channel or a new group conversation with people in it invites them too. Those calls
// aren't held for approval: under the workspace's invite policy the agent starts the place without
// them, then adds them through the call that is.
export function invitePolicy(db: DB, credential: Credential | null, workspaceId: number): PolicyRow | undefined {
  if (!credential || userKind(db, credential.userId) !== 'agent') return undefined;
  return kindPolicy(db, 'agent_invite', { workspaceId });
}

export const inviteNeedsApproval = (detail: string) => problem('conflict', { code: 'approval_required', detail });

function kindPolicy(db: DB, kind: PolicyKind, target: Target): PolicyRow | undefined {
  const place = target.conversationId != null
    ? one<PolicyRow>(db, 'SELECT * FROM approval_policies WHERE kind = ? AND conversation_id = ?', kind, target.conversationId)
    : target.channelId != null ? one<PolicyRow>(db, 'SELECT * FROM approval_policies WHERE kind = ? AND channel_id = ?', kind, target.channelId) : undefined;
  if (place || target.workspaceId == null || !KIND_SCOPES[kind].workspace) return place;
  return one<PolicyRow>(db,
    'SELECT * FROM approval_policies WHERE kind = ? AND workspace_id = ? AND channel_id IS NULL AND conversation_id IS NULL', kind, target.workspaceId);
}

// The boundary stops at the first check that doesn't allow, so a gate could hide a denial from a
// check added after it. Every caller that meets needs-approval asks again with the gate lifted:
// a denial wins over a gate, and an approved command runs only if everything else still allows it.
let gateLifted = false;
function authorizeUngated(boundary: Boundary, operation: Operation, target: Target, credential: Credential, delegation: Delegation) {
  gateLifted = true;
  try {
    return boundary.authorize(operation, target, credential, delegation);
  } finally {
    gateLifted = false;
  }
}

// The registry's needs-approval handler: store the exact call, answer 202 with the approval.
function requestGated(req: ApprovalRequest): Result {
  const { deps, operation, target, credential, user, delegation, requestId, input } = req;
  const { db } = deps;
  const others = authorizeUngated(deps.boundary, operation, target, credential, delegation);
  if (others.outcome === 'deny') throw others.problem;
  const gate = gateFor(db, credential, operation.operationId, target, input);
  if (!gate) throw new Error('needs-approval without a matching policy');
  const { policy } = gate;
  const move = operation.operationId === 'moveThread';
  // An issue or notes from a thread go by the thread's channel, so they're pinned to it like a move.
  const pinned = PINNED_TO_CHANNEL.has(operation.operationId) && target.channelId != null;
  const command: GatedCommand = {
    operationId: operation.operationId, method: operation.method, params: input.params ?? null, query: input.query ?? null, body: input.body ?? null, target,
    ...(move && gate.fromChannelId != null ? { from: { channelId: gate.fromChannelId } } : {}),
    ...(pinned ? { from: { channelId: target.channelId! } } : {}),
    ...(operation.operationId === 'saveThreadToNotion' ? { destination: notionTargetOf(db, target.channelId) } : {}),
    ...(POSTS_STORED[operation.operationId] ? { post: storedPost(db, operation.operationId, input.params) } : {}),
    ...(move && gate.policies ? { policies: gate.policies } : {}),
    ...(gate.sources ? { sources: gate.sources, policyIds: gate.policyIds } : {}),
  };
  const paramId = (input.params as { id?: number } | null)?.id ?? null;
  // A request to delete a thread sits in its channel, so its card stays readable once the delete has
  // run, and only people who can see the channel read or approve it.
  const op = operation.operationId;
  const threadId = op === 'deleteThread' ? null
    : target.type === 'thread' ? target.id ?? null
    : operation.operationId === 'moveThread' ? paramId
    : target.type === 'comment' && target.id != null ? one<{ thread_id: number }>(db, 'SELECT thread_id FROM comments WHERE id = ?', target.id)?.thread_id ?? null
    : null;
  const a = deps.boundary.mutate({ operation, credential, user, target, delegation, requestId }, () => {
    const row = insertApproval(deps, {
      workspaceId: policy.workspace_id, requestedBy: user.id, credentialId: credential.id, delegation, kind: 'gated', policyId: policy.id,
      operationId: operation.operationId, apiVersion: req.version, title: gatedTitle(db, user.name, command), command,
      approvers: gate.rules, threadId, channelId: move ? gate.fromChannelId ?? null : target.channelId ?? null, conversationId: target.conversationId ?? null,
    });
    noteAudit(requestId, { approvalId: row.id, status: 'pending_approval' });
    awaitDecision(db, delegation);
    return row;
  });
  pushApprovers(deps, a);
  return { status: 202, body: approvalJson(a, { db, userId: user.id }), headers: { location: '/api/v1/approvals/' + a.id } };
}

export function createCustomApproval(deps: Deps, ctx: Pick<MutationContext, 'operation' | 'credential' | 'user' | 'delegation' | 'requestId'>, o: Omit<NewApproval, 'kind' | 'credentialId' | 'requestedBy' | 'delegation'>): ApprovalRow {
  const user = ctx.user!;
  const target: Target = { type: 'approval', workspaceId: o.workspaceId, channelId: o.channelId ?? null, conversationId: o.conversationId ?? null };
  const a = deps.boundary.mutate({ ...ctx, target }, () => {
    const row = insertApproval(deps, { ...o, kind: 'custom', requestedBy: user.id, credentialId: ctx.credential?.id ?? null, delegation: ctx.delegation });
    noteAudit(ctx.requestId, { approvalId: row.id, targetType: 'approval', targetId: row.id });
    awaitDecision(deps.db, ctx.delegation);
    return row;
  });
  pushApprovers(deps, a);
  return a;
}

// The credential the approval was requested with, if it's still good.
function liveCredential(db: DB, id: number | null): Credential | null {
  if (id == null) return null;
  const r = one<{
    id: number; kind: StoredKind; user_id: number; workspace_id: number | null; client_id: number | null; grant_id: number | null; scopes: string;
    channel_ids: string | null; resource: string; legacy: number; api_version: string; token_hash: string; expires_at: number | null; revoked_at: number | null;
  }>(db, 'SELECT * FROM credentials WHERE id = ?', id);
  if (!r || r.revoked_at != null || (r.expires_at != null && r.expires_at <= now())) return null;
  const legacy = r.legacy === 1 && r.kind === 'pat';
  if (legacy && legacyRetired(db)) return null;
  return {
    id: r.id, kind: r.kind, userId: r.user_id, workspaceId: r.workspace_id, clientId: r.client_id, grantId: r.grant_id,
    scopes: r.scopes.split(' ').filter(Boolean), channelIds: r.channel_ids == null ? null : jsonParse<number[]>(r.channel_ids, []),
    resources: r.resource.split(' ').filter((x): x is Resource => x === 'api' || x === 'mcp'), legacy, apiVersion: r.api_version, tokenHash: r.token_hash,
  };
}

const apis = new WeakMap<Deps, Api>();
const depsByDb = new WeakMap<DB, Deps>();

// A request-less Hono context for a stored command: the registry handlers that can be gated read
// only their typed input, so nothing here should be reached.
const detachedContext = new Proxy({}, {
  get(_t, prop) {
    throw new Error('A stored command has no HTTP context (' + String(prop) + ')');
  },
}) as HandlerContext<any, any, any>['c'];

function failExecution(deps: Deps, a: ApprovalRow, err: unknown): void {
  const p = err instanceof HttpError ? toProblem(err) : problem('internal');
  if (!(err instanceof HttpError)) console.error('approval execution failed', err);
  const t = now();
  const requestId = newRequestId();
  deps.boundary.mutate({ operation: systemOperation('executeApproval'), credential: null, user: null, target: approvalTarget(a), delegation: null, requestId }, () => {
    const changed = Number(run(deps.db, "UPDATE approvals SET status = 'failed', result = ?, finished_at = ?, updated_at = ? WHERE id = ? AND status = 'executing'",
      JSON.stringify({ problem: problemBody(p, requestId) }), t, t, a.id).changes);
    noteAudit(requestId, { approvalId: a.id, status: 'failed' });
    if (!changed) return;
    const row = getApproval(deps.db, a.id)!;
    emit(deps, 'approval.executed', row);
    triggerAgent(deps, row, row.decided_by ?? row.requested_by);
  });
}

// Runs an approved gated command once. One conditional UPDATE decides who executes, whether that's
// the decision itself or a retry; the write, the approval's result, its approval.executed event and
// the execution key apr_<id> commit in one transaction.
// It runs in an audit scope of its own: its row is the agent's write, not the request of the
// person whose decision set it off, so it carries none of their connection details.
export function executeApproval(deps: Deps, id: number): Promise<ApprovalRow> {
  return freshAuditScope(() => runApproved(deps, id));
}

async function runApproved(deps: Deps, id: number): Promise<ApprovalRow> {
  const { db } = deps;
  const t = now();
  if (!Number(run(db, "UPDATE approvals SET status = 'executing', executing_at = ?, updated_at = ? WHERE id = ? AND status = 'approved' AND kind = 'gated'", t, t, id).changes)) {
    return getApproval(db, id)!;
  }
  const a = getApproval(db, id)!;
  const key = 'apr_' + a.id;
  try {
    const command = jsonParse<GatedCommand | null>(a.command, null);
    const api = apis.get(deps);
    const entry = command && api ? registeredRoutes(api).find((e: RouteEntry) => e.spec.operationId === command.operationId) : undefined;
    if (!command || !entry || !GATED_OPERATIONS.has(command.operationId)) throw problem('conflict', { code: 'unknown_operation', detail: "This approval's operation can't run" });
    const credential = liveCredential(db, a.credential_id);
    const user = credential ? one<UserRow>(db, 'SELECT * FROM users WHERE id = ? AND removed = 0', credential.userId) : undefined;
    if (!credential || !user || credential.userId !== a.requested_by) throw problem('unauthorized', { detail: "The agent's credential is no longer valid" });
    const owner = 'c:' + credential.id;
    if (one(db, 'SELECT 1 FROM idempotency_keys WHERE credential = ? AND key = ?', owner, key)) {
      // The write already committed under this execution key; only the approval's own row is behind.
      run(db, "UPDATE approvals SET status = 'executed', finished_at = ?, updated_at = ? WHERE id = ? AND status = 'executing'", now(), now(), a.id);
      return getApproval(db, a.id)!;
    }
    // The run's lease lapses long before a person decides, so the stored call doesn't run as a
    // run-linked write; a run someone stopped still refuses it.
    const stored: Delegation = a.delegation ? jsonParse<Delegation>(a.delegation, null) : null;
    const origin = a.run_id != null ? getRun(db, a.run_id) : undefined;
    if (origin?.cancel_requested_at != null || origin?.status === 'cancelled') throw staleRun('The run that asked for this was stopped');
    const delegation: Delegation = stored ? { clientId: stored.clientId ?? null, grantId: stored.grantId ?? null } : null;
    // The person approved this call under one policy, in one place: if either moved, it doesn't run.
    if ((command.operationId === 'moveThread' || PINNED_TO_CHANNEL.has(command.operationId)) && command.from) {
      const now_ = one<{ channel_id: number }>(db, 'SELECT channel_id FROM threads WHERE id = ?', Number((command.params as { id?: number }).id))?.channel_id;
      if (now_ !== command.from.channelId) throw problem('conflict', { code: 'thread_moved', detail: 'The thread moved since this was approved' });
    }
    if (command.operationId === 'saveThreadToNotion' && command.destination !== undefined && notionTargetOf(db, command.from?.channelId) !== command.destination) {
      throw problem('conflict', { code: 'destination_changed', detail: "The channel's Notion destination changed since this was requested" });
    }
    // One asked for before the text was recorded is refused too: nothing says what was approved.
    if (POSTS_STORED[command.operationId]) {
      const post = storedPost(db, command.operationId, command.params);
      if (post && post.hash !== command.post?.hash) {
        throw problem('conflict', { code: 'content_changed', detail: 'What this would post changed since it was requested' });
      }
    }
    for (const [id, channelId] of Object.entries(command.sources ?? {})) {
      const now_ = one<{ channel_id: number }>(db, 'SELECT channel_id FROM threads WHERE id = ?', Number(id))?.channel_id;
      if (now_ !== channelId) throw problem('conflict', { code: 'thread_moved', detail: `Thread ${id} moved since this was approved` });
    }
    const gate = gateFor(db, credential, command.operationId, command.target, { params: command.params, body: command.body });
    const changed = !gate || gate.policy.id !== a.policy_id
      || (command.policies != null && (gate.policies?.source !== command.policies.source || gate.policies?.destination !== command.policies.destination))
      || (command.policyIds != null && gate.policyIds?.join() !== command.policyIds.join());
    if (changed) throw problem('conflict', { code: 'policy_changed', detail: 'The policy that gated this changed since it was requested' });
    const requestId = newRequestId();
    const operation = callOperation(entry.spec, entry.operation, command.body);
    // The agent's authority is checked again now: kind, scopes, channel list, paused, and any check a
    // later package adds. The approval itself is what this call was waiting for, so needs-approval passes.
    const authorize = (target: Target) => {
      const d = authorizeUngated(deps.boundary, operation, target, credential, delegation);
      if (d.outcome === 'deny') throw d.problem;
      if (d.outcome !== 'allow') throw problem('forbidden', { code: 'approval_required', detail: 'Another approval now gates this call' });
    };
    let ran = false;
    const ctx: HandlerContext<any, any, any> = {
      c: detachedContext, deps, credential, user, version: a.api_version ?? CURRENT_VERSION, requestId, operation, delegation,
      auth: { user, via: 'api_token', tokenHash: credential.tokenHash, cookie: false, credential },
      input: { params: command.params ?? undefined, query: command.query ?? undefined, body: command.body ?? undefined },
      authorize,
      // Taken just before the call to GitHub or Notion: from here on this never runs again.
      checkWrite: (target) => {
        authorize(target);
        run(db, "UPDATE approvals SET outside_at = COALESCE(outside_at, ?) WHERE id = ? AND status = 'executing'", now(), a.id);
      },
      mutate: (target, fn) => {
        authorize(target);
        return deps.boundary.mutate({ operation, credential, user, target, delegation, requestId }, () => {
          const out = fn();
          ran = true;
          const id = (out as { id?: unknown } | undefined)?.id;
          const object = OBJECT_OF[command.operationId] ?? target.type ?? null;
          const objectId = typeof id === 'number' ? id : command.operationId === 'moveThread' ? (command.params as { id?: number }).id ?? null : target.id ?? null;
          const at = now();
          run(db, "UPDATE approvals SET status = 'executed', result = ?, finished_at = ?, updated_at = ? WHERE id = ? AND status = 'executing'",
            JSON.stringify({ object, id: objectId }), at, at, a.id);
          run(db,
            "INSERT INTO idempotency_keys (credential, key, credential_id, operation_id, fingerprint, target, status, created_at) VALUES (?, ?, ?, ?, ?, ?, 'committed', ?)",
            owner, key, credential.id, command.operationId, a.command_hash, JSON.stringify(target), at);
          noteAudit(requestId, { approvalId: a.id });
          const done = getApproval(db, a.id)!;
          emit(deps, 'approval.executed', done);
          triggerAgent(deps, done, done.decided_by ?? done.requested_by);
          return out;
        });
      },
    };
    const res = await entry.spec.handler(ctx);
    if (!ran) throw problem('internal', { detail: 'The stored command wrote nothing' });
    if (!(res instanceof Response)) {
      run(db, "UPDATE idempotency_keys SET status = 'completed', response = ? WHERE credential = ? AND key = ?",
        JSON.stringify({ status: res.status ?? 200, contentType: 'application/json', location: null, body: JSON.stringify(res.body) }), owner, key);
    }
  } catch (err) {
    if (getApproval(db, a.id)?.status === 'executing') failExecution(deps, a, err);
  }
  return getApproval(db, a.id)!;
}

// Deciding needs a fresh session (re-authenticated in the last 10 minutes), on top of the boundary's
// session-only rule that already refuses every API credential.
function freshDecisionCheck(db: DB) {
  return ({ operation, credential }: { operation: Operation; credential: Credential }) =>
    operation.operationId === DECIDE_OPERATION && credential.kind === 'session' && !isFresh(db, credential)
      ? { outcome: 'deny' as const, problem: reauthRequired() } : undefined;
}

export function installApprovals(deps: Deps, api: Api): void {
  apis.set(deps, api);
  depsByDb.set(deps.db, deps);
  const { boundary, db } = deps;
  boundary.addCheck(({ operation, target, credential }) => {
    if (gateLifted || !GATED_OPERATIONS.has(operation.operationId)) return undefined;
    const policy = matchingPolicy(db, credential, target, operation.operationId);
    return policy ? { outcome: 'needs-approval', policy: 'policy:' + policy.id } : undefined;
  });
  boundary.addCheck(freshDecisionCheck(db));
  onNeedsApproval(boundary as Boundary, requestGated);
  startApprovalSweep(deps);
}

// Gated approvals the process stopped short of running: approved but never claimed, or claimed
// and never finished. Each goes through the same execution claim, so it runs once.
export async function sweepApprovals(deps: Deps, at = now()): Promise<number> {
  const due = all<{ id: number }>(deps.db,
    `SELECT id FROM approvals WHERE status IN ('approved', 'executing') AND kind = 'gated'
     AND (status = 'approved' OR (outside_at IS NULL AND executing_at < ?) OR outside_at < ?) ORDER BY id LIMIT ?`,
    at - STUCK_EXECUTION_SEC, at - OUTSIDE_STUCK_SEC, SWEEP_BATCH);
  for (const d of due) {
    if (!deps.db.isOpen) break;
    const a = refreshApproval(deps, d.id);
    if (a?.status === 'approved') await executeApproval(deps, d.id);
  }
  return due.length;
}

// Finished approvals (a custom one can hold 64 KB of command) go after the retention, in short
// batches by the finished_at index.
export function pruneApprovals(db: DB, at = now(), opts: { batchSize?: number; maxBatches?: number } = {}): number {
  const batchSize = opts.batchSize ?? 500;
  const maxBatches = opts.maxBatches ?? 20;
  let removed = 0;
  for (let i = 0; i < maxBatches; i++) {
    const n = Number(run(db,
      `DELETE FROM approvals WHERE id IN (SELECT id FROM approvals WHERE finished_at IS NOT NULL AND finished_at < ?
       AND status IN ('denied', 'expired', 'cancelled', 'executed', 'failed') ORDER BY finished_at LIMIT ?)`, at - FINISHED_RETENTION_SEC, batchSize).changes);
    removed += n;
    if (n < batchSize) break;
  }
  return removed;
}

const sweeping = new WeakSet<DB>();

// At startup and every half minute; pruning at most hourly. Timers never keep the process alive.
function startApprovalSweep(deps: Deps): void {
  if (sweeping.has(deps.db)) return;
  sweeping.add(deps.db);
  let pruned = 0;
  let busy = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  const tick = async () => {
    if (busy) return;
    if (!deps.db.isOpen) return void clearInterval(timer);
    busy = true;
    try {
      await sweepApprovals(deps);
      const t = now();
      if (t - pruned >= PRUNE_EVERY_SEC && deps.db.isOpen) {
        pruned = t;
        pruneApprovals(deps.db, t);
      }
    } catch (err) {
      if (deps.db.isOpen) console.error('approval sweep failed', err);
    } finally {
      busy = false;
    }
  };
  timer = setInterval(() => void tick(), SWEEP_EVERY_MS);
  timer.unref();
  setTimeout(() => void tick(), 0).unref();
}

// P10's extension point: when a webhook endpoint is turned off, the agent's owner hears about it.
onEndpointDisabled((db, ep, reason) => {
  const deps = depsByDb.get(db);
  if (!deps) return;
  const owner = agentOwner(db, ep.owner_user_id) ?? (userKind(db, ep.owner_user_id) === 'human' ? ep.owner_user_id : null);
  if (owner == null) return;
  const why = reason === 'gone' ? "the receiver answered that it's gone" : 'deliveries kept failing for three days';
  const payload = {
    title: userName(db, ep.owner_user_id) + "'s webhook was turned off",
    body: BRAND.name + ' stopped sending to ' + safeHost(ep.url) + ' because ' + why + '. Turn it back on from the agent settings.',
    url: deps.config.publicUrl + '/w/' + ep.workspace_id + '/settings/agents',
    tag: 'webhook-' + ep.id,
  };
  later(deps, ep.workspace_id, [owner], payload, 'webhook disabled push failed');
});

const safeHost = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return 'its URL';
  }
};

