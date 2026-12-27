import { describe, expect, it } from 'vitest';
import { fuzzyScore, rank } from './palette.ts';

describe('fuzzyScore', () => {
  it('matches every word, in any order, and refuses a missing one', () => {
    expect(fuzzyScore('inbox go', 'Go to inbox')).toBeGreaterThan(0);
    expect(fuzzyScore('inbox zebra', 'Go to inbox')).toBe(-1);
  });
  it('matches letters in order inside a word', () => {
    expect(fuzzyScore('rls', '#releases')).toBeGreaterThan(0);
    expect(fuzzyScore('slr', '#releases')).toBe(-1);
  });
  it('ranks a word start above a match in the middle, and a substring above scattered letters', () => {
    expect(fuzzyScore('done', 'Mark done')).toBeGreaterThan(fuzzyScore('done', 'Abandoned'));
    expect(fuzzyScore('rel', 'releases')).toBeGreaterThan(fuzzyScore('rel', 'r-e-l'));
  });
  it('an empty query matches everything with no score', () => {
    expect(fuzzyScore('  ', 'anything')).toBe(0);
  });
});

describe('rank', () => {
  const items = [
    { label: 'Go to inbox' },
    { label: 'Go to saved' },
    { label: 'design', keywords: 'channel' },
    { label: 'Ignored', weight: 5 },
  ];
  it('orders by score and drops what does not match', () => {
    expect(rank(items, 'inbox').map((i) => i.label)).toEqual(['Go to inbox']);
    expect(rank(items, 'go').map((i) => i.label).slice(0, 2)).toEqual(['Go to inbox', 'Go to saved']);
    expect(rank(items, 'zz')).toEqual([]);
  });
  it('matches keywords below a label match', () => {
    expect(rank(items, 'channel').map((i) => i.label)).toEqual(['design']);
  });
  it('an empty query keeps every item, weight first', () => {
    expect(rank(items, '')[0]!.label).toBe('Ignored');
    expect(rank(items, '')).toHaveLength(4);
  });
  it('caps the result', () => {
    expect(rank(items, '', 2)).toHaveLength(2);
  });
});
