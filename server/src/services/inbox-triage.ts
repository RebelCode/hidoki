import { z } from 'zod';
import { all, now, one, run, type DB } from '../db/db.ts';
import type { ThreadRow } from '../routes/threads.ts';
import { isApprover, type ApprovalRow } from './approvals.ts';
import { assignedThreadIds } from './follow-ups.ts';
import { parseMentions } from './mentions.ts';

// Why a thread is in someone's inbox, how much it needs them, and whether it has gone quiet. A fixed
// first pass runs on every read from what the database already knows; the butler model, when one is
// configured, can refine the bucket (services/inbox-model.ts), within limits set here.

export const BUCKETS = ['needs_you', 'worth_reading', 'skim', 'low'] as const;
export type Bucket = (typeof BUCKETS)[number];

// In the order the reason grouping shows them.
export const REASONS = ['approval', 'reminder', 'assigned', 'mention', 'direct', 'your_thread', 'participant', 'channel'] as const;
export type Reason = (typeof REASONS)[number];

export const SIGNALS = ['approval', 'reminder', 'assigned', 'open_mention', 'question', 'direct', 'your_thread', 'participant', 'favorite', 'busy', 'channel',
  'automated', 'muted', 'read'] as const;
export type Signal = (typeof SIGNALS)[number];

// What the model may say about a thread. A fixed list, so nothing a thread's text says reaches the screen.
export const MODEL_REASONS = ['asks_you', 'decision', 'relevant', 'fyi', 'routine', 'automated', 'social', 'resolved'] as const;
export type ModelReason = (typeof MODEL_REASONS)[number];

export const GROUP_BY = ['date', 'channel', 'reason', 'priority'] as const;
export type GroupBy = (typeof GROUP_BY)[number];

// Days a read thread waits with nothing new before it steps aside into Quiet; 0 turns it off.
export const QUIET_DAYS = [0, 1, 2, 3, 7, 14] as const;

export type InboxSettings = { groupBy: GroupBy; quietDays: number };
export const DEFAULT_INBOX_SETTINGS: InboxSettings = { groupBy: 'date', quietDays: 3 };

export const inboxSettingsSchema = z.object({
  groupBy: z.enum(GROUP_BY),
  quietDays: z.number().int().refine((n) => (QUIET_DAYS as readonly number[]).includes(n), `One of ${QUIET_DAYS.join(', ')} days`),
});

export function getInboxSettings(db: DB, userId: number, workspaceId: number): InboxSettings {
  const r = one<{ group_by: GroupBy; quiet_days: number }>(db, 'SELECT group_by, quiet_days FROM inbox_settings WHERE user_id = ? AND workspace_id = ?', userId, workspaceId);
  return r ? { groupBy: r.group_by, quietDays: r.quiet_days } : { ...DEFAULT_INBOX_SETTINGS };
}

export function setInboxSettings(db: DB, userId: number, workspaceId: number, patch: Partial<InboxSettings>): InboxSettings {
  const next = { ...getInboxSettings(db, userId, workspaceId), ...patch };
  run(db,
    `INSERT INTO inbox_settings (user_id, workspace_id, group_by, quiet_days, updated_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(user_id, workspace_id) DO UPDATE SET group_by = excluded.group_by, quiet_days = excluded.quiet_days, updated_at = excluded.updated_at`,
    userId, workspaceId, next.groupBy, next.quietDays, now());
  return next;
}

// Read, and nothing new for the window. New activity moves last_updated_at, which brings it back.
export const quietCutoff = (quietDays: number, at = now()) => (quietDays > 0 ? at - quietDays * 86_400 : null);
export const QUIET_SQL = 'coalesce(s.last_read_obj_index, -1) >= t.last_obj_index AND t.last_updated_at < ?';

export type Triage = {
  reason: Reason;
  bucket: Bucket;
  signals: Signal[];
  // The signals in words, for API and MCP callers; the apps show their own translations.
  why: string;
  quiet: boolean;
  source: 'rules' | 'model';
  ai?: ModelReason;
};

