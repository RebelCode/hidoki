import type { Boundary } from '../api/boundary.ts';
import { problem } from '../api/problems.ts';
import { all, getSetting, jsonParse, now, one, run, setSetting, tx, type DB } from '../db/db.ts';
import type { AgentRow } from '../db/rows.ts';
import type { Deps } from '../http.ts';
import { agentCanBeDispatched, canSeeConversation, canSeeThread, visibleUserIdsForConversation, visibleUserIdsForThread, type DispatchPlace } from '../permissions.ts';
import { canManageAgent } from './agents.ts';
import { approverIds, parseApprovers } from './approvals.ts';
import { parseMentions } from './mentions.ts';
import { eventLogFor, RETENTION_DAYS, type Audience, type EventRow } from './event-log.ts';
import { postConversationSystemMessage, postThreadSystemMessage, type ConversationSystemType, type ThreadSystemType } from './system-messages.ts';

// Dispatch and runs (API-SPEC 3.12). A post that mentions an agent, a DM to one, or a new thread
// in a channel where it's a default recipient creates a run: one unit of agent work, claimed under
// a lease whose generation every run-linked write has to name. Dispatch reads committed posts from
// the event log, so every write path (REST, compat, sync) wakes agents the same way.

export const ACTIVE_STATUSES = ['pending', 'working', 'awaiting_input'] as const;
export type RunStatus = (typeof ACTIVE_STATUSES)[number] | 'completed' | 'failed' | 'cancelled' | 'stale';
export type RunTrigger = 'mention' | 'dm' | 'thread' | 'approval';
export type PlanStep = { title: string; status: 'pending' | 'in_progress' | 'done' | 'failed' };

export type RunRow = {
  id: number;
  agent_id: number;
  workspace_id: number;
  trigger: RunTrigger;
  trigger_key: string;
  triggered_by: number | null;
  source_type: string | null;
  source_id: number | null;
  thread_id: number | null;
  channel_id: number | null;
  conversation_id: number | null;
  status: RunStatus;
  status_text: string;
  plan: string | null;
  generation: number;
  lease_until: number | null;
  lease_expiries: number;
  cancel_requested_at: number | null;
  cancel_requested_by: number | null;
  chain_depth: number;
  parent_run_id: number | null;
  created_at: number;
  claimed_at: number | null;
  finished_at: number | null;
  updated_at: number;
  usage: string | null;
};

export const LEASE_SEC = 60;
// A lease that lapses returns the run to pending this many times; the next lapse makes it stale.
export const MAX_LEASE_EXPIRIES = 3;
// A run started by an agent's post is one deeper than the run that post came from; none starts at this depth.
export const MAX_CHAIN_DEPTH = 3;
export const THREAD_RUNS_PER_HOUR = 20;
const SWEEP_EVERY_MS = 15_000;
const SWEEP_BATCH = 500;
// Finished runs are kept this long. Trigger keys outlive the event log by as much again, so no
// post that can still be replayed from it is dispatched twice.
export const FINISHED_RUN_RETENTION_SEC = 30 * 86400;
export const TRIGGER_RETENTION_SEC = (RETENTION_DAYS + 30) * 86400;
const PRUNE_EVERY_SEC = 3600;
const CATCH_UP_PAGE = 500;
const CURSOR_KEY = 'dispatch_cursor';
const NOTE_TYPE = 'AGENT_DISPATCH_STOPPED';
const ACTIVE_SQL = `status IN ('pending', 'working', 'awaiting_input')`;
const TRIGGER_TYPES: ReadonlySet<string> = new Set(['thread.created', 'comment.created', 'message.created']);

export const isActive = (r: Pick<RunRow, 'status'>) => (ACTIVE_STATUSES as readonly string[]).includes(r.status);

export const getRun = (db: DB, id: number) => one<RunRow>(db, 'SELECT * FROM runs WHERE id = ?', id);

const agentOf = (db: DB, agentId: number) => one<AgentRow>(db, 'SELECT * FROM agents WHERE user_id = ?', agentId);

