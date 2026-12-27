import { describe, expect, it } from 'vitest';
import { formatDay, parseDay, relativeTime } from './time.ts';

const at = new Date(2026, 10, 26, 12).getTime() / 1000;

describe('date format', () => {
  it('defaults to day first with a two-digit year in lists', () => {
    expect(formatDay(at, { shortYear: true })).toBe('26/11/26');
    expect(formatDay(at)).toBe('26/11/2026');
    expect(relativeTime(at, at + 5 * 86400)).toBe('26/11/26');
  });
  it('honours each option', () => {
    expect(formatDay(at, { format: 'mm/dd/yyyy' })).toBe('11/26/2026');
    expect(formatDay(at, { format: 'dd.mm.yyyy' })).toBe('26.11.2026');
    expect(formatDay(at, { format: 'yyyy-mm-dd' })).toBe('2026-11-26');
    expect(formatDay(at, { format: 'yyyy/mm/dd', shortYear: true })).toBe('26/11/26');
  });
  it('parses what it writes and rejects the rest', () => {
    expect(parseDay('26/11/2026', 'dd/mm/yyyy')).toBe('2026-11-26');
    expect(parseDay('11/26/2026', 'mm/dd/yyyy')).toBe('2026-11-26');
    expect(parseDay('31/02/2026', 'dd/mm/yyyy')).toBeNull();
    expect(parseDay('26/11/26', 'dd/mm/yyyy')).toBeNull();
    expect(parseDay('', 'dd/mm/yyyy')).toBeNull();
  });
});