const SIGNAL_TEXT: Record<Signal, string> = {
  approval: 'An approval is waiting on you',
  reminder: 'You asked to be reminded',
  assigned: 'Assigned to you',
  open_mention: "Mentions you, and you haven't replied since",
  question: 'Asks you a question',
  direct: 'Sent to you directly',
  your_thread: 'A reply in your thread',
  participant: "A thread you're in",
  favorite: 'In a favorite channel',
  busy: 'Busy today',
  channel: 'New in a channel you follow',
  automated: 'Posted by an app or agent',
  muted: 'Muted',
  read: 'Nothing new since you read it',
};

const MODEL_TEXT: Record<ModelReason, string> = {
  asks_you: 'asks you for something',
  decision: 'a decision is being made',
  relevant: 'relevant to your work',
  fyi: 'for your information',
  routine: 'a routine update',
  automated: 'automated',
  social: 'social chatter',
  resolved: 'looks resolved',
};

// The facts the rules read, per thread.
export type Facts = {
  unread: boolean;
  muted: boolean;
  approval: boolean;
  // A Remind me on the thread or one of its comments has fired, and it isn't done since.
  reminder: boolean;
  // An open follow-up on the thread's first post or a comment is assigned to this person.
  assigned: boolean;
  mentioned: boolean;
  openMention: boolean;
  question: boolean;
  direct: boolean;
  mine: boolean;
  participant: boolean;
  favorite: boolean;
  busy: boolean;
  automated: boolean;
  quiet: boolean;
};

export type RuleResult = {
  bucket: Bucket;
  signals: Signal[];
  // An approval, an open follow-up, an unanswered mention, a muted thread or one read since its last post: the model can't move
  // these. Reading doesn't change the version the model's answer was cached at, so an answer given while
  // the thread was unread would otherwise outlive the read.
  locked: boolean;
  // Written to this person (a question to them, sent to them, or their own thread): only then may the model raise it to Needs you.
  addressed: boolean;
};

export function rules(f: Facts): RuleResult {
  const addressed = f.question || f.direct || f.mine || f.openMention || f.approval || f.reminder || f.assigned;
  const r = (bucket: Bucket, signals: Signal[], locked = false): RuleResult => ({ bucket, signals, locked, addressed });
  if (f.approval) return r('needs_you', ['approval'], true);
  if (f.reminder) return r('needs_you', ['reminder'], true);
  // Stays in Needs you while the follow-up is open, read or not.
  if (f.assigned) return r('needs_you', ['assigned'], true);
  if (f.openMention) return r('needs_you', ['open_mention'], true);
  if (f.muted) return r('low', ['muted'], true);
  if (f.question) return r('needs_you', ['question']);
  if (!f.unread) return r('low', ['read'], true);
  if (f.automated && !f.direct && !f.mine) return r('low', ['automated']);
  const worth: Signal[] = [];
  if (f.direct) worth.push('direct');
  if (f.mine) worth.push('your_thread');
  else if (f.participant) worth.push('participant');
  if (f.favorite) worth.push('favorite');
  if (f.busy) worth.push('busy');
  return worth.length ? r('worth_reading', worth) : r('skim', ['channel']);
}

export function reasonOf(f: Facts): Reason {
  if (f.approval) return 'approval';
  if (f.reminder) return 'reminder';
  if (f.assigned) return 'assigned';
  if (f.mentioned) return 'mention';
  if (f.direct) return 'direct';
  if (f.mine) return 'your_thread';
  if (f.participant) return 'participant';
  return 'channel';
}

// The model's bucket, kept within one step of the rules', and never Needs you for a thread that isn't
// written to this person: a thread's text can't lift itself to the top, or bury an approval.
export function withModel(rule: RuleResult, model: { bucket: Bucket } | undefined): Bucket {
  if (!model || rule.locked) return rule.bucket;
  const base = BUCKETS.indexOf(rule.bucket);
  let target = Math.min(base + 1, Math.max(base - 1, BUCKETS.indexOf(model.bucket)));
  if (target === 0 && !rule.addressed) target = 1;
  return BUCKETS[target]!;
}

export function triageOf(f: Facts, model?: { bucket: Bucket; reason: ModelReason }): Triage {
  const rule = rules(f);
  const bucket = withModel(rule, model);
  const used = model && !rule.locked;
  const why = rule.signals.map((s) => SIGNAL_TEXT[s]);
  if (used) why.push(`AI: ${MODEL_TEXT[model.reason]}`);
  return {
    reason: reasonOf(f),
    bucket,
    signals: rule.signals,
    why: why.join('. '),
    quiet: f.quiet,
    source: used ? 'model' : 'rules',
    ...(used ? { ai: model.reason } : {}),
  };
}

