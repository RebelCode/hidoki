import type { Channel, Conversation, FollowUp, FollowUpTargetType, Id, WorkspaceUser } from '../api/types.ts';
import { t } from '../i18n/index.ts';
import { dayLabel, daySpoken } from './laterTimes.ts';

// Follow-ups as every app shows them: the chip under a post, the Inbox reason line and the
// Follow-ups view's groups. The same rules are in HidokiKit's FollowUps.swift.

export const NOTE_MAX = 200;

// What the store keeps: every follow-up it has seen by id, and the ids deleted since, so a post's
// older copy of its follow-ups can't bring one back.
export interface FollowUpPool {
  items: Record<Id, FollowUp>;
  gone: Record<Id, true>;
}

// A post's follow-ups: the ones it came with, updated by anything newer the store has, open first.
export function followUpsOn(initial: FollowUp[] | undefined, pool: FollowUpPool, type: FollowUpTargetType, id: Id): FollowUp[] {
  const byId = new Map<Id, FollowUp>();
  for (const f of initial ?? []) if (!pool.gone[f.id]) byId.set(f.id, pool.items[f.id] ?? f);
  for (const f of Object.values(pool.items)) if (f.targetType === type && f.targetId === id && !pool.gone[f.id]) byId.set(f.id, f);
  return [...byId.values()].filter((f) => f.targetType === type && f.targetId === id).sort(byOpenThenOldest);
}

const byOpenThenOldest = (a: FollowUp, b: FollowUp) => Number(a.state === 'done') - Number(b.state === 'done') || a.createdAt - b.createdAt || a.id - b.id;

export type DueStatus = 'none' | 'upcoming' | 'today' | 'overdue' | 'done';

// For my own follow-ups `today` is my local day; for others' the server's flags, worked out in
// their zone, decide.
export function dueStatus(f: FollowUp, today?: string): DueStatus {
  if (f.state === 'done') return 'done';
  if (!f.dueOn) return 'none';
  if (today) return f.dueOn < today ? 'overdue' : f.dueOn === today ? 'today' : 'upcoming';
  return f.overdue ? 'overdue' : f.dueToday ? 'today' : 'upcoming';
}

export function personName(id: Id, users: Record<Id, WorkspaceUser>, meId: Id | undefined): string {
  if (id === meId) return t('followUps.you');
  const u = users[id];
  if (!u) return t('followUps.someone');
  return u.removed ? t('followUps.left', { name: u.name }) : u.name;
}

// The chip's words, piece by piece, so the overdue part can carry the warning colour.
export interface ChipText {
  name: string;
  note: string;
  due: string;
  overdue: boolean;
  state: string;
  done: boolean;
  // When the assignee can no longer see the post, for the person who asked.
  warning: string;
  // The whole chip for screen readers: "Follow-up for Hana Sato, due Friday 27 December, open".
  label: string;
}

export function chipText(f: FollowUp, o: { users: Record<Id, WorkspaceUser>; meId?: Id; today?: string }): ChipText {
  const name = personName(f.assigneeId, o.users, o.meId);
  const status = dueStatus(f, f.assigneeId === o.meId ? o.today : undefined);
  const done = f.state === 'done';
  const completed = f.completedAt ? dayFromEpoch(f.completedAt) : null;
  const due = done
    ? (completed ? t('followUps.completedOn', { date: dayLabel(completed) }) : t('followUps.completed'))
    : !f.dueOn ? '' : status === 'overdue' ? t('followUps.overdueSince', { date: dayLabel(f.dueOn) }) : t('followUps.due', { date: dayLabel(f.dueOn) });
  const spokenDue = done
    ? (completed ? t('followUps.completedOn', { date: daySpoken(completed) }) : t('followUps.completed'))
    : !f.dueOn ? '' : status === 'overdue' ? t('followUps.overdueSince', { date: daySpoken(f.dueOn) }) : t('followUps.due', { date: daySpoken(f.dueOn) });
  const warning = f.assigneeAccess === 'no_access' && f.assigneeId !== o.meId ? t('followUps.cantSee', { name: firstName(name) }) : '';
  const parts = [t('followUps.chipLabel', { name }), f.note, spokenDue, done ? '' : t('followUps.open'), warning].filter(Boolean);
  return { name, note: f.note, due, overdue: status === 'overdue', state: done ? '' : t('followUps.open'), done, warning, label: parts.join(', ') };
}

const firstName = (name: string) => name.split(' ')[0] || name;