// The agent itself, or a person who manages it (its owner or an admin), may drive its runs.
export function managesRun(db: DB, r: RunRow, userId: number): boolean {
  if (userId === r.agent_id) return true;
  const agent = agentOf(db, r.agent_id);
  if (!agent) return false;
  const kind = one<{ kind: string }>(db, 'SELECT kind FROM users WHERE id = ?', userId)?.kind;
  return kind === 'human' && canManageAgent(db, agent, userId);
}

// People who can see the run's thread or conversation see its status text and plan.
export function seesRun(db: DB, r: RunRow, userId: number): boolean {
  if (r.thread_id != null) return canSeeThread(db, userId, r.thread_id);
  if (r.conversation_id != null) return canSeeConversation(db, userId, r.conversation_id);
  return false;
}

export function runJson(r: RunRow, full: boolean) {
  return {
    object: 'run' as const,
    id: r.id,
    agentId: r.agent_id,
    workspaceId: r.workspace_id,
    trigger: r.trigger,
    source: r.source_type && r.source_id != null ? { type: r.source_type, id: r.source_id } : null,
    threadId: r.thread_id,
    channelId: r.channel_id,
    conversationId: r.conversation_id,
    status: r.status,
    statusText: r.status_text,
    plan: jsonParse<PlanStep[] | null>(r.plan, null),
    cancelRequested: r.cancel_requested_at != null,
    chainDepth: r.chain_depth,
    createdAt: r.created_at,
    claimedAt: r.claimed_at,
    finishedAt: r.finished_at,
    updatedAt: r.updated_at,
    ...(full
      ? {
          generation: r.generation,
          leaseUntil: r.lease_until,
          cancelRequestedAt: r.cancel_requested_at,
          parentRunId: r.parent_run_id,
          triggeredBy: r.triggered_by,
        }
      : {}),
  };
}

export type RunJson = ReturnType<typeof runJson>;

const withoutText = (json: RunJson): RunJson => ({ ...json, statusText: '', plan: null });

// Where a run sits now: its thread's channel, not the copy on the run row, which a move can leave stale.
function channelOf(db: DB, r: RunRow): number | null {
  if (r.thread_id != null) {
    const t = one<{ channel_id: number }>(db, 'SELECT channel_id FROM threads WHERE id = ?', r.thread_id);
    if (t) return t.channel_id;
  }
  return r.channel_id;
}

// The policy, if any, that gates the agent's posts where the run sits.
function gatingPolicy(db: DB, r: RunRow) {
  const sql = "SELECT workspace_id, approvers FROM approval_policies WHERE kind = 'agent_post' AND ";
  if (r.conversation_id != null) return one<{ workspace_id: number; approvers: string }>(db, sql + 'conversation_id = ?', r.conversation_id);
  const channelId = channelOf(db, r);
  if (channelId != null) return one<{ workspace_id: number; approvers: string }>(db, sql + 'channel_id = ?', channelId);
  return undefined;
}

// The run as one person may see it: everything for the agent and whoever manages it; for people
// who can see its thread or conversation, its state, and its status text and plan too unless the
// place lets agents post only with approval and they aren't an approver there (those words would
// reach the place unapproved). Undefined for everyone else.
export function runJsonFor(db: DB, r: RunRow, userId: number): RunJson | undefined {
  if (managesRun(db, r, userId)) return runJson(r, true);
  if (!seesRun(db, r, userId)) return undefined;
  const json = runJson(r, false);
  const policy = gatingPolicy(db, r);
  return policy && !approverIds(db, policy.workspace_id, parseApprovers(policy.approvers)).includes(userId) ? withoutText(json) : json;
}

