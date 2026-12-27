import { describe, expect, it } from 'vitest';
import type { Thread } from '../api/types.ts';
import { greetingKey, groupThreads } from './threadGroups.ts';
import { inboxSubtext } from './inboxText.ts';
import { hasDraft, rowStatuses } from './rowStatus.ts';

const NOW = new Date(2026, 10, 25, 15, 0, 0).getTime();
const at = (daysAgo: number, hour = 9) => Math.floor(new Date(2026, 10, 25 - daysAgo, hour).getTime() / 1000);
const t = (id: number, lastUpdatedAt: number, extra: Partial<Thread> = {}): Thread => ({
  id, workspaceId: 1, channelId: 1, creator: 1, title: 't' + id, content: '', postedAt: lastUpdatedAt, lastUpdatedAt, pinned: false, closed: false,
  commentCount: 0, lastObjIndex: 0, lastReadObjIndex: 0, attachments: [], reactions: {}, ...extra,
});

describe('groupThreads', () => {
  // NOW is Wednesday 25 Nov 2026, 15:00.
  it('buckets like Twist: last 24 hours, this week, last week, this month, this year, then by year', () => {
    const list = [t(1, at(0)), t(2, at(1, 16)), t(3, at(1, 9)), t(4, at(8)), t(5, at(12)), t(6, at(60)), t(7, at(400)), t(8, at(800))];
    const threads = Object.fromEntries(list.map((x) => [x.id, x]));
    const groups = groupThreads(list.map((x) => x.id), threads, { now: NOW, locale: 'en' });
    expect(groups.map((g) => [g.label, g.ids])).toEqual([
      ['Latest', [1, 2]],
      ['This Week', [3]],
      ['Last Week', [4]],
      ['This Month', [5]],
      ['This Year', [6]],
      ['2025', [7]],
      ['2024', [8]],
    ]);
  });
  it('starts the week on Sunday for English and on Monday for German, as moment does', () => {
    // Sunday 22 Nov 2026: this week in English, last week in German.
    const threads = { 1: t(1, at(3)) };
    expect(groupThreads([1], threads, { now: NOW, locale: 'en' })[0].key).toBe('thisWeek');
    expect(groupThreads([1], threads, { now: NOW, locale: 'de' })[0].key).toBe('lastWeek');
  });
  it('puts priority first and pinned second when asked', () => {
    const list = [t(1, at(0), { pinned: true }), t(2, at(0), { starred: true, lastObjIndex: 2 }), t(3, at(0))];
    const threads = Object.fromEntries(list.map((x) => [x.id, x]));
    const groups = groupThreads([1, 2, 3], threads, { now: NOW, pinned: true, priority: (x) => !!x.starred });
    expect(groups.map((g) => [g.label, g.ids])).toEqual([['Priority Unreads', [2]], ['Pinned', [1]], ['Latest', [3]]]);
  });
  it('returns nothing for an empty list', () => {
    expect(groupThreads([], {}, { now: NOW })).toEqual([]);
  });
});

describe('inbox subtext', () => {
  it('greets by time of day and pluralises', () => {
    expect(greetingKey(8)).toBe('Morning');
    expect(inboxSubtext('active', 3, 8).title).toBe('Good morning! 3 threads to Inbox Zero.');
    expect(inboxSubtext('active', 1, 14).title).toBe('Good afternoon! 1 thread to Inbox Zero.');
    expect(inboxSubtext('active', 2, 21).title).toBe('Good evening! 2 threads to Inbox Zero.');
  });
  it('shows Inbox Zero and the tab subtexts', () => {
    expect(inboxSubtext('active', 0, 9)).toEqual({ zero: true, title: 'You’ve hit Inbox Zero!', quote: 'Nothing waiting. Build something or take a break.' });
    expect(inboxSubtext('done', 0, 9).title).toBe('Find threads marked done here.');
    expect(inboxSubtext('done', 30, 9).title).toBe('Everything’s handled. Nice work!');
    expect(inboxSubtext('done', 10, 9).title).toBe('Everything’s handled. Nice work!');
    expect(inboxSubtext('done', 9, 9).title).toBe('Finished beats flawless.');
    expect(inboxSubtext('mentions', 2, 9).title).toBe('Your teammates are waiting on you.');
  });
});

describe('row status', () => {
  it('lists pinned, closed, saved and mention markers with Twist labels', () => {
    const th = t(1, at(0), { pinned: true, closed: true, starred: true, lastObjIndex: 3, lastReadObjIndex: 1 });
    expect(rowStatuses(th, true).map((s) => s.label)).toEqual(['You have been mentioned since you last read this', 'Pinned', 'Closed', 'Unread and saved']);
    expect(rowStatuses({ ...th, lastReadObjIndex: 3 }, true).map((s) => s.label)).toEqual(['Pinned', 'Closed', 'Saved']);
  });
  it('puts a failed-comment marker first', () => {
    const th = t(1, at(0), { pinned: true, lastObjIndex: 1, lastReadObjIndex: 1 });
    expect(rowStatuses(th, false, true).map((s) => s.key)).toEqual(['failed', 'pinned']);
    expect(rowStatuses(th, false).map((s) => s.key)).toEqual(['pinned']);
  });
  it('detects an unsent reply draft', () => {
    const store = new Map([['hidoki-draft:t5', 'half a thought'], ['hidoki-draft:t6', '  ']]);
    const s = { getItem: (k: string) => store.get(k) ?? null };
    expect([hasDraft(5, s), hasDraft(6, s), hasDraft(7, s)]).toEqual([true, false, false]);
  });
});
