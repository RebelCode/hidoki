import type { Conversation, Id, Thread, UnreadCounts } from '../api/types.ts';

export function isThreadUnread(t: Pick<Thread, 'lastObjIndex' | 'lastReadObjIndex'>): boolean {
  return (t.lastReadObjIndex ?? -1) < t.lastObjIndex;
}

export function unreadCommentCount(t: Pick<Thread, 'lastObjIndex' | 'lastReadObjIndex'>): number {
  return Math.max(0, t.lastObjIndex - Math.max(t.lastReadObjIndex ?? -1, 0));
}

export function isConversationUnread(c: Pick<Conversation, 'lastObjIndex' | 'lastReadObjIndex'>): boolean {
  return c.lastReadObjIndex < c.lastObjIndex;
}

// The Messages rule the server counts by: a conversation is drawn unread when it has posts past your
// mark and isn't muted, and the Messages count is the listed, not archived, conversations drawn unread.
export function showsUnread(c: Pick<Conversation, 'lastObjIndex' | 'lastReadObjIndex' | 'mutedUntil'>, nowSec: number): boolean {
  return isConversationUnread(c) && !(c.mutedUntil && c.mutedUntil > nowSec);
}

// When the soonest mute among the listed conversations runs out, so a badge can turn on then.
export function nextMuteEnd(ids: Id[], conversations: Record<Id, Conversation>, nowSec: number): number | null {
  let next: number | null = null;
  for (const id of ids) {
    const c = conversations[id];
    if (c && !c.archived && c.mutedUntil && c.mutedUntil > nowSec && (next === null || c.mutedUntil < next)) next = c.mutedUntil;
  }
  return next;
}

export function messagesUnreadCount(ids: Id[], conversations: Record<Id, Conversation>, nowSec: number): number {
  return ids.filter((id) => conversations[id] && !conversations[id].archived && showsUnread(conversations[id], nowSec)).length;
}

export function firstUnreadObjIndex(t: Pick<Thread, 'lastObjIndex' | 'lastReadObjIndex'>): number | null {
  return isThreadUnread(t) ? (t.lastReadObjIndex ?? -1) + 1 : null;
}

// Where a thread opens, like Twist: the hash target, then the first unread comment, then where the reader left it,
// else the latest comment. A thread nobody has read yet opens at the top.
export function openingPlace(o: { hash: boolean; firstUnread: number | null; spot: boolean }): 'hash' | 'unread' | 'spot' | 'bottom' | 'top' {
  if (o.hash) return 'hash';
  if (o.firstUnread !== null && o.firstUnread > 0) return 'unread';
  if (o.spot) return 'spot';
  return o.firstUnread === null ? 'bottom' : 'top';
}

export function inboxUnreadCount(threads: Thread[]): number {
  return threads.filter((t) => t.inInbox && !t.done && isThreadUnread(t)).length;
}

export function totalUnread(c: UnreadCounts | null): number {
  return c ? c.inbox + c.messages : 0;
}

export function titleWithCount(base: string, count: number): string {
  return count > 0 ? `(${count > 99 ? '99+' : count}) ${base}` : base;
}
