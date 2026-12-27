import { describe, expect, it } from 'vitest';
import { emptyPoll, MAX_OPTIONS, pollErrors, pollInput, pollValid, presetCloses, type PollDraft } from '../lib/polls.ts';

const NOW = 1_800_000_000;
const draft = (patch: Partial<PollDraft> = {}): PollDraft => ({ ...emptyPoll(NOW), question: 'Which day?', options: ['Tuesday', 'Friday'], ...patch });

describe('the poll builder', () => {
  it('starts with two empty options, one choice, named votes, the summary on and closing in 3 days', () => {
    const d = emptyPoll(NOW);
    expect(d.options).toEqual(['', '']);
    expect(d).toMatchObject({ multiple: false, anonymous: false, addToSummary: true, closesAt: NOW + 3 * 86_400 });
    expect(presetCloses('tomorrow', NOW)).toBe(NOW + 86_400);
    expect(presetCloses('week', NOW)).toBe(NOW + 7 * 86_400);
    expect(presetCloses('never', NOW)).toBeNull();
  });

  it('needs a question and text in every option', () => {
    const e = pollErrors(draft({ question: '  ', options: ['Tuesday', ' '] }), NOW);
    expect(e.question).toBe('required');
    expect(e.options).toEqual([undefined, 'required']);
    expect(pollValid(e)).toBe(false);
    expect(pollErrors(draft({ question: 'x'.repeat(301) }), NOW).question).toBe('tooLong');
    expect(pollErrors(draft({ options: ['x'.repeat(101), 'y'] }), NOW).options[0]).toBe('tooLong');
    expect(pollValid(pollErrors(draft(), NOW))).toBe(true);
  });

  it('marks a repeated option, ignoring case and spaces', () => {
    expect(pollErrors(draft({ options: ['Tuesday', ' tuesday ', 'Friday'] }), NOW).options).toEqual([undefined, 'duplicate', undefined]);
  });

  it('allows up to 10 options', () => {
    expect(MAX_OPTIONS).toBe(10);
    expect(pollValid(pollErrors(draft({ options: Array.from({ length: 10 }, (_, i) => `O${i}`) }), NOW))).toBe(true);
  });

  it('wants a closing time at least 5 minutes ahead, or none', () => {
    expect(pollErrors(draft({ closesAt: NOW + 60 }), NOW).closes).toBe('tooSoon');
    expect(pollErrors(draft({ closesAt: NOW + 301 }), NOW).closes).toBeUndefined();
    expect(pollErrors(draft({ closesAt: null }), NOW).closes).toBeUndefined();
  });

  it('sends closesAt now, closesIn when scheduled, and no summary option in a conversation', () => {
    const d = draft({ closesAt: NOW + 3 * 86_400, question: ' Which day? ' });
    expect(pollInput(d, { nowSec: NOW })).toEqual({ question: 'Which day?', options: ['Tuesday', 'Friday'], multiple: false, anonymous: false, addToSummary: true, closesAt: NOW + 3 * 86_400 });
    expect(pollInput(d, { nowSec: NOW, scheduled: true }).closesIn).toBe(3 * 86_400);
    expect(pollInput(d, { nowSec: NOW, dm: true }).addToSummary).toBeUndefined();
    expect(pollInput(draft({ closesAt: null }), { nowSec: NOW, scheduled: true })).toMatchObject({ closesAt: null });
  });
});
