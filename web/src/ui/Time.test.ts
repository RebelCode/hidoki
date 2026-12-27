import { describe, expect, it } from 'vitest';
import { shortDate } from './Time.tsx';

describe('shortDate', () => {
  it('formats day, month and two-digit year', () => {
    const at = Date.UTC(2026, 10, 12, 12) / 1000;
    expect(shortDate(at)).toMatch(/^\d{2}\/\d{2}\/26$/);
  });
});
