import { describe, expect, it } from 'vitest';
import type { Poll } from '../api/types.ts';
import { closablePoll, editableText, mergePoll, nextChoice, withMyVote } from './polls.ts';

const poll = (patch: Partial<Poll> = {}): Poll => ({
  id: 1, workspaceId: 1, targetType: 'thread', targetId: 3, threadId: 3, conversationId: null, creator: 2, question: 'Which day?', multiple: false,
  anonymous: false, addToSummary: true, closesAt: null, closedAt: null, closed: false, voters: 1, eligible: 4, winners: [], myOptionIds: [],
  options: [{ id: 11, label: 'Tue', count: 1, voterIds: [4] }, { id: 12, label: 'Fri', count: 0, voterIds: [] }], ...patch,
});

describe('editing a post with a poll', () => {
  const part = { type: 'poll' as const, pollId: 1, question: 'Which day?', options: ['Tue', 'Fri'] };
  const fallback = 'Poll: Which day?\n- Tue\n- Fri';

  it("starts from the post's words, not the poll's text", () => {
    expect(editableText({ content: 'Hi\n\n' + fallback, parts: [{ ...part, text: 'Hi' }] })).toEqual({ initialContent: 'Hi', canSubmitEmpty: true });
    expect(editableText({ content: fallback, parts: [part] })).toEqual({ initialContent: '', canSubmitEmpty: true });
  });

  it('is the content for any other post', () => {
    expect(editableText({ content: 'Hi' })).toEqual({ initialContent: 'Hi' });
    expect(editableText({ content: 'Hi', parts: [{ type: 'text', markdown: 'Hi' }] })).toEqual({ initialContent: 'Hi' });
  });
});

describe('voting', () => {
  it('one choice moves the vote, and tapping it again removes it', () => {
    expect(nextChoice({ multiple: false }, [], 11)).toEqual([11]);
    expect(nextChoice({ multiple: false }, [11], 12)).toEqual([12]);
    expect(nextChoice({ multiple: false }, [12], 12)).toEqual([]);
  });

  it('several toggles each option', () => {
    expect(nextChoice({ multiple: true }, [11], 12)).toEqual([11, 12]);
    expect(nextChoice({ multiple: true }, [11, 12], 11)).toEqual([12]);
  });

  it('shows the vote at once: counts, voters and your own choice', () => {
    const p = withMyVote(poll(), 7, [12]);
    expect(p.options.map((o) => o.count)).toEqual([1, 1]);
    expect(p.options[1]!.voterIds).toEqual([7]);
    expect(p.voters).toBe(2);
    expect(p.myOptionIds).toEqual([12]);
    const moved = withMyVote(p, 7, [11]);
    expect(moved.options.map((o) => o.count)).toEqual([2, 0]);
    expect(moved.voters).toBe(2);
    expect(withMyVote(moved, 7, []).voters).toBe(1);
  });

  it('an anonymous poll stays without voter ids', () => {
    const anon = poll({ anonymous: true, options: [{ id: 11, label: 'Tue', count: 1 }, { id: 12, label: 'Fri', count: 0 }] });
    expect(withMyVote(anon, 7, [12]).options[1]).toEqual({ id: 12, label: 'Fri', count: 1 });
  });

  it("an event's copy keeps your own choices", () => {
    const shared = { ...poll({ voters: 2 }), myOptionIds: undefined };
    expect(mergePoll(poll({ myOptionIds: [12] }), shared).myOptionIds).toEqual([12]);
    expect(mergePoll(poll({ myOptionIds: [12] }), poll({ myOptionIds: [11] })).myOptionIds).toEqual([11]);
  });

  it('offers Close poll to its creator and admins while it is open', () => {
    const parts = [{ type: 'text' }, { type: 'poll', pollId: 1 }];
    expect(closablePoll(parts, { 1: poll() }, 2, false)).toBe(1);
    expect(closablePoll(parts, { 1: poll() }, 5, false)).toBeNull();
    expect(closablePoll(parts, { 1: poll() }, 5, true)).toBe(1);
    expect(closablePoll(parts, { 1: poll({ closed: true }) }, 2, false)).toBeNull();
    expect(closablePoll([{ type: 'text' }], { 1: poll() }, 2, false)).toBeNull();
  });
});
