import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { emptyPoll, pollChanged } from '../lib/polls.ts';

describe('leaving a half-written poll', () => {
  it('notices any change from what the dialog opened with', () => {
    const from = emptyPoll(1_000_000);
    expect(pollChanged(from, { ...from, options: [...from.options] })).toBe(false);
    for (const to of [{ question: 'Lunch?' }, { options: ['', 'Yes'] }, { options: ['', '', ''] }, { multiple: true }, { anonymous: true }, { closesAt: null }, { addToSummary: false }]) {
      expect(pollChanged(from, { ...from, ...to }), JSON.stringify(to)).toBe(true);
    }
  });

  it('asks on every way out, and only discards once confirmed', () => {
    const source = readFileSync(new URL('./PollDialog.tsx', import.meta.url), 'utf8');
    expect(source).toContain('<Dialog open={open} onClose={close}');
    expect(source.match(/onClick=\{close\}/g)).toHaveLength(1);
    expect(source).not.toContain('onClick={onClose}');
    expect(source).toContain('onConfirm={onClose}');
  });
});