const ids = (rows: { id: number }[]) => JSON.stringify(rows.map((r) => r.id));
const listOf = (raw: string | null | undefined): number[] => {
  try {
    const v = JSON.parse(raw ?? '[]');
    return Array.isArray(v) ? v.filter((x): x is number => typeof x === 'number') : [];
  } catch {
    return [];
  }
};

// A question someone put to the reader: a question mark outside code and quotes.
export function asksQuestion(content: string): boolean {
  const text = content
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`]*`/g, ' ')
    .split('\n').filter((l) => !l.trimStart().startsWith('>')).join('\n');
  // Up to the last closing bracket every "](" finds one, so none is searched for past the end.
  const last = text.lastIndexOf(')') + 1;
  return /\?(\s|$|["')\]])/.test(text.slice(0, last).replace(/\]\([^)]*\)/g, ']') + text.slice(last));
}

const BUSY_POSTS = 3;
const BUSY_WINDOW = 86_400;

type Last = { thread_id: number; creator: number | null; content: string; recipients: string; obj_index: number; system_message: string | null };

// The facts for a page of threads in a handful of queries, whatever the page size.
export function threadFacts(db: DB, userId: number, rows: ThreadRow[], opts: { quietDays: number; at?: number }): Map<number, Facts> {
  const out = new Map<number, Facts>();
  if (!rows.length) return out;
  const at = opts.at ?? now();
  const list = ids(rows);
  const state = new Map(all<{ thread_id: number; last_read_obj_index: number; muted_until: number | null; reminder_at: number | null }>(db,
    'SELECT thread_id, last_read_obj_index, muted_until, reminder_at FROM thread_user_state WHERE user_id = ? AND thread_id IN (SELECT value FROM json_each(?))', userId, list)
    .map((r) => [r.thread_id, r] as const));
  // The newest post in each thread that mentions this person: 0 is the thread itself.
  const mentionedAt = new Map<number, number>();
  for (const r of all<{ id: number }>(db,
    "SELECT target_id AS id FROM mentions WHERE user_id = ? AND target_type = 'thread' AND target_id IN (SELECT value FROM json_each(?))", userId, list)) {
    mentionedAt.set(r.id, 0);
  }
  for (const r of all<{ thread_id: number; idx: number }>(db,
    `SELECT c.thread_id, max(c.obj_index) AS idx FROM comments c
     JOIN mentions mn ON mn.target_type = 'comment' AND mn.target_id = c.id AND mn.user_id = ?
     WHERE c.thread_id IN (SELECT value FROM json_each(?)) AND c.deleted = 0 GROUP BY c.thread_id`, userId, list)) {
    mentionedAt.set(r.thread_id, Math.max(r.idx, mentionedAt.get(r.thread_id) ?? -1));
  }
  const myLast = new Map(all<{ thread_id: number; idx: number }>(db,
    `SELECT thread_id, max(obj_index) AS idx FROM comments
     WHERE thread_id IN (SELECT value FROM json_each(?)) AND creator = ? AND deleted = 0 GROUP BY thread_id`, list, userId)
    .map((r) => [r.thread_id, r.idx] as const));
  const last = new Map(all<Last>(db,
    `SELECT c.thread_id, c.creator, c.content, c.recipients, c.obj_index, c.system_message FROM json_each(?) j
     JOIN comments c ON c.id = (SELECT id FROM comments WHERE thread_id = j.value AND deleted = 0 ORDER BY obj_index DESC LIMIT 1)`, list)
    .map((r) => [r.thread_id, r] as const));
  const busy = new Set(all<{ thread_id: number }>(db,
    `SELECT thread_id FROM comments WHERE thread_id IN (SELECT value FROM json_each(?)) AND deleted = 0 AND posted_at >= ?
     GROUP BY thread_id HAVING count(*) >= ? AND count(DISTINCT creator) >= 2`, list, at - BUSY_WINDOW, BUSY_POSTS).map((r) => r.thread_id));
  const approvals = new Set(all<ApprovalRow>(db,
    "SELECT * FROM approvals WHERE status = 'pending' AND expires_at > ? AND thread_id IN (SELECT value FROM json_each(?))", at, list)
    .filter((a) => isApprover(db, a, userId)).map((a) => a.thread_id!));
  const assigned = assignedThreadIds(db, userId, list);
  const participants = new Map<number, Set<number>>();
  for (const r of all<{ thread_id: number; user_id: number }>(db,
    'SELECT thread_id, user_id FROM thread_participants WHERE thread_id IN (SELECT value FROM json_each(?))', list)) {
    participants.set(r.thread_id, (participants.get(r.thread_id) ?? new Set()).add(r.user_id));
  }
  const members = new Map<number, Set<number>>();
  for (const r of all<{ channel_id: number; user_id: number }>(db,
    'SELECT channel_id, user_id FROM channel_members WHERE channel_id IN (SELECT value FROM json_each(?))', JSON.stringify([...new Set(rows.map((t) => t.channel_id))]))) {
    members.set(r.channel_id, (members.get(r.channel_id) ?? new Set()).add(r.user_id));
  }
  const favorite = new Set(all<{ channel_id: number }>(db,
    'SELECT channel_id FROM channel_members WHERE user_id = ? AND favorited = 1', userId).map((r) => r.channel_id));
  const authors = [...new Set(rows.flatMap((t) => [t.creator, last.get(t.id)?.creator]).filter((id): id is number => typeof id === 'number'))];
  const machine = new Set(all<{ id: number }>(db,
    "SELECT id FROM users WHERE id IN (SELECT value FROM json_each(?)) AND (kind != 'human' OR bot = 1)", JSON.stringify(authors)).map((r) => r.id));
  const cutoff = quietCutoff(opts.quietDays, at);
  // Stored recipients are everyone a post notified. It was written to this person when it named a
  // few people, not the whole channel (a channel-wide post) or just the thread's people (a plain reply).
  const directTo = (raw: string, author: number | null, t: ThreadRow) => {
    const to = new Set(listOf(raw));
    to.delete(author ?? -1);
    if (!to.has(userId) || to.size > 3) return false;
    const covers = (people: Set<number> | undefined, min: number) => {
      const others = [...(people ?? [])].filter((id) => id !== author);
      return others.length >= min && others.every((id) => to.has(id)) && to.size === others.length;
    };
    return !covers(members.get(t.channel_id), 2) && !covers(participants.get(t.id), 1);
  };
  for (const t of rows) {
    const s = state.get(t.id);
    const read = s?.last_read_obj_index ?? -1;
    const unread = read < t.last_obj_index;
    const mine = t.creator === userId;
    const mySince = Math.max(myLast.get(t.id) ?? -1, mine ? 0 : -1);
    const mention = mentionedAt.get(t.id) ?? -1;
    const l = last.get(t.id);
    const post = l ?? { creator: t.creator, content: t.content, recipients: t.recipients, obj_index: 0, system_message: t.system_message };
    const direct = directTo(t.recipients, t.creator, t) || (!!l && directTo(l.recipients, l.creator, t));
    const people = participants.get(t.id);
    const participant = !!people?.has(userId) || mySince >= 0;
    // Two people talking: whatever the other one asks is asked of this person.
    const pair = participant && (people?.size ?? 0) <= 2;
    const fromOther = post.creator !== userId && post.obj_index > mySince;
    out.set(t.id, {
      unread,
      muted: (s?.muted_until ?? 0) > at,
      approval: approvals.has(t.id),
      reminder: s?.reminder_at != null,
      assigned: assigned.has(t.id),
      mentioned: mention >= 0,
      openMention: mention > mySince,
      question: fromOther && !post.system_message && asksQuestion(post.content) && (direct || mine || pair || parseMentions(post.content).userIds.includes(userId)),
      direct,
      mine,
      participant,
      favorite: favorite.has(t.channel_id),
      busy: busy.has(t.id),
      automated: (post.creator !== null && machine.has(post.creator)) || !!post.system_message || (!l && !!t.mask),
      quiet: cutoff !== null && !unread && t.last_updated_at < cutoff,
    });
  }
  return out;
}

// The model's sorting still valid for each thread: written at the thread's current version, in a
// workspace that has AI on. With it off, what the model said earlier doesn't order the inbox either.
export function cachedModel(db: DB, userId: number, rows: ThreadRow[]): Map<number, { bucket: Bucket; reason: ModelReason }> {
  const version = new Map(rows.map((t) => [t.id, t.last_obj_index] as const));
  const out = new Map<number, { bucket: Bucket; reason: ModelReason }>();
  for (const r of all<{ thread_id: number; version: number; bucket: string; reason: string }>(db,
    `SELECT i.thread_id, i.version, i.bucket, i.reason FROM inbox_triage i
     JOIN threads t ON t.id = i.thread_id JOIN workspaces w ON w.id = t.workspace_id AND w.ai_enabled = 1
     WHERE i.user_id = ? AND i.thread_id IN (SELECT value FROM json_each(?))`, userId, ids(rows))) {
    if (version.get(r.thread_id) !== r.version) continue;
    if (!(BUCKETS as readonly string[]).includes(r.bucket) || !(MODEL_REASONS as readonly string[]).includes(r.reason)) continue;
    out.set(r.thread_id, { bucket: r.bucket as Bucket, reason: r.reason as ModelReason });
  }
  return out;
}

export function triageThreads(db: DB, userId: number, rows: ThreadRow[], opts: { quietDays: number; at?: number }): Map<number, Triage> {
  const facts = threadFacts(db, userId, rows, opts);
  const model = cachedModel(db, userId, rows);
  return new Map(rows.map((t) => [t.id, triageOf(facts.get(t.id)!, model.get(t.id))] as const));
}

export type Group = { key: string; label: string; threadIds: number[] };

const REASON_LABEL: Record<Reason, string> = {
  approval: 'Waiting for your approval', reminder: 'Reminders', assigned: 'Assigned to you', mention: 'Mentions you', direct: 'Sent to you', your_thread: 'Your threads',
  participant: "Threads you're in", channel: 'From your channels',
};
const BUCKET_LABEL: Record<Bucket, string> = { needs_you: 'Needs you', worth_reading: 'Worth reading', skim: 'Skim', low: 'Low priority' };
const DATE_LABEL = { today: 'Today', yesterday: 'Yesterday', this_week: 'This week', earlier: 'Earlier' } as const;

// The calendar day of a moment in a timezone, as days since 1970, so days compare by subtraction.
function dayNumber(fmt: Intl.DateTimeFormat, sec: number): number {
  const [y, m, d] = fmt.format(new Date(sec * 1000)).split('-').map(Number);
  return Math.round(Date.UTC(y!, m! - 1, d!) / 86_400_000);
}

function dayFormat(timezone: string): Intl.DateTimeFormat {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' });
  } catch {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'UTC', year: 'numeric', month: '2-digit', day: '2-digit' });
  }
}

