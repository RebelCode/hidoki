import { syntheticOperation } from '../api/boundary.ts';
import { newRequestId } from '../auth/middleware.ts';
import { all, jsonParse, now, one, run, type DB } from '../db/db.ts';
import type { ChannelRow, RecurringPauseReason, RecurringThreadRow, ThreadTemplateRow, UserRow } from '../db/rows.ts';
import type { Deps } from '../http.ts';
import { canSeeChannel, workspaceRole } from '../permissions.ts';
import { channelTarget, createThreadRecord, storedAudience, type ThreadRow } from '../routes/threads.ts';
import { agentHold, responsibleFor } from './agents.ts';
import { eventLogFor } from './event-log.ts';
import { notifyUsers } from './notify.ts';
import { fillDate, nextOccurrence, parseRule, type Rule } from './recurrence.ts';
import { registerSweep } from './scheduler.ts';

// Thread templates and recurring threads. A recurring thread posts a new thread in its channel at
// each time its rule gives, as its author, after checking again that they may still post there.
// The post and the move to the next time commit together, so a crash never posts a run twice.
// A run that can't post pauses the recurring thread and tells its author and the channel's admins.
// One that fails some other way keeps its due time (next_at) and is tried again at retry_at.

export const MAX_TEMPLATES_PER_CHANNEL = 20;
export const MAX_RECURRING_PER_CHANNEL = 20;
// A run more than this late (the server was down) is skipped, never posted as a backlog.
export const MISSED_RUN_LIMIT_SEC = 12 * 3600;
export const SWEEP_BATCH = 50;
export const RETRY_AFTER_SEC = 60;

export const getTemplate = (db: DB, id: number) => one<ThreadTemplateRow>(db, 'SELECT * FROM thread_templates WHERE id = ?', id);
export const getRecurring = (db: DB, id: number) => one<RecurringThreadRow>(db, 'SELECT * FROM recurring_threads WHERE id = ?', id);

const ids = (text: string | null) => (text == null ? null : jsonParse<number[]>(text, []));
type Audience = 'participants' | 'channel' | 'thread' | null;

