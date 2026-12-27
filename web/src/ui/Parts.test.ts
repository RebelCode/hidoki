import { describe, expect, it } from 'vitest';
import type { Poll } from '../api/types.ts';
import { outcome, percent, voterFaces } from '../lib/polls.ts';
import { ACCENT_ICON, showsApprovalCard } from './Parts.tsx';
import { optionName, pollFooter } from './PollCard.tsx';

describe('card accents', () => {
  it('pairs every status accent with its own icon and a name, and leaves a neutral card bare', () => {
    const statuses = ['info', 'success', 'warning', 'danger'] as const;
    for (const accent of statuses) expect(ACCENT_ICON[accent]?.[1]).toBeTruthy();
    expect(new Set(statuses.map((a) => ACCENT_ICON[a]?.[0])).size).toBe(statuses.length);
    expect(ACCENT_ICON.default).toBeUndefined();
  });
});

describe('approval parts', () => {
  it("shows a working card only for the post author's own request", () => {
    expect(showsApprovalCard({ requestedBy: 7 }, 7)).toBe(true);
    expect(showsApprovalCard({ requestedBy: 8 }, 7)).toBe(false);
    expect(showsApprovalCard(null, 7)).toBe(false);
  });
});

describe('poll cards', () => {
  const base: Poll = {
    id: 1, workspaceId: 1, targetType: 'comment', targetId: 9, threadId: 3, conversationId: null, creator: 2, question: 'Which day?', multiple: false,
    anonymous: false, addToSummary: true, closesAt: null, closedAt: null, closed: false, voters: 5, eligible: 8, winners: [], myOptionIds: [11],
    options: [{ id: 11, label: 'Tuesday', count: 3, voterIds: [1, 2, 3] }, { id: 12, label: 'Friday', count: 2, voterIds: [4, 5] }],
  };

  it('reads each option with its count and share', () => {
    expect(optionName(base.options[0]!, base.voters)).toBe('Tuesday, 3 votes, 60 percent');
    expect(optionName({ label: 'Friday', count: 1 }, 4)).toBe('Friday, 1 vote, 25 percent');
    expect(percent(0, 0)).toBe(0);
  });

  it('says how many of the people who can see it voted, and when it closes', () => {
    expect(pollFooter(base)).toBe('5 of 8 voted');
    expect(pollFooter({ ...base, closesAt: 1_800_000_000 })).toMatch(/^5 of 8 voted · closes /);
    expect(pollFooter({ ...base, closed: true, closedAt: 1_800_000_000 })).toMatch(/^Closed .+ · 5 of 8 voted$/);
  });

  it('names a winner, a tie, or no votes once closed', () => {
    expect(outcome(base)).toBeNull();
    expect(outcome({ ...base, closed: true, winners: [11] })).toBe('winner');
    expect(outcome({ ...base, closed: true, winners: [11, 12] })).toBe('tie');
    expect(outcome({ ...base, closed: true, winners: [], voters: 0 })).toBe('none');
  });

  it('shows up to five voters then +n, and none for an anonymous poll', () => {
    expect(voterFaces([1, 2, 3, 4, 5, 6, 7, 8])).toEqual({ shown: [1, 2, 3, 4, 5], more: 3 });
    expect(voterFaces(undefined)).toEqual({ shown: [], more: 0 });
  });
});