// run.* events go to the agent, its owner and whoever can see the run's thread or conversation
// (API-SPEC 3.10); the log keeps ids, and live copies carry the run without its lease.
function announce(db: DB, r: RunRow, type: string, extra: Record<string, unknown> = {}): void {
  const owner = agentOf(db, r.agent_id)?.owner_id ?? null;
  const users = [...new Set([r.agent_id, ...(owner != null ? [owner] : [])])];
  const viewers = r.thread_id != null ? visibleUserIdsForThread(db, r.thread_id)
    : r.conversation_id != null ? visibleUserIdsForConversation(db, r.conversation_id) : [];
  const channelId = channelOf(db, r);
  const audience: Audience = { users, ...(channelId != null ? { channel: channelId } : r.conversation_id != null ? { conversation: r.conversation_id } : {}) };
  const data = { id: r.id, threadId: r.thread_id, channelId, conversationId: r.conversation_id };
  eventLogFor(db).record(
    { type, workspaceId: r.workspace_id, data, audience, channelId, threadId: r.thread_id, conversationId: r.conversation_id },
    // One copy goes to everyone, so where a policy gates the agent's posts it carries no text.
    { userIds: [...new Set([...users, ...viewers])], event: { type, workspaceId: r.workspace_id, data: { ...(gatingPolicy(db, r) ? withoutText(runJson(r, false)) : runJson(r, false)), ...extra } } },
  );
}

// Applies a lapsed lease: a stopping run is cancelled, any other returns to pending for a fresh
// claim, until it has lapsed too often and goes stale. The UPDATE is conditional on the generation,
// so a claim that renewed the lease in between wins.
function lapse(db: DB, r: RunRow, at: number): RunRow {
  if (r.status !== 'working' || r.lease_until == null || r.lease_until >= at) return r;
  return tx(db, () => {
    const next: RunStatus = r.cancel_requested_at != null ? 'cancelled' : r.lease_expiries + 1 > MAX_LEASE_EXPIRIES ? 'stale' : 'pending';
    const changed = Number(run(db,
      `UPDATE runs SET status = ?, lease_until = NULL, lease_expiries = lease_expiries + 1, updated_at = ?,
         finished_at = CASE WHEN ? = 'pending' THEN NULL ELSE ? END
       WHERE id = ? AND status = 'working' AND generation = ? AND lease_until < ?`,
      next, at, next, at, r.id, r.generation, at).changes);
    const fresh = getRun(db, r.id)!;
    if (changed) announce(db, fresh, 'run.updated');
    return fresh;
  });
}

export function settleRun(db: DB, r: RunRow, at = now()): RunRow {
  return lapse(db, r, at);
}

// Lapsed leases across the server, in capped batches. Runs on a timer, and lazily wherever a run is read.
export function sweepRuns(deps: Pick<Deps, 'db'>, at = now()): number {
  const lapsed = all<RunRow>(deps.db, "SELECT * FROM runs WHERE status = 'working' AND lease_until < ? ORDER BY id LIMIT ?", at, SWEEP_BATCH);
  for (const r of lapsed) lapse(deps.db, r, at);
  return lapsed.length;
}

const conflict = (code: string, detail: string) => problem('conflict', { code, detail, legacy: { status: 409, code, message: detail } });
export const staleRun = (detail: string) => problem('stale-run', { detail, legacy: { status: 409, code: 'stale_run', message: detail } });

// One conditional UPDATE, so two workers can't both win: the claim bumps the generation and takes
// a 60-second lease.
export function claimRun(db: DB, id: number, at = now()): RunRow {
  const changed = Number(run(db,
    `UPDATE runs SET status = 'working', generation = generation + 1, lease_until = ?, claimed_at = coalesce(claimed_at, ?), updated_at = ?
     WHERE id = ? AND status = 'pending' AND cancel_requested_at IS NULL`, at + LEASE_SEC, at, at, id).changes);
  const r = getRun(db, id)!;
  if (!changed) {
    if (r.cancel_requested_at != null) throw conflict('run_stopped', 'This run was stopped');
    if (r.status === 'working') throw conflict('run_claimed', 'Another worker holds this run');
    throw conflict('run_not_pending', `This run is ${r.status.replace('_', ' ')}`);
  }
  announce(db, r, 'run.updated');
  return r;
}