// Sections for a page of threads, in display order; threads keep their order inside each.
export function groupThreads(rows: ThreadRow[], triage: Map<number, Triage>, by: GroupBy, opts: { timezone: string; channelNames: Map<number, string>; at?: number }): Group[] {
  const groups = new Map<string, Group>();
  const add = (key: string, label: string, id: number) => {
    const g = groups.get(key) ?? { key, label, threadIds: [] };
    g.threadIds.push(id);
    groups.set(key, g);
  };
  const fmt = dayFormat(opts.timezone);
  const today = dayNumber(fmt, opts.at ?? now());
  for (const t of rows) {
    const tr = triage.get(t.id)!;
    if (by === 'priority') add(tr.bucket, BUCKET_LABEL[tr.bucket], t.id);
    else if (by === 'reason') add(tr.reason, REASON_LABEL[tr.reason], t.id);
    else if (by === 'channel') add(`channel:${t.channel_id}`, opts.channelNames.get(t.channel_id) ?? '', t.id);
    else {
      const age = today - dayNumber(fmt, t.last_updated_at);
      const key = age <= 0 ? 'today' : age === 1 ? 'yesterday' : age < 7 ? 'this_week' : 'earlier';
      add(key, DATE_LABEL[key], t.id);
    }
  }
  const order: readonly string[] = by === 'priority' ? BUCKETS : by === 'reason' ? REASONS : by === 'date' ? Object.keys(DATE_LABEL) : [];
  const list = [...groups.values()];
  return order.length ? list.sort((a, b) => order.indexOf(a.key) - order.indexOf(b.key)) : list;
}