// A moment as 'YYYY-MM-DD' on this device's calendar.
export function dayFromEpoch(sec: number): string {
  const d = new Date(sec * 1000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// Mark complete and Reopen: the assignee, the person who asked and admins.
export const canComplete = (f: FollowUp, meId: Id | undefined, admin: boolean) => meId !== undefined && (f.assigneeId === meId || f.creatorId === meId || admin);
// Change due date, Reassign, Remove: the person who asked and admins.
export const canChange = (f: FollowUp, meId: Id | undefined, admin: boolean) => meId !== undefined && (f.creatorId === meId || admin);

// The Inbox row's line: "Assigned to you by Mark Zahra · due Fri 27 Dec".
export function assignedLine(f: FollowUp, o: { users: Record<Id, WorkspaceUser>; meId?: Id; today?: string }): { text: string; overdue: boolean } {
  const by = f.creatorId === o.meId ? t('followUps.yourself') : personName(f.creatorId, o.users, o.meId);
  const base = t('followUps.assignedBy', { name: by });
  if (!f.dueOn) return { text: base, overdue: false };
  const overdue = dueStatus(f, o.today) === 'overdue';
  return { text: `${base} · ${overdue ? t('followUps.overdueSince', { date: dayLabel(f.dueOn) }) : t('followUps.due', { date: dayLabel(f.dueOn) })}`, overdue };
}

// My open follow-ups in a thread, soonest due first: from the Inbox row, updated by the store.
export function assignedInThread(threadId: Id, initial: FollowUp[] | undefined, pool: FollowUpPool, meId: Id | undefined): FollowUp[] {
  const byId = new Map<Id, FollowUp>();
  for (const f of initial ?? []) if (!pool.gone[f.id]) byId.set(f.id, pool.items[f.id] ?? f);
  for (const f of Object.values(pool.items)) if (f.threadId === threadId && !pool.gone[f.id]) byId.set(f.id, f);
  return [...byId.values()]
    .filter((f) => f.threadId === threadId && f.assigneeId === meId && f.state === 'open')
    .sort((a, b) => (a.dueOn ?? '9999').localeCompare(b.dueOn ?? '9999') || a.createdAt - b.createdAt);
}

export type GroupKey = 'overdue' | 'today' | 'upcoming' | 'none' | 'done';
export interface FollowUpGroup { key: GroupKey; label: string; items: FollowUp[] }

// The Follow-ups view: Overdue, Due today, Upcoming (by day), No due date (newest first), then
// Completed (newest first) when shown. Empty groups are left out.
export function groupFollowUps(list: FollowUp[], o: { today?: string; mine?: boolean } = {}): FollowUpGroup[] {
  const groups: Record<GroupKey, FollowUp[]> = { overdue: [], today: [], upcoming: [], none: [], done: [] };
  for (const f of list) {
    const s = dueStatus(f, o.mine ? o.today : undefined);
    groups[s === 'upcoming' ? 'upcoming' : s].push(f);
  }
  const byDay = (a: FollowUp, b: FollowUp) => (a.dueOn ?? '').localeCompare(b.dueOn ?? '') || b.createdAt - a.createdAt;
  groups.overdue.sort(byDay);
  groups.today.sort((a, b) => b.createdAt - a.createdAt);
  groups.upcoming.sort(byDay);
  groups.none.sort((a, b) => b.createdAt - a.createdAt || b.id - a.id);
  groups.done.sort((a, b) => (b.completedAt ?? 0) - (a.completedAt ?? 0) || b.id - a.id);
  const labels: Record<GroupKey, string> = {
    overdue: t('followUps.group.overdue'), today: t('followUps.group.today'), upcoming: t('followUps.group.upcoming'),
    none: t('followUps.group.none'), done: t('followUps.group.done'),
  };
  return (['overdue', 'today', 'upcoming', 'none', 'done'] as GroupKey[]).filter((k) => groups[k].length).map((k) => ({ key: k, label: labels[k], items: groups[k] }));
}

// Who can be picked: people (not bots or agents) still in the workspace who can see the post.
export function assignable(o: {
  users: Record<Id, WorkspaceUser>;
  channel?: Pick<Channel, 'public' | 'memberIds'> | null;
  conversation?: Pick<Conversation, 'userIds'> | null;
}): WorkspaceUser[] {
  const people = Object.values(o.users).filter((u) => !u.removed && !u.pending && !u.bot && (u.kind ?? 'human') === 'human');
  let shown: WorkspaceUser[];
  if (o.conversation) {
    const ids = new Set(o.conversation.userIds);
    shown = people.filter((u) => ids.has(u.id));
  } else if (o.channel) {
    const members = new Set(o.channel.memberIds ?? []);
    shown = people.filter((u) => members.has(u.id) || (o.channel!.public && u.role !== 'GUEST'));
  } else shown = people;
  return shown.sort((a, b) => a.name.localeCompare(b.name));
}

// The picker's default: the post's author when that isn't me and they can be picked.
export function defaultAssignee(author: Id | null | undefined, meId: Id | undefined, candidates: WorkspaceUser[]): Id | null {
  if (author == null || author === meId) return null;
  return candidates.some((u) => u.id === author) ? author : null;
}

// "Hana already has a follow-up on this", or null when the person is free to pick.
export function alreadyAssigned(existing: FollowUp[], assigneeId: Id | null, users: Record<Id, WorkspaceUser>, meId?: Id): string | null {
  if (assigneeId == null) return null;
  if (!existing.some((f) => f.assigneeId === assigneeId && f.state === 'open')) return null;
  return assigneeId === meId ? t('followUps.youAlready') : t('followUps.alreadyHas', { name: firstName(users[assigneeId]?.name ?? t('followUps.someone')) });
}

// A suggested follow-up's second line: "Hana Sato · due Fri 27 Dec · from "the words"". Missing
// parts read "No one yet" and "no due date"; the quote is clipped to 80 characters.
export const QUOTE_SHOWN = 80;
export const clipQuote = (quote: string, max = QUOTE_SHOWN) => (quote.length > max ? quote.slice(0, max - 1).trimEnd() + '…' : quote);

export function suggestionParts(s: { assigneeId: Id | null; dueDate: string | null; quote: string }, o: { users: Record<Id, WorkspaceUser>; meId?: Id }): { who: string; due: string; from: string } {
  return {
    who: s.assigneeId == null ? t('followUps.suggest.noOne') : personName(s.assigneeId, o.users, o.meId),
    due: s.dueDate ? t('followUps.due', { date: dayLabel(s.dueDate) }) : t('followUps.suggest.noDue'),
    from: t('followUps.suggest.from', { quote: clipQuote(s.quote) }),
  };
}