// The run is still this worker's: claimed at this generation, its lease live, and not stopped.
export function requireCurrent(r: RunRow, generation: number | null | undefined, at = now()): void {
  if (r.cancel_requested_at != null) throw staleRun('This run was stopped; acknowledge with POST /runs/:id/cancelled');
  if (r.status !== 'working' || generation !== r.generation || r.lease_until == null || r.lease_until < at) {
    throw staleRun(`This run is at generation ${r.generation} and ${r.status.replace('_', ' ')}; claim it again before writing`);
  }
}

export type Progress = { statusText?: string; plan?: PlanStep[] | null; awaitingInput?: boolean };

export function reportProgress(db: DB, r: RunRow, generation: number, p: Progress, at = now()): RunRow {
  requireCurrent(r, generation, at);
  const waiting = p.awaitingInput === true;
  run(db,
    `UPDATE runs SET status = ?, status_text = coalesce(?, status_text), plan = CASE WHEN ? THEN ? ELSE plan END,
       lease_until = ?, updated_at = ? WHERE id = ?`,
    waiting ? 'awaiting_input' : 'working', p.statusText ?? null, p.plan !== undefined ? 1 : 0, p.plan == null ? null : JSON.stringify(p.plan),
    waiting ? null : at + LEASE_SEC, at, r.id);
  const fresh = getRun(db, r.id)!;
  announce(db, fresh, 'run.updated');
  return fresh;
}

export function finishRun(db: DB, r: RunRow, generation: number, outcome: { status: 'completed' | 'failed'; statusText?: string }, at = now()): RunRow {
  if (r.cancel_requested_at != null && isActive(r) && generation === r.generation) return acknowledgeCancel(db, r, generation, at);
  requireCurrent(r, generation, at);
  run(db, 'UPDATE runs SET status = ?, status_text = coalesce(?, status_text), lease_until = NULL, finished_at = ?, updated_at = ? WHERE id = ?',
    outcome.status, outcome.statusText ?? null, at, at, r.id);
  const fresh = getRun(db, r.id)!;
  announce(db, fresh, 'run.updated');
  return fresh;
}

// Stop: writes are refused from now on. A run nobody holds ends at once; a claimed one shows
// "Stopping" until its agent acknowledges or its lease lapses.
export function requestCancel(db: DB, r: RunRow, by: number, at = now()): RunRow {
  if (!isActive(r) || r.cancel_requested_at != null) return r;
  const held = r.status === 'working';
  run(db,
    `UPDATE runs SET cancel_requested_at = ?, cancel_requested_by = ?, updated_at = ?,
       status = CASE WHEN ? THEN status ELSE 'cancelled' END, finished_at = CASE WHEN ? THEN NULL ELSE ? END, lease_until = CASE WHEN ? THEN lease_until ELSE NULL END
     WHERE id = ?`, at, by, at, held ? 1 : 0, held ? 1 : 0, at, held ? 1 : 0, r.id);
  const fresh = getRun(db, r.id)!;
  announce(db, fresh, held ? 'run.cancel_requested' : 'run.updated');
  return fresh;
}

// Stops everything an agent has open, when it turns into a plain app that takes no runs.
export function stopRunsOf(db: DB, agentId: number, by: number): void {
  for (const r of all<RunRow>(db, `SELECT * FROM runs WHERE agent_id = ? AND ${ACTIVE_SQL}`, agentId)) requestCancel(db, r, by);
}

export function acknowledgeCancel(db: DB, r: RunRow, generation: number | null | undefined, at = now()): RunRow {
  if (r.cancel_requested_at == null) throw conflict('run_not_stopping', 'Nobody asked this run to stop');
  if (!isActive(r)) return r;
  if (generation != null && generation !== r.generation) throw staleRun(`This run is at generation ${r.generation}`);
  run(db, "UPDATE runs SET status = 'cancelled', lease_until = NULL, finished_at = ?, updated_at = ? WHERE id = ?", at, at, r.id);
  const fresh = getRun(db, r.id)!;
  announce(db, fresh, 'run.updated');
  return fresh;
}

// ---- Triggers ----

