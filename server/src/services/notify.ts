import { blockers } from './blocks.ts';
import type { Config } from '../config.ts';
import { all, nextId, now, one, run, tx, type DB } from '../db/db.ts';
import type { Events } from '../realtime/events.ts';
import type { Hub } from '../realtime/hub.ts';
import { canSeeConversation, canSeeThread, visibleUserIdsForChannel, workspaceRole, workspaceUserIds } from '../permissions.ts';
import { inDnd, parseDnd } from './dnd.ts';
import { queueDigest } from './digest.ts';
import { levelAllows, notificationSettingsFor, type Arrival } from './notification-settings.ts';
import { deliverPush, publishNotification } from './push.ts';
import { VISIBLE_CHANNELS_SQL } from './search-index.ts';
import { getInboxSettings, triageThreads } from './inbox-triage.ts';
import type { ThreadRow } from '../routes/threads.ts';
import { conversationKind } from './conversations.ts';
import type { UserRow } from '../db/rows.ts';
import { isAiUser, type ChannelNotify } from './serialize.ts';

type NotifyDeps = { db: DB; hub: Hub; config: Config };
type FanOutDeps = NotifyDeps & { events: Events };

// reminder: a person's own Remind me. It reaches them like a mention (levels and mutes), and never the email digest.
export type NotifyKind = 'thread' | 'comment' | 'message' | 'mention' | 'reminder';
export type MentionTarget = 'thread' | 'comment' | 'message';

export type ThreadState = {
  lastReadObjIndex: number;
  inInbox: boolean;
  done: boolean;
  starred: boolean;
  mutedUntil: number | null;
  // When a reminder brought the thread back to the Inbox; cleared when it's marked done.
  reminderAt: number | null;
};

type StateRow = { last_read_obj_index: number; in_inbox: number; done: number; starred: number; muted_until: number | null; reminder_at: number | null };

const STATE_COLUMNS = ['last_read_obj_index', 'in_inbox', 'done', 'starred', 'muted_until', 'reminder_at'] as const;
type StatePatch = Partial<Record<(typeof STATE_COLUMNS)[number], number | null>>;

export function threadState(db: DB, threadId: number, userId: number): ThreadState {
  const s = one<StateRow>(db,
    'SELECT last_read_obj_index, in_inbox, done, starred, muted_until, reminder_at FROM thread_user_state WHERE thread_id = ? AND user_id = ?',
    threadId, userId);
  return {
    lastReadObjIndex: s?.last_read_obj_index ?? -1,
    inInbox: !!s?.in_inbox,
    done: !!s?.done,
    starred: !!s?.starred,
    mutedUntil: s?.muted_until ?? null,
    reminderAt: s?.reminder_at ?? null,
  };
}

export function setThreadState(db: DB, threadId: number, userId: number, patch: StatePatch): void {
  const cols = STATE_COLUMNS.filter((c) => patch[c] !== undefined);
  const values = cols.map((c) => patch[c] ?? null);
  run(db,
    `INSERT INTO thread_user_state (thread_id, user_id, updated_at${cols.map((c) => `, ${c}`).join('')})
     VALUES (?, ?, ?${cols.map(() => ', ?').join('')})
     ON CONFLICT(thread_id, user_id) DO UPDATE SET updated_at = excluded.updated_at${cols.map((c) => `, ${c} = excluded.${c}`).join('')}`,
    threadId, userId, now(), ...values);
}

export function advanceRead(db: DB, threadId: number, userId: number, objIndex: number): void {
  run(db,
    `INSERT INTO thread_user_state (thread_id, user_id, last_read_obj_index, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(thread_id, user_id) DO UPDATE SET
       last_read_obj_index = max(last_read_obj_index, excluded.last_read_obj_index), updated_at = excluded.updated_at`,
    threadId, userId, objIndex, now());
}

const MARK_READ = `INSERT INTO thread_user_state (thread_id, user_id, last_read_obj_index, updated_at)
  SELECT t.id, ?, t.last_obj_index, ? FROM threads t WHERE t.deleted = 0 AND t.channel_id IN (%CHANNELS%)
  ON CONFLICT(thread_id, user_id) DO NOTHING`;

export function markChannelThreadsRead(db: DB, channelId: number, userIds: Iterable<number>): void {
  const sql = MARK_READ.replace('%CHANNELS%', '?');
  for (const uid of new Set(userIds)) run(db, sql, uid, now(), channelId);
}

