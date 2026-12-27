import { describe, expect, it } from 'vitest';
import { relativeTime } from '../lib/time.ts';

describe('comment time', () => {
  const now = 1_800_000_000;
  it('is relative while recent and a short date from two days on', () => {
    expect(relativeTime(now - 25 * 60, now)).toMatch(/25/);
    expect(relativeTime(now - 2 * 3600, now)).toMatch(/2/);
    expect(relativeTime(now - 3 * 86400, now)).toMatch(/^\d{2}\/\d{2}\/\d{2}$/);
  });
});