export type Trigger = {
  agentId: number;
  agentName: string;
  workspaceId: number;
  trigger: RunTrigger;
  key: string;
  by: number;
  sourceType: 'thread' | 'comment' | 'message' | 'approval';
  sourceId: number;
  threadId: number | null;
  channelId: number | null;
  conversationId: number | null;
  depth: number;
  parentRunId: number | null;
};

type Outcome = { outcome: 'run' | 'input' | 'refused' | 'seen'; runId?: number; reason?: 'depth' | 'rate' };

function postNote(deps: Deps, t: Trigger, reason: 'depth' | 'rate'): void {
  const actor = { id: t.agentId, name: t.agentName };
  const extra = { agentId: t.agentId, agentName: t.agentName, reason, ...(reason === 'depth' ? { depth: t.depth } : { limit: THREAD_RUNS_PER_HOUR }) };
  // A note type of our own: the clients render it, and the Twist sync leaves system rows alone.
  if (t.threadId != null) postThreadSystemMessage(deps, t.threadId, NOTE_TYPE as ThreadSystemType, actor, extra);
  else if (t.conversationId != null) postConversationSystemMessage(deps, t.conversationId, NOTE_TYPE as ConversationSystemType, actor, extra);
}

function rateNoteRecent(db: DB, t: Pick<Trigger, 'threadId' | 'conversationId'>, at: number): boolean {
  const [table, column, place] = t.threadId != null ? ['comments', 'thread_id', t.threadId] : ['conversation_messages', 'conversation_id', t.conversationId];
  return !!one(db,
    `SELECT 1 FROM ${table} WHERE ${column} = ? AND posted_at > ? AND system_message IS NOT NULL
     AND json_extract(system_message, '$.type') = ? AND json_extract(system_message, '$.reason') = 'rate'`, place, at - 3600, NOTE_TYPE);
}