export function markVisibleThreadsRead(db: DB, workspaceId: number, userId: number): void {
  run(db, MARK_READ.replace('%CHANNELS%', VISIBLE_CHANNELS_SQL), userId, now(), userId, workspaceId);
}

export function markNewlyPublicThreadsRead(db: DB, workspaceId: number, userId: number): void {
  run(db, MARK_READ.replace('%CHANNELS%', `SELECT c.id FROM channels c WHERE c.workspace_id = ? AND c.public = 1
    AND NOT EXISTS (SELECT 1 FROM channel_members m WHERE m.channel_id = c.id AND m.user_id = ?)`), userId, now(), workspaceId, userId);
}

export function unreadAudience(db: DB, thread: { id: number; channel_id: number }): number[] {
  const visible = new Set(visibleUserIdsForChannel(db, thread.channel_id));
  return all<{ user_id: number }>(db,
    `SELECT user_id FROM channel_members WHERE channel_id = ?
     UNION SELECT user_id FROM thread_user_state WHERE thread_id = ? AND in_inbox = 1 AND done = 0`, thread.channel_id, thread.id)
    .map((r) => r.user_id).filter((id) => visible.has(id));
}

export function unreadCounts(db: DB, userId: number, workspaceId: number): { inbox: number; messages: number; channels: Record<string, number> } {
  const t = now();
  const inbox = one<{ n: number }>(db,
    `SELECT count(*) AS n FROM thread_user_state s JOIN threads t ON t.id = s.thread_id AND t.deleted = 0
     WHERE s.user_id = ? AND t.workspace_id = ? AND s.in_inbox = 1 AND s.done = 0 AND s.last_read_obj_index < t.last_obj_index
     AND t.channel_id IN (${VISIBLE_CHANNELS_SQL})`, userId, workspaceId, userId, workspaceId)!.n;
  // The conversations the Messages list shows unread: its rows (archived ones live in their own list),
  // unread and not muted. The apps draw the rows by the same rule, so the count and the list agree.
  const messages = one<{ n: number }>(db,
    `SELECT count(*) AS n FROM conversation_users cu JOIN conversations cv ON cv.id = cu.conversation_id
     WHERE cu.user_id = ? AND cv.workspace_id = ? AND cu.archived = 0 AND cu.last_read_obj_index < cv.last_obj_index
     AND (cu.muted_until IS NULL OR cu.muted_until <= ?)`, userId, workspaceId, t)!.n;
  const channels: Record<string, number> = {};
  // CROSS JOIN keeps SQLite starting from the person's channels and reading each one's threads off
  // threads_channel, rather than walking every thread in the workspace. Every new post runs this once
  // per person in the channel, so the order matters.
  for (const r of all<{ id: number; n: number }>(db,
    `SELECT t.channel_id AS id, count(*) AS n FROM channel_members m
     CROSS JOIN threads t ON t.channel_id = m.channel_id AND t.deleted = 0 AND t.last_updated_at >= m.joined_at
     JOIN channels c ON c.id = t.channel_id AND c.archived = 0
     LEFT JOIN thread_user_state s ON s.thread_id = t.id AND s.user_id = m.user_id
     WHERE m.user_id = ? AND t.workspace_id = ? AND coalesce(s.last_read_obj_index, -1) < t.last_obj_index
     AND t.channel_id IN (${VISIBLE_CHANNELS_SQL})
     GROUP BY t.channel_id`, userId, workspaceId, userId, workspaceId)) {
    channels[String(r.id)] = r.n;
  }
  return { inbox, messages, channels };
}

export function publishUnread(deps: { db: DB; events: Events }, workspaceId: number, userIds: Iterable<number>): void {
  for (const uid of new Set(userIds)) {
    deps.events.toUsers([uid], 'unread.updated', workspaceId, unreadCounts(deps.db, uid, workspaceId));
  }
}

export function publishThreadState(deps: { db: DB; events: Events }, workspaceId: number, threadId: number, userId: number): void {
  publishThreadStates(deps, workspaceId, [threadId], userId);
}

// Each thread's state for one person, with its triage worked out again: reading a thread or a new post
// in it moves it between buckets, and the apps keep whatever triage they were last given.
// Everyone holding the thread in their inbox gets its state and re-worked triage: an edited or deleted
// post changes what the rules and the model see.
export function publishThreadHolders(deps: { db: DB; events: Events }, workspaceId: number, threadId: number): void {
  for (const r of all<{ user_id: number }>(deps.db, 'SELECT user_id FROM thread_user_state WHERE thread_id = ? AND in_inbox = 1 AND done = 0', threadId)) {
    if (canSeeThread(deps.db, r.user_id, threadId)) publishThreadState(deps, workspaceId, threadId, r.user_id);
  }
}

export function publishThreadStates(deps: { db: DB; events: Events }, workspaceId: number, threadIds: number[], userId: number): void {
  if (!threadIds.length) return;
  const { db } = deps;
  const rows = all<ThreadRow>(db, 'SELECT * FROM threads WHERE id IN (SELECT value FROM json_each(?)) AND deleted = 0', JSON.stringify(threadIds));
  const triage = triageThreads(db, userId, rows, { quietDays: getInboxSettings(db, userId, workspaceId).quietDays });
  for (const threadId of threadIds) {
    const tr = triage.get(threadId);
    deps.events.toUsers([userId], 'inbox.updated', workspaceId, { threadId, state: threadState(db, threadId, userId), ...(tr ? { triage: tr } : {}) });
  }
}