export function templateJson(row: ThreadTemplateRow) {
  return {
    object: 'thread_template' as const,
    id: row.id,
    workspaceId: row.workspace_id,
    channelId: row.channel_id,
    name: row.name,
    title: row.title,
    content: row.content,
    recipients: ids(row.recipients),
    groups: ids(row.groups),
    notifyAudience: (row.notify_audience ?? null) as Audience,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function recurringJson(row: RecurringThreadRow) {
  return {
    object: 'recurring_thread' as const,
    id: row.id,
    workspaceId: row.workspace_id,
    channelId: row.channel_id,
    templateId: row.template_id,
    authorId: row.author_id,
    title: row.title,
    content: row.content,
    recipients: ids(row.recipients),
    groups: ids(row.groups),
    notifyAudience: (row.notify_audience ?? null) as Audience,
    rule: jsonParse<Rule>(row.rule, { freq: 'weekly', interval: 1, weekdays: [1], time: '09:00' }),
    timezone: row.timezone,
    startsAt: row.starts_at,
    nextAt: row.next_at,
    paused: row.next_at == null,
    pausedReason: row.paused_reason,
    lastPostedAt: row.last_posted_at,
    lastThreadId: row.last_thread_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// Templates go to whoever can see the channel, as its threads do. Recurring threads are drafts of
// posts to come, which guests can't list, so guests in the channel don't hear of them either.
export function emitTemplate(deps: Pick<Deps, 'events'>, row: ThreadTemplateRow): void {
  deps.events.toChannel(row.channel_id, 'thread_template.updated', { template: templateJson(row), channelId: row.channel_id });
}
export function emitTemplateDeleted(deps: Pick<Deps, 'events'>, row: ThreadTemplateRow): void {
  deps.events.toChannel(row.channel_id, 'thread_template.deleted', { id: row.id, channelId: row.channel_id });
}
export function emitRecurring(deps: Pick<Deps, 'events'>, row: RecurringThreadRow): void {
  deps.events.toChannelMembers(row.channel_id, 'recurring_thread.updated', { recurringThread: recurringJson(row), channelId: row.channel_id });
}
export function emitRecurringDeleted(deps: Pick<Deps, 'events'>, row: RecurringThreadRow): void {
  deps.events.toChannelMembers(row.channel_id, 'recurring_thread.deleted', { id: row.id, channelId: row.channel_id });
}

// The words after "is paused:" in the notification.
export function pauseReasonText(reason: RecurringPauseReason): string {
  switch (reason) {
    case 'not_member':
      return 'its author is no longer in the channel';
    case 'archived':
      return 'the channel was archived';
    case 'read_only':
      return 'the workspace is read-only';
    case 'author_removed':
      return 'its author left the workspace';
    case 'agent_paused':
      return 'the agent that posts it is paused';
    case 'credential_revoked':
      return "the agent's key was revoked";
    default:
      return 'it was paused';
  }
}

export class PauseFailure extends Error {
  readonly reason: RecurringPauseReason;
  constructor(reason: RecurringPauseReason) {
    super(reason);
    this.reason = reason;
  }
}

// The checks a person's own new thread would pass, run as the author now. Throws PauseFailure.
export function checkRun(deps: Pick<Deps, 'db' | 'billing'>, row: RecurringThreadRow): { user: UserRow; channel: ChannelRow } {
  const { db } = deps;
  const user = one<UserRow>(db, 'SELECT * FROM users WHERE id = ? AND removed = 0', row.author_id);
  if (!user || !workspaceRole(db, row.workspace_id, user.id)) throw new PauseFailure('author_removed');
  const hold = agentHold(db, user, row.credential_id);
  if (hold) throw new PauseFailure(hold);
  if (deps.billing?.isReadOnlyWorkspace(row.workspace_id)) throw new PauseFailure('read_only');
  const channel = one<ChannelRow>(db, 'SELECT * FROM channels WHERE id = ?', row.channel_id);
  if (!channel || !canSeeChannel(db, user.id, channel.id)) throw new PauseFailure('not_member');
  if (channel.archived) throw new PauseFailure('archived');
  return { user, channel };
}

// Posts one thread from the row, {date} filled in for `runAt` in the thread's time zone and the
// author's language. Runs inside the caller's boundary mutation.
export function postRun(deps: Deps, row: RecurringThreadRow, user: UserRow, channel: ChannelRow, runAt: number): ThreadRow {
  const fill = (text: string) => fillDate(text, runAt, user.lang, row.timezone);
  const thread = createThreadRecord(deps, {
    channel,
    title: fill(row.title).slice(0, 300),
    content: fill(row.content),
    ...storedAudience(deps.db, row.workspace_id, row),
    notifyAudience: (row.notify_audience ?? undefined) as 'participants' | 'channel' | 'thread' | undefined,
    creatorId: user.id,
    creatorName: user.name,
    stamp: { ai: row.ai === 1, viaClientId: row.via_client_id },
  });
  return thread;
}

// The next run after `after`, or null when the rule is unreadable (it then stays paused).
export function nextRun(row: Pick<RecurringThreadRow, 'rule' | 'timezone' | 'starts_at'>, after: number): number | null {
  const rule = parseRule(row.rule);
  if (!rule) return null;
  try {
    return nextOccurrence(rule, row.timezone, row.starts_at, after);
  } catch {
    return null;
  }
}

// Pauses it and, for anything but a manual pause, tells its author and the channel's admins.
export function pauseRecurring(deps: Deps, row: RecurringThreadRow, reason: RecurringPauseReason): RecurringThreadRow {
  const { db } = deps;
  run(db, 'UPDATE recurring_threads SET next_at = NULL, retry_at = NULL, paused_reason = ?, updated_at = ? WHERE id = ?', reason, now(), row.id);
  const paused = getRecurring(db, row.id)!;
  emitRecurring(deps, paused);
  if (reason !== 'manual') tellPaused(deps, paused, reason);
  return paused;
}

function tellPaused(deps: Deps, row: RecurringThreadRow, reason: RecurringPauseReason): void {
  const { db } = deps;
  const channel = one<{ name: string }>(db, 'SELECT name FROM channels WHERE id = ?', row.channel_id);
  const admins = all<{ user_id: number }>(db,
    "SELECT user_id FROM workspace_users WHERE workspace_id = ? AND role = 'ADMIN' AND removed = 0", row.workspace_id)
    .map((r) => r.user_id)
    .filter((id) => canSeeChannel(db, id, row.channel_id));
  const why = `is paused: ${pauseReasonText(reason)}.`;
  tellAuthor(deps, row, 'Recurring thread paused', `The recurring thread "${row.title}" in #${channel?.name ?? 'a channel'} ${why}`, why, admins);
}

// Tells its author, or whoever answers for the agent that is, and `others`.
function tellAuthor(deps: Deps, row: RecurringThreadRow, title: string, body: string, what: string, others: number[] = []): void {
  const { db } = deps;
  const told = responsibleFor(db, row.workspace_id, row.author_id);
  const agent = one<{ name: string }>(db, "SELECT name FROM users WHERE id = ? AND kind = 'agent'", row.author_id);
  // An agent's owner may not see the channel: they hear what happened, not what or where it posts.
  const outside = agent ? told.filter((id) => !others.includes(id) && !canSeeChannel(db, id, row.channel_id)) : [];
  // A mention, so it reaches people whose levels are set to mentions only.
  void notifyUsers(deps, {
    workspaceId: row.workspace_id, userIds: [...told.filter((id) => !outside.includes(id)), ...others], kind: 'mention', title, body,
    url: `${deps.config.publicUrl}/w/${row.workspace_id}/ch/${row.channel_id}`,
  }).catch(() => {});
  if (outside.length) {
    void notifyUsers(deps, {
      workspaceId: row.workspace_id, userIds: outside, kind: 'mention', title, body: `A recurring thread ${agent!.name} set up ${what}`,
      url: `${deps.config.publicUrl}/w/${row.workspace_id}/settings/agents`,
    }).catch(() => {});
  }
}

// A run given up for being too late, whether the server was down or it kept failing.
function tellNotPosted(deps: Deps, row: RecurringThreadRow, due: number, next: number | null): void {
  const { db } = deps;
  const channel = one<{ name: string }>(db, 'SELECT name FROM channels WHERE id = ?', row.channel_id);
  const lang = one<{ lang: string }>(db, 'SELECT lang FROM users WHERE id = ?', row.author_id)?.lang ?? 'en';
  const what = `wasn't posted.${next == null ? '' : ' The next one is due as planned.'}`;
  tellAuthor(deps, row, 'Recurring thread not posted',
    `The recurring thread "${fillDate(row.title, due, lang, row.timezone)}" in #${channel?.name ?? 'a channel'} ${what}`, what);
}

// Posts one run and records it. `advance` moves the schedule to that time (a scheduled run; null
// pauses it when the rule has no next time); left out, the schedule stays (Post now). Runs inside
// the caller's boundary mutation, so the thread and the schedule commit together.
export function recordRun(deps: Deps, row: RecurringThreadRow, user: UserRow, channel: ChannelRow, runAt: number, advance?: number | null): ThreadRow {
  const { db } = deps;
  const thread = postRun(deps, row, user, channel, runAt);
  const at = now();
  if (advance !== undefined) {
    run(db, 'UPDATE recurring_threads SET next_at = ?, retry_at = NULL, paused_reason = ?, last_posted_at = ?, last_thread_id = ?, updated_at = ? WHERE id = ?',
      advance, advance == null ? 'manual' : null, at, thread.id, at, row.id);
  } else {
    run(db, 'UPDATE recurring_threads SET last_posted_at = ?, last_thread_id = ?, updated_at = ? WHERE id = ?', at, thread.id, at, row.id);
  }
  emitRecurring(deps, getRecurring(db, row.id)!);
  return thread;
}

// A scheduled run, as its author, through the boundary like a person's own post.
function postScheduledRun(deps: Deps, row: RecurringThreadRow, runAt: number, advance: number | null): ThreadRow {
  const { user, channel } = checkRun(deps, row);
  return deps.boundary.mutate(
    { operation: syntheticOperation('postRecurringThread'), credential: null, user, target: channelTarget(channel), delegation: null, requestId: newRequestId() },
    () => recordRun(deps, row, user, channel, runAt, advance),
  );
}

// One due row. Returns the thread it posted, or null.
export function runRecurring(deps: Deps, row: RecurringThreadRow, at = now()): ThreadRow | null {
  const { db } = deps;
  const due = row.next_at!;
  const next = nextRun(row, at);
  if (at - due > MISSED_RUN_LIMIT_SEC) {
    // Too late: give it up and go on to the next time that's still ahead.
    run(db, "UPDATE recurring_threads SET next_at = ?, retry_at = NULL, paused_reason = CASE WHEN ? IS NULL THEN 'manual' ELSE NULL END, updated_at = ? WHERE id = ?", next, next, now(), row.id);
    emitRecurring(deps, getRecurring(db, row.id)!);
    tellNotPosted(deps, row, due, next);
    return null;
  }
  try {
    return postScheduledRun(deps, row, due, next);
  } catch (err) {
    if (!db.isOpen) return null;
    if (err instanceof PauseFailure) {
      pauseRecurring(deps, row, err.reason);
      return null;
    }
    // Anything else is tried again a minute later, until the run is too late to post.
    console.error('recurring thread failed, retrying', err);
    run(db, 'UPDATE recurring_threads SET retry_at = ?, updated_at = ? WHERE id = ?', at + RETRY_AFTER_SEC, now(), row.id);
    return null;
  }
}

export async function sweepRecurringThreads(deps: Deps, at = now()): Promise<number> {
  const due = all<RecurringThreadRow>(deps.db,
    'SELECT * FROM recurring_threads WHERE next_at IS NOT NULL AND next_at <= ? AND (retry_at IS NULL OR retry_at <= ?) ORDER BY next_at, id LIMIT ?', at, at, SWEEP_BATCH);
  let posted = 0;
  for (const row of due) {
    if (!deps.db.isOpen) break;
    if (runRecurring(deps, row, at)) posted++;
  }
  return posted;
}

// Someone left or was removed from a workspace: their recurring threads there pause at once.
export function pauseAuthorEverywhere(deps: Deps, workspaceId: number, userId: number): number {
  const rows = all<RecurringThreadRow>(deps.db,
    'SELECT * FROM recurring_threads WHERE workspace_id = ? AND author_id = ? AND next_at IS NOT NULL', workspaceId, userId);
  for (const row of rows) pauseRecurring(deps, row, 'author_removed');
  return rows.length;
}

// The event log replays these to whoever can see the channel now, with the current row.
export function installRecurringThreads(db: DB): void {
  const log = eventLogFor(db);
  log.addProjector('thread_template', (row, viewer) => {
    const t = row.object_id == null ? undefined : getTemplate(db, row.object_id);
    return t && canSeeChannel(db, viewer.userId, t.channel_id) ? templateJson(t) : undefined;
  });
  log.addProjector('recurring_thread', (row, viewer) => {
    const r = row.object_id == null ? undefined : getRecurring(db, row.object_id);
    return r && canSeeChannel(db, viewer.userId, r.channel_id) ? recurringJson(r) : undefined;
  });
}


registerSweep('recurring-threads', (deps, at) => sweepRecurringThreads(deps, at));