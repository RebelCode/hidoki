import { describe, expect, it } from 'vitest';
import type { Candidate } from '../../api/sync.ts';
import { reviewOf, ruledOutFor } from './TwistSync.tsx';

const cand = (id: number, content = 'text'): Candidate => ({ id, creator: 1, postedAt: 100, title: null, content, creatorName: 'Acme', exact: false, url: null });

describe('held-send resend confirmation', () => {
  it('rules out exactly the posts shown when the admin confirmed', () => {
    const shown = [cand(1), cand(2)];
    expect(ruledOutFor(reviewOf(shown), shown)).toEqual([1, 2]);
    expect(ruledOutFor(reviewOf([]), [])).toEqual([]);
  });

  it('drops the confirmation when a post appears after the admin checked an empty list', () => {
    expect(ruledOutFor(reviewOf([]), [cand(7, 'edited in Twist')])).toBeNull();
  });

  it('drops the confirmation when a listed post changes or goes away', () => {
    const shown = [cand(1), cand(2)];
    expect(ruledOutFor(reviewOf(shown), [cand(1), cand(2, 'edited')])).toBeNull();
    expect(ruledOutFor(reviewOf(shown), [cand(1)])).toBeNull();
  });

  it('has nothing to send before the admin confirms', () => {
    expect(ruledOutFor(undefined, [cand(1)])).toBeNull();
  });
});