export function recordMentions(db: DB, m: { workspaceId: number; userIds: number[]; targetType: MentionTarget; targetId: number; at?: number }): void {
  const t = m.at ?? now();
  if (m.userIds.length === 0) return;
  for (const uid of new Set(m.userIds)) {
    if (one(db, 'SELECT 1 FROM mentions WHERE user_id = ? AND target_type = ? AND target_id = ?', uid, m.targetType, m.targetId)) continue;
    run(db, 'INSERT INTO mentions (id, workspace_id, user_id, target_type, target_id, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      nextId(db, 'mentions'), m.workspaceId, uid, m.targetType, m.targetId, t);
  }
}

export function groupMemberIds(db: DB, workspaceId: number, groupIds: number[]): number[] {
  if (groupIds.length === 0) return [];
  return all<{ user_id: number }>(db,
    `SELECT DISTINCT gm.user_id FROM group_members gm JOIN groups g ON g.id = gm.group_id
     WHERE g.workspace_id = ? AND g.id IN (SELECT value FROM json_each(?))`, workspaceId, JSON.stringify(groupIds))
    .map((r) => r.user_id);
}

function mutedUserIds(db: DB, userIds: number[], scope: { threadId?: number; conversationId?: number }): Set<number> {
  const t = now();
  const ids = JSON.stringify(userIds);
  const muted = new Set<number>();
  if (scope.threadId) {
    for (const r of all<{ user_id: number }>(db,
      `SELECT user_id FROM thread_user_state WHERE thread_id = ? AND muted_until > ? AND user_id IN (SELECT value FROM json_each(?))
       UNION SELECT m.user_id FROM channel_members m JOIN threads t ON t.channel_id = m.channel_id
       WHERE t.id = ? AND m.muted_until > ? AND m.user_id IN (SELECT value FROM json_each(?))`,
      scope.threadId, t, ids, scope.threadId, t, ids)) muted.add(r.user_id);
  }
  if (scope.conversationId) {
    for (const r of all<{ user_id: number }>(db,
      'SELECT user_id FROM conversation_users WHERE conversation_id = ? AND muted_until > ? AND user_id IN (SELECT value FROM json_each(?))',
      scope.conversationId, t, ids)) muted.add(r.user_id);
  }
  return muted;
}

export type NotifyInput = {
  workspaceId: number;
  userIds: number[];
  kind: NotifyKind;
  title: string;
  body: string;
  url: string;
  threadId?: number;
  conversationId?: number;
  // The post it's about, so a delayed delivery can tell it was deleted.
  targetType?: MentionTarget;
  targetId?: number;
};

const TARGET_TABLES = { thread: 'threads', comment: 'comments', message: 'conversation_messages' } as const;

// Whether a notification queued earlier may still go to someone: they're still in the workspace, can
// still see its thread or conversation, and the post hasn't been deleted since.
export function stillDeliverable(db: DB, userId: number, n: Pick<NotifyInput, 'workspaceId' | 'threadId' | 'conversationId' | 'targetType' | 'targetId'>): boolean {
  if (!workspaceRole(db, n.workspaceId, userId)) return false;
  if (n.threadId != null && !canSeeThread(db, userId, n.threadId)) return false;
  if (n.conversationId != null && !canSeeConversation(db, userId, n.conversationId)) return false;
  if (n.targetType && n.targetId != null && !one(db, `SELECT 1 FROM ${TARGET_TABLES[n.targetType]} WHERE id = ? AND deleted = 0`, n.targetId)) return false;
  return true;
}

// Snoozed now, or inside their Do Not Disturb schedule in their own timezone.
function snoozedUserIds(db: DB, userIds: number[]): Set<number> {
  if (userIds.length === 0) return new Set();
  const at = new Date();
  return new Set(all<{ id: number; snoozed: number; dnd: string | null; timezone: string }>(db,
    `SELECT id, coalesce(snooze_until > ?, 0) AS snoozed, dnd, timezone FROM users
     WHERE (snooze_until > ? OR dnd IS NOT NULL) AND id IN (SELECT value FROM json_each(?))`, now(), now(), JSON.stringify(userIds))
    .filter((r) => {
      const dnd = parseDnd(r.dnd);
      return r.snoozed || (dnd !== null && inDnd(dnd, r.timezone, at));
    })
    .map((r) => r.id));
}

export async function notifyUsers(deps: NotifyDeps, input: NotifyInput): Promise<number[]> {
  const members = new Set(workspaceUserIds(deps.db, input.workspaceId));
  // Callers may name someone who has since lost the channel or left the conversation (whoever asked
  // for a follow-up, made a poll or set a reminder): they get nothing about a post they can't see.
  let ids = [...new Set(input.userIds)].filter((id) => members.has(id) && stillDeliverable(deps.db, id, input));
  const snoozed = snoozedUserIds(deps.db, ids);
  ids = ids.filter((id) => !snoozed.has(id));
  // A mention, or a reminder the person set themselves, gets through a mute.
  const urgent = input.kind === 'mention' || input.kind === 'reminder';
  if (!urgent) {
    const muted = mutedUserIds(deps.db, ids, input);
    ids = ids.filter((id) => !muted.has(id));
  }
  if (ids.length === 0) return [];
  // Each person's levels (Settings, Notifications) decide which of desktop and mobile they get.
  const settings = notificationSettingsFor(deps.db, ids, input.workspaceId);
  const arrival = arrivalOf(deps.db, input);
  const desktopIds = ids.filter((id) => levelAllows(settings.get(id)!.desktop, arrival));
  const mobileIds = ids.filter((id) => levelAllows(settings.get(id)!.mobile, arrival));
  // A reminder is for now: it never waits for the email digest.
  if (input.kind !== 'reminder') queueDigest(deps.db, ids.filter((id) => levelAllows(settings.get(id)!.email, arrival)), input);
  // Desktop gets the realtime copy, which a native shell shows when its window isn't in front.
  // Mobile push skips people who are online unless they were mentioned, and waits out the delay
  // each person chose for people who are inactive on desktop.
  const inactive = urgent ? mobileIds : mobileIds.filter((id) => !deps.hub.isOnline(id));
  const pushIds = inactive.filter((id) => settings.get(id)!.mobileDelay === 0);
  const tag = input.threadId ? `thread-${input.threadId}` : input.conversationId ? `conversation-${input.conversationId}` : input.kind;
  const payload = { title: input.title, body: input.body, url: input.url, tag };
  for (const [minutes, userIds] of groupByDelay(mobileIds, settings)) deferPush(deps, input, userIds, minutes, payload);
  try {
    await publishNotification(deps, input.workspaceId, desktopIds, payload);
    await deliverPush(deps, pushIds, payload, { isOnline: (id) => deps.hub.isOnline(id) });
  } catch (err) {
    console.error('push delivery failed', err);
  }
  return pushIds;
}

function arrivalOf(db: DB, input: NotifyInput): Arrival {
  const people = input.conversationId
    ? one<{ n: number }>(db, 'SELECT count(*) AS n FROM conversation_users WHERE conversation_id = ?', input.conversationId)!.n
    : 0;
  return { mention: input.kind === 'mention' || input.kind === 'reminder', origin: input.conversationId ? 'message' : 'thread', oneOnOne: conversationKind(people) === 'direct' };
}

function groupByDelay(userIds: number[], settings: Map<number, { mobileDelay: number }>): Map<number, number[]> {
  const groups = new Map<number, number[]>();
  for (const id of userIds) {
    const minutes = settings.get(id)!.mobileDelay;
    if (minutes > 0) groups.set(minutes, [...(groups.get(minutes) ?? []), id]);
  }
  return groups;
}

export function alreadyRead(db: DB, userId: number, input: Pick<NotifyInput, 'threadId' | 'conversationId'>): boolean {
  if (input.threadId) {
    return !!one(db, `SELECT 1 FROM thread_user_state s JOIN threads t ON t.id = s.thread_id
      WHERE s.thread_id = ? AND s.user_id = ? AND s.last_read_obj_index >= t.last_obj_index`, input.threadId, userId);
  }
  if (input.conversationId) {
    return !!one(db, `SELECT 1 FROM conversation_users cu JOIN conversations cv ON cv.id = cu.conversation_id
      WHERE cu.conversation_id = ? AND cu.user_id = ? AND cu.last_read_obj_index >= cv.last_obj_index`, input.conversationId, userId);
  }
  return false;
}

// "When inactive on desktop, send to mobile after N minutes": the push goes out once the wait is
// over, unless the person has since come online or read what it's about, or snoozed. Timers live
// in this process, so a restart during the wait drops the push; the notification is still in the inbox.
function deferPush(deps: NotifyDeps, input: NotifyInput, userIds: number[], minutes: number, payload: Parameters<typeof deliverPush>[2]): void {
  const timer = setTimeout(() => {
    const { db } = deps;
    if (!db.isOpen) return;
    try {
      const snoozed = snoozedUserIds(db, userIds);
      let ids = userIds.filter((id) => !snoozed.has(id) && !deps.hub.isOnline(id) && !alreadyRead(db, id, input) && stillDeliverable(db, id, input));
      if (input.kind !== 'mention' && input.kind !== 'reminder') {
        const muted = mutedUserIds(db, ids, input);
        ids = ids.filter((id) => !muted.has(id));
      }
      void deliverPush(deps, ids, payload).catch((err) => console.error('delayed push failed', err));
    } catch (err) {
      console.error('delayed push failed', err);
    }
  }, minutes * 60_000);
  timer.unref();
}

export type ThreadActivity = {
  thread: { id: number; workspace_id: number; channel_id: number; title: string };
  authorId: number;
  authorName: string;
  userIds: number[];
  mentionedIds: number[];
  targetType: 'thread' | 'comment';
  targetId: number;
  body: string;
};

// How push names a post's author: an agent, or a person's post written through an assistant, reads
// "Docs Bot (AI)", wherever the name appears (API-SPEC 3.2), and a plain app reads "Shop (App)".
export function authorLabel(db: DB, userId: number | null, post?: object | null, name?: string): string {
  const user = userId == null ? undefined : one<Pick<UserRow, 'name' | 'kind' | 'app'>>(db, 'SELECT name, kind, app FROM users WHERE id = ?', userId);
  const label = name ?? user?.name ?? '';
  const ai = isAiUser(user) || (post as { ai?: number } | null | undefined)?.ai === 1;
  const mark = ai ? ' (AI)' : user?.kind === 'agent' ? ' (App)' : '';
  return label && !label.endsWith(mark) ? label + mark : label;
}

const POST_TABLES = { thread: 'threads', comment: 'comments' } as const;

export function threadUrl(config: Config, t: { id: number; workspace_id: number; channel_id: number }, commentId?: number): string {
  return `${config.publicUrl}/w/${t.workspace_id}/ch/${t.channel_id}/t/${t.id}${commentId ? `#c${commentId}` : ''}`;
}

// A post whose author isn't a person: an incoming webhook's integration user, a bot or an agent. A
// mask is an integration's name on the post, which Twist puts over a person's account. A person's own
// post written with AI help is still a person's post.
export function isAutomatedPost(db: DB, targetType: 'thread' | 'comment', targetId: number): boolean {
  const post = one<{ kind: string; bot: number; mask: string | null }>(db,
    `SELECT u.kind, u.bot, p.mask FROM ${POST_TABLES[targetType]} p JOIN users u ON u.id = p.creator WHERE p.id = ?`, targetId);
  return !!post && (post.mask !== null || post.kind !== 'human' || post.bot === 1);
}

export function isAlertsChannel(db: DB, channelId: number): boolean {
  return one<{ alerts: number }>(db, 'SELECT alerts FROM channels WHERE id = ?', channelId)?.alerts === 1;
}

// Each person's notification level in an alerts channel; anyone without a row or a choice gets the default, mentions.
function channelNotifyLevels(db: DB, channelId: number, userIds: number[]): Map<number, ChannelNotify> {
  const levels = new Map<number, ChannelNotify>(userIds.map((id) => [id, 'mentions']));
  for (const r of all<{ user_id: number; notify: ChannelNotify | null }>(db,
    'SELECT user_id, notify FROM channel_members WHERE channel_id = ? AND user_id IN (SELECT value FROM json_each(?))',
    channelId, JSON.stringify(userIds))) {
    if (r.notify) levels.set(r.user_id, r.notify);
  }
  return levels;
}

export function notifyThreadActivity(deps: FanOutDeps, a: ThreadActivity): { notified: number[]; mentioned: number[]; push: Promise<void> } {
  const { db } = deps;
  const blocking = a.authorId > 0 ? blockers(db, a.authorId, visibleUserIdsForChannel(db, a.thread.channel_id)) : new Set<number>();
  const visible = new Set(visibleUserIdsForChannel(db, a.thread.channel_id).filter((id) => !blocking.has(id)));
  const mentioned = [...new Set(a.mentionedIds)].filter((id) => visible.has(id) && id !== a.authorId);
  const mentionSet = new Set(mentioned);
  const candidates = [...new Set(a.userIds)].filter((id) => visible.has(id) && id !== a.authorId && !mentionSet.has(id));
  const muted = mutedUserIds(db, candidates, { threadId: a.thread.id });
  const others = candidates.filter((id) => !muted.has(id));
  // In an alerts channel an automated post reaches only the people it mentions; a person's post
  // works as anywhere else. Each member's level there then decides who gets a push.
  const alerts = isAlertsChannel(db, a.thread.channel_id);
  const automated = alerts && isAutomatedPost(db, a.targetType, a.targetId);
  const notified = automated ? mentioned : [...mentioned, ...others];
  let pushMentioned = mentioned;
  let pushOthers = others;
  if (alerts) {
    const levels = channelNotifyLevels(db, a.thread.channel_id, [...mentioned, ...others]);
    pushMentioned = mentioned.filter((id) => levels.get(id) !== 'none');
    // "All posts" still pushes an automated post, without putting the thread in the Inbox.
    pushOthers = others.filter((id) => levels.get(id) === 'all');
  }
  tx(db, () => {
    for (const uid of notified) setThreadState(db, a.thread.id, uid, { in_inbox: 1, done: 0 });
    recordMentions(db, { workspaceId: a.thread.workspace_id, userIds: mentioned, targetType: a.targetType, targetId: a.targetId });
  });
  // Everyone else holding the thread in their inbox too, not just those notified: the new post makes it
  // unread for them again, which changes its bucket.
  const holders = all<{ user_id: number }>(db, 'SELECT user_id FROM thread_user_state WHERE thread_id = ? AND in_inbox = 1 AND done = 0', a.thread.id)
    .map((r) => r.user_id).filter((id) => visible.has(id) && id !== a.authorId);
  // The author too: their own post moves the thread between their buckets.
  const selfIds = a.authorId > 0 && visible.has(a.authorId) ? [a.authorId] : [];
  for (const uid of new Set([...notified, ...holders, ...selfIds])) publishThreadState(deps, a.thread.workspace_id, a.thread.id, uid);
  const notifiedSet = new Set(notified);
  publishUnread(deps, a.thread.workspace_id, [...notified,
    ...[...unreadAudience(db, a.thread), ...(a.authorId > 0 ? [a.authorId] : [])].filter((id) => !notifiedSet.has(id))]);
  const url = threadUrl(deps.config, a.thread, a.targetType === 'comment' ? a.targetId : undefined);
  const base = { workspaceId: a.thread.workspace_id, title: a.thread.title, url, threadId: a.thread.id, targetType: a.targetType, targetId: a.targetId };
  const post = one<{ ai: number; mask: string | null }>(db, `SELECT ai, mask FROM ${POST_TABLES[a.targetType]} WHERE id = ?`, a.targetId);
  const author = post?.mask ? a.authorName : authorLabel(db, a.authorId > 0 ? a.authorId : null, post, a.authorName);
  const body = `${author}: ${a.body}`;
  const push = Promise.all([
    notifyUsers(deps, { ...base, userIds: pushMentioned, kind: 'mention', body }),
    notifyUsers(deps, { ...base, userIds: pushOthers, kind: a.targetType, body }),
  ]).then(() => {});
  return { notified, mentioned, push };
}
