import { describe, expect, it } from 'vitest';
import type { SavedItem } from '../api/types.ts';
import { completedList, groupInProgress } from './savedList.ts';

const iso = (s: string) => Date.parse(s) / 1000;
// Monday 21 Dec 2026, 10:00 in London.
const NOW = iso('2026-12-21T10:00:00Z');
const item = (id: number, over: Partial<SavedItem> = {}): SavedItem => ({
  targetType: 'comment', targetId: id, threadId: 1, conversationId: null, state: 'open', dueAt: null, remindAt: null, savedAt: NOW - id, completedAt: null, ...over,
});

describe('groupInProgress', () => {
  it('puts items due by the end of the 7th day in Due this week, overdue first, soonest first', () => {
    const g = groupInProgress([
      item(1, { dueAt: iso('2026-12-24T23:59:00Z') }),
      item(2, { dueAt: iso('2026-12-20T23:59:00Z') }),
      item(3, { dueAt: iso('2026-12-28T23:59:00Z') }),
      item(4, { dueAt: iso('2026-12-29T23:59:00Z') }),
      item(5),
    ], NOW, 'Europe/London');
    expect(g.dueThisWeek.map((i) => i.targetId)).toEqual([2, 1, 3]);
    expect(g.later.map((i) => i.targetId)).toEqual([4, 5].sort((a, b) => a - b));
  });

  it('lists Later by most recently saved and leaves completed items out', () => {
    const g = groupInProgress([item(1, { savedAt: 10 }), item(2, { savedAt: 30 }), item(3, { savedAt: 20, state: 'completed' })], NOW, 'Europe/London');
    expect(g.later.map((i) => i.targetId)).toEqual([2, 1]);
    expect(g.dueThisWeek).toEqual([]);
  });
});

describe('completedList', () => {
  it('lists the most recently completed first', () => {
    expect(completedList([item(1, { state: 'completed', completedAt: 5 }), item(2, { state: 'completed', completedAt: 9 }), item(3)]).map((i) => i.targetId)).toEqual([2, 1]);
  });
});