// Starts a run, or hands the trigger to the agent's active run in the same place as input, or
// refuses it with a note. The trigger row commits with the run, so a trigger is handled once.
export function fireTrigger(deps: Deps, t: Trigger, at = now()): Outcome {
  const { db } = deps;
  return tx(db, () => {
    if (one(db, 'SELECT 1 FROM run_triggers WHERE key = ?', t.key)) return { outcome: 'seen' };
    const record = (o: Outcome) => {
      run(db, 'INSERT INTO run_triggers (key, outcome, run_id, reason, created_at) VALUES (?, ?, ?, ?, ?)', t.key, o.outcome, o.runId ?? null, o.reason ?? null, at);
      return o;
    };
    if (t.depth >= MAX_CHAIN_DEPTH) {
      postNote(deps, t, 'depth');
      return record({ outcome: 'refused', reason: 'depth' });
    }
    const placeSql = t.threadId != null ? 'thread_id = ?' : 'conversation_id = ?';
    const place = t.threadId ?? t.conversationId;
    const active = one<RunRow>(db, `SELECT * FROM runs WHERE agent_id = ? AND ${placeSql} AND ${ACTIVE_SQL} AND cancel_requested_at IS NULL`, t.agentId, place);
    if (active) {
      if (active.status === 'awaiting_input') run(db, "UPDATE runs SET status = 'pending', updated_at = ? WHERE id = ?", at, active.id);
      announce(db, getRun(db, active.id)!, 'run.input', { input: { type: t.sourceType, id: t.sourceId, by: t.by, inputKey: t.key } });
      return record({ outcome: 'input', runId: active.id });
    }
    // The hourly cap holds per thread and per conversation, so two agents can't loop in a DM either.
    const recent = one<{ n: number }>(db, `SELECT count(*) AS n FROM runs WHERE ${placeSql} AND created_at > ?`, place, at - 3600)!.n;
    if (recent >= THREAD_RUNS_PER_HOUR) {
      if (!rateNoteRecent(db, t, at)) postNote(deps, t, 'rate');
      return record({ outcome: 'refused', reason: 'rate' });
    }
    const res = run(db,
      `INSERT INTO runs (agent_id, workspace_id, trigger, trigger_key, triggered_by, source_type, source_id, thread_id, channel_id, conversation_id,
         chain_depth, parent_run_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      t.agentId, t.workspaceId, t.trigger, t.key, t.by, t.sourceType, t.sourceId, t.threadId, t.channelId, t.conversationId, t.depth, t.parentRunId, at, at);
    const r = getRun(db, Number(res.lastInsertRowid))!;
    announce(db, r, 'run.created');
    return record({ outcome: 'run', runId: r.id });
  });
}

type Post = {
  sourceType: 'thread' | 'comment' | 'message';
  id: number;
  workspaceId: number;
  author: number | null;
  content: string;
  masked: boolean;
  threadId: number | null;
  channelId: number | null;
  conversationId: number | null;
};

function postOf(db: DB, row: EventRow): Post | null {
  const id = row.object_id;
  if (id == null) return null;
  if (row.type === 'comment.created') {
    const c = one<{ workspace_id: number; creator: number | null; content: string; mask: string | null; thread_id: number; channel_id: number; deleted: number; system_message: string | null }>(db,
      'SELECT workspace_id, creator, content, mask, thread_id, channel_id, deleted, system_message FROM comments WHERE id = ?', id);
    if (!c || c.deleted || c.system_message) return null;
    return { sourceType: 'comment', id, workspaceId: c.workspace_id, author: c.creator, content: c.content, masked: c.mask != null, threadId: c.thread_id, channelId: c.channel_id, conversationId: null };
  }
  if (row.type === 'thread.created') {
    const t = one<{ workspace_id: number; creator: number | null; content: string; mask: string | null; channel_id: number; deleted: number }>(db,
      'SELECT workspace_id, creator, content, mask, channel_id, deleted FROM threads WHERE id = ?', id);
    if (!t || t.deleted) return null;
    return { sourceType: 'thread', id, workspaceId: t.workspace_id, author: t.creator, content: t.content, masked: t.mask != null, threadId: id, channelId: t.channel_id, conversationId: null };
  }
  if (row.type === 'message.created') {
    const m = one<{ workspace_id: number; creator: number | null; content: string; mask: string | null; conversation_id: number; deleted: number; system_message: string | null }>(db,
      'SELECT workspace_id, creator, content, mask, conversation_id, deleted, system_message FROM conversation_messages WHERE id = ?', id);
    if (!m || m.deleted || m.system_message) return null;
    return { sourceType: 'message', id, workspaceId: m.workspace_id, author: m.creator, content: m.content, masked: m.mask != null, threadId: null, channelId: null, conversationId: m.conversation_id };
  }
  return null;
}

const agentsIn = (db: DB, workspaceId: number, ids: number[]) => ids.length === 0 ? [] : all<{ id: number; name: string }>(db,
  `SELECT u.id, u.name FROM users u JOIN agents a ON a.user_id = u.id AND a.workspace_id = ?
   WHERE u.kind = 'agent' AND u.removed = 0 AND u.id IN (SELECT value FROM json_each(?)) ORDER BY u.id`, workspaceId, JSON.stringify(ids));

// The triggers one committed post carries. Group mentions don't dispatch agents (no agent setting
// opts in yet); a masked integration post doesn't either.
function triggersOf(db: DB, row: EventRow, post: Post): Trigger[] {
  if (post.author == null || post.masked) return [];
  const wanted = new Map<number, RunTrigger>();
  for (const id of parseMentions(post.content).userIds) wanted.set(id, 'mention');
  if (post.sourceType === 'thread') {
    const ch = one<{ use_default_recipients: number; default_recipients: string }>(db,
      'SELECT use_default_recipients, default_recipients FROM channels WHERE id = ?', post.channelId);
    const recipients = new Set(jsonParse<number[]>(one<{ recipients: string }>(db, 'SELECT recipients FROM threads WHERE id = ?', post.id)?.recipients ?? '[]', []));
    if (ch?.use_default_recipients) {
      for (const id of jsonParse<number[]>(ch.default_recipients, [])) if (recipients.has(id) && !wanted.has(id)) wanted.set(id, 'thread');
    }
  }
  if (post.sourceType === 'message') {
    const members = all<{ user_id: number }>(db, 'SELECT user_id FROM conversation_users WHERE conversation_id = ?', post.conversationId).map((r) => r.user_id);
    if (members.length === 2) for (const id of members) if (id !== post.author) wanted.set(id, 'dm');
  }
  const agents = agentsIn(db, post.workspaceId, [...wanted.keys()].filter((id) => id !== post.author));
  if (!agents.length) return [];
  // The run an agent's post came from: the one its Hidoki-Run header named, if that run is in the
  // same thread or conversation, or else the author's newest active run there, so neither leaving
  // the header off nor naming a shallower run from elsewhere resets the chain.
  const authorIsAgent = one<{ kind: string }>(db, 'SELECT kind FROM users WHERE id = ?', post.author)?.kind === 'agent';
  const header = row.run_id != null ? getRun(db, row.run_id) : undefined;
  const named = header && (post.conversationId != null ? header.conversation_id === post.conversationId : header.thread_id === post.threadId) ? header : undefined;
  const parent = named ?? (authorIsAgent
    ? one<RunRow>(db, `SELECT * FROM runs WHERE agent_id = ? AND ${post.conversationId != null ? 'conversation_id' : 'thread_id'} = ? AND ${ACTIVE_SQL}
        ORDER BY id DESC LIMIT 1`, post.author, post.conversationId ?? post.threadId)
    : undefined);
  const depth = parent ? parent.chain_depth + 1 : authorIsAgent ? 1 : 0;
  const place: DispatchPlace = post.conversationId != null ? { conversationId: post.conversationId } : { channelId: post.channelId!, threadId: post.threadId! };
  return agents.filter((a) => agentCanBeDispatched(db, a.id, place, post.author!)).map((a) => {
    const trigger = wanted.get(a.id)!;
    const key = trigger === 'dm' ? `dm:${post.id}:${a.id}` : trigger === 'thread' ? `thread:${post.id}:${a.id}` : `mention:${post.sourceType}:${post.id}:${a.id}`;
    return {
      agentId: a.id, agentName: a.name, workspaceId: post.workspaceId, trigger, key, by: post.author!, sourceType: post.sourceType, sourceId: post.id,
      threadId: post.threadId, channelId: post.channelId, conversationId: post.conversationId, depth, parentRunId: parent?.id ?? null,
    };
  });
}

// Databases whose dispatch cursor is held at an event that failed; the sweep retries from there.
const retrying = new WeakSet<DB>();

// Fires the triggers of each row in order. Returns the last seq before the first failure, so the
// cursor never passes a post whose triggers didn't commit.
function dispatchRows(deps: Deps, rows: readonly EventRow[]): { through: number; failed: boolean } {
  let through = 0;
  let failed = false;
  for (const row of rows) {
    if (TRIGGER_TYPES.has(row.type)) {
      try {
        const post = postOf(deps.db, row);
        if (post) for (const t of triggersOf(deps.db, row, post)) fireTrigger(deps, t);
      } catch (err) {
        console.error('agent dispatch failed', err);
        failed = true;
      }
    }
    if (!failed) through = row.seq;
  }
  return { through, failed };
}

const advanceCursor = (db: DB, seq: number) => {
  if (seq > Number(getSetting(db, CURSOR_KEY) ?? 0)) setSetting(db, CURSOR_KEY, String(seq));
};

// Reads committed rows from the event log and fires the triggers their posts carry. Safe to run
// on the same rows again: each trigger's key is recorded with its outcome. Once an event fails,
// the cursor stays before it until a retry gets past it.
export function dispatchEventRows(deps: Deps, rows: readonly EventRow[]): void {
  const { through, failed } = dispatchRows(deps, rows);
  if (!retrying.has(deps.db)) advanceCursor(deps.db, through);
  if (failed) retrying.add(deps.db);
}

// Posts committed past the stored cursor whose triggers never ran (the process stopped between
// the commit and the dispatch, or a dispatch write failed) are dispatched again from it.
export function catchUpDispatch(deps: Deps): void {
  const log = eventLogFor(deps.db);
  const stored = getSetting(deps.db, CURSOR_KEY);
  if (stored === null) {
    setSetting(deps.db, CURSOR_KEY, String(log.highWater()));
    return;
  }
  let after = Number(stored);
  for (;;) {
    const rows = all<EventRow>(deps.db,
      "SELECT * FROM events WHERE seq > ? AND type IN ('thread.created', 'comment.created', 'message.created') ORDER BY seq LIMIT ?", after, CATCH_UP_PAGE);
    if (!rows.length) break;
    const { through, failed } = dispatchRows(deps, rows);
    advanceCursor(deps.db, through);
    if (failed) {
      retrying.add(deps.db);
      return;
    }
    after = rows[rows.length - 1]!.seq;
    if (rows.length < CATCH_UP_PAGE) break;
  }
  retrying.delete(deps.db);
}

// Finished runs past their retention, and trigger keys past theirs, in short batches by index.
export function pruneRuns(db: DB, at = now(), opts: { batchSize?: number; maxBatches?: number } = {}): { runs: number; triggers: number } {
  const batchSize = opts.batchSize ?? 500;
  const maxBatches = opts.maxBatches ?? 20;
  const batches = (sql: string, cutoff: number) => {
    let removed = 0;
    for (let i = 0; i < maxBatches; i++) {
      const n = Number(run(db, sql, cutoff, batchSize).changes);
      removed += n;
      if (n < batchSize) break;
    }
    return removed;
  };
  return {
    runs: batches(`DELETE FROM runs WHERE id IN (SELECT id FROM runs WHERE finished_at IS NOT NULL AND finished_at < ?
      AND status IN ('completed', 'failed', 'cancelled', 'stale') ORDER BY finished_at LIMIT ?)`, at - FINISHED_RUN_RETENTION_SEC),
    triggers: batches('DELETE FROM run_triggers WHERE rowid IN (SELECT rowid FROM run_triggers WHERE created_at < ? ORDER BY created_at LIMIT ?)', at - TRIGGER_RETENTION_SEC),
  };
}

// Run-linked writes name their run and its generation (Hidoki-Run on REST). The boundary refuses
// one from a lease that isn't current, or from a run someone stopped, with 409 stale-run.
function installRunCheck(boundary: Boundary): void {
  const { db } = boundary;
  boundary.addCheck(({ operation, credential, delegation }) => {
    if (!operation.mutating || delegation?.runId == null) return undefined;
    const found = getRun(db, delegation.runId);
    if (!found || found.agent_id !== credential.userId) return { outcome: 'deny', problem: problem('not-found', { detail: 'Run not found' }) };
    const r = settleRun(db, found);
    try {
      requireCurrent(r, delegation.generation);
    } catch (err) {
      return { outcome: 'deny', problem: err as ReturnType<typeof staleRun> };
    }
    return undefined;
  });
}

const installed = new WeakSet<DB>();

export function installDispatch(deps: Deps): void {
  installRunCheck(deps.boundary);
  if (installed.has(deps.db)) return;
  installed.add(deps.db);
  const log = eventLogFor(deps.db);
  log.addProjector('run', (row, viewer) => {
    const r = row.object_id != null ? getRun(deps.db, row.object_id) : undefined;
    return r ? runJsonFor(deps.db, r, viewer.userId) : undefined;
  });
  catchUpDispatch(deps);
  log.addListener((rows) => dispatchEventRows(deps, rows));
  let pruned = 0;
  const timer = setInterval(() => {
    try {
      sweepRuns(deps);
      if (retrying.has(deps.db)) catchUpDispatch(deps);
      const t = now();
      if (t - pruned >= PRUNE_EVERY_SEC) {
        pruned = t;
        pruneRuns(deps.db, t);
      }
    } catch {
      clearInterval(timer);
    }
  }, SWEEP_EVERY_MS);
  timer.unref();
}
