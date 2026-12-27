import { describe, expect, it } from 'vitest';
import type { RecurrenceRule } from '../api/types.ts';
import { atFields, defaultStart, fieldsIn, fillDate, nextOccurrence, postingDate, presetLabel, presetOf, presetRule, runInstant, ruleWords } from './recurrence.ts';

// The same cases as the server's server/src/services/recurrence.test.ts, plus the words and the
// Repeat menu's presets.

const utc = (s: string) => Date.parse(s) / 1000;
const iso = (at: number | null) => (at == null ? null : new Date(at * 1000).toISOString().replace('.000Z', 'Z'));
function runs(rule: RecurrenceRule, zone: string, startsAt: number, count: number): (string | null)[] {
  const out: (string | null)[] = [];
  let after = startsAt - 1;
  for (let i = 0; i < count; i++) {
    const next = nextOccurrence(rule, zone, startsAt, after);
    out.push(iso(next));
    if (next == null) break;
    after = next;
  }
  return out;
}

describe('nextOccurrence', () => {
  it('runs weekly, every weekday and every 2 weeks', () => {
    expect(runs({ freq: 'weekly', interval: 1, weekdays: [1], time: '09:00' }, 'UTC', utc('2024-12-23T09:00:00Z'), 2)).toEqual(['2024-12-23T09:00:00Z', '2024-12-30T09:00:00Z']);
    expect(runs({ freq: 'weekly', interval: 1, weekdays: [1, 2, 3, 4, 5], time: '08:30' }, 'UTC', utc('2024-12-26T08:30:00Z'), 3))
      .toEqual(['2024-12-26T08:30:00Z', '2024-12-27T08:30:00Z', '2024-12-30T08:30:00Z']);
    expect(runs({ freq: 'weekly', interval: 2, weekdays: [2], time: '14:00' }, 'UTC', utc('2024-12-24T14:00:00Z'), 3))
      .toEqual(['2024-12-24T14:00:00Z', '2025-01-07T14:00:00Z', '2025-01-21T14:00:00Z']);
  });

  it('runs monthly on day 31 (the last day of shorter months), the first Monday and the last Friday', () => {
    expect(runs({ freq: 'monthly', interval: 1, monthDay: 31, time: '10:00' }, 'UTC', utc('2025-01-31T10:00:00Z'), 3))
      .toEqual(['2025-01-31T10:00:00Z', '2025-02-28T10:00:00Z', '2025-03-31T10:00:00Z']);
    expect(runs({ freq: 'monthly', interval: 1, nth: 1, weekday: 1, time: '09:00' }, 'UTC', utc('2025-01-06T09:00:00Z'), 2)).toEqual(['2025-01-06T09:00:00Z', '2025-02-03T09:00:00Z']);
    expect(runs({ freq: 'monthly', interval: 1, nth: -1, weekday: 5, time: '16:00' }, 'UTC', utc('2025-01-31T16:00:00Z'), 3))
      .toEqual(['2025-01-31T16:00:00Z', '2025-02-28T16:00:00Z', '2025-03-28T16:00:00Z']);
  });

  it('keeps the wall clock time across clock changes, and handles skipped and repeated times', () => {
    const monday = { freq: 'weekly', interval: 1, weekdays: [1], time: '09:00' } as const;
    expect(runs({ ...monday, weekdays: [1] }, 'Europe/London', utc('2025-03-24T09:00:00Z'), 2)).toEqual(['2025-03-24T09:00:00Z', '2025-03-31T08:00:00Z']);
    expect(runs({ ...monday, weekdays: [1] }, 'America/New_York', utc('2025-10-27T13:00:00Z'), 2)).toEqual(['2025-10-27T13:00:00Z', '2025-11-03T14:00:00Z']);
    expect(iso(runInstant('America/New_York', { y: 2025, m: 3, d: 9 }, '02:30'))).toBe('2025-03-09T07:00:00Z');
    expect(iso(runInstant('Europe/London', { y: 2025, m: 10, d: 26 }, '01:30'))).toBe('2025-10-26T00:30:00Z');
    expect(iso(runInstant('America/New_York', { y: 2025, m: 11, d: 2 }, '01:30'))).toBe('2025-11-02T05:30:00Z');
  });

  it('gives null for a rule that never runs', () => {
    expect(nextOccurrence({ freq: 'weekly', interval: 1, weekdays: [], time: '09:00' }, 'UTC', utc('2025-01-01T00:00:00Z'), 0)).toBeNull();
  });
});

describe('words', () => {
  it('says the rule in plain words with the time', () => {
    expect(ruleWords({ freq: 'weekly', interval: 1, weekdays: [1], time: '09:00' }, 'en-GB')).toBe('Every Monday 9:00');
    expect(ruleWords({ freq: 'weekly', interval: 1, weekdays: [1, 2, 3, 4, 5], time: '09:00' }, 'en-GB')).toBe('Every weekday 9:00');
    expect(ruleWords({ freq: 'weekly', interval: 2, weekdays: [2], time: '14:00' }, 'en-GB')).toBe('Every 2 weeks on Tuesday 14:00');
    expect(ruleWords({ freq: 'weekly', interval: 1, weekdays: [1, 3], time: '09:00' }, 'en-GB')).toBe('Every Monday and Wednesday 9:00');
    expect(ruleWords({ freq: 'monthly', interval: 1, nth: -1, weekday: 5, time: '16:00' }, 'en-GB')).toBe('Every month on the last Friday 16:00');
    expect(ruleWords({ freq: 'monthly', interval: 1, monthDay: 23, time: '09:00' }, 'en-GB')).toBe('Every month on day 23 9:00');
    expect(ruleWords({ freq: 'monthly', interval: 3, monthDay: 1, time: '09:00' }, 'en-GB')).toBe('Every 3 months on day 1 9:00');
  });

  it('fills {date} with the posting day', () => {
    const at = utc('2024-12-23T09:00:00Z');
    expect(postingDate(at, 'Europe/London', 'en-GB')).toBe('Mon 23 Dec');
    expect(fillDate('Weekly check-in {date}', at, 'UTC', 'en-GB')).toBe('Weekly check-in Mon 23 Dec');
    expect(fillDate('No date', at, 'UTC', 'en-GB')).toBe('No date');
  });
});

describe('Repeat menu presets', () => {
  // Monday 23 Dec 2024.
  const start = { date: '2024-12-23', time: '09:00' };

  it('take the weekday and day of the month from the start date', () => {
    expect(presetRule('weekly', start)).toEqual({ freq: 'weekly', interval: 1, weekdays: [1], time: '09:00' });
    expect(presetRule('biweekly', start).interval).toBe(2);
    expect(presetRule('monthlyDay', start)).toEqual({ freq: 'monthly', interval: 1, monthDay: 23, time: '09:00' });
    expect(presetRule('monthlyFirst', start)).toEqual({ freq: 'monthly', interval: 1, nth: 1, weekday: 1, time: '09:00' });
    expect(presetLabel('weekly', start, 'en-GB')).toBe('Every week on Monday');
    expect(presetLabel('biweekly', start, 'en-GB')).toBe('Every 2 weeks on Monday');
    expect(presetLabel('monthlyDay', start, 'en-GB')).toBe('Every month on day 23');
    expect(presetLabel('monthlyFirst', start, 'en-GB')).toBe('Every month on the first Monday');
  });

  it('reads a stored rule back as its preset, or custom', () => {
    expect(presetOf({ freq: 'weekly', interval: 1, weekdays: [1, 2, 3, 4, 5], time: '10:00' }, start)).toBe('weekdays');
    expect(presetOf({ freq: 'weekly', interval: 2, weekdays: [1], time: '10:00' }, start)).toBe('biweekly');
    expect(presetOf({ freq: 'weekly', interval: 3, weekdays: [1], time: '10:00' }, start)).toBe('custom');
  });

  it('starts tomorrow at 09:00 and converts the Starts field in a zone', () => {
    expect(defaultStart(utc('2024-12-22T23:30:00Z'), 'Europe/London')).toEqual({ date: '2024-12-23', time: '09:00' });
    expect(defaultStart(utc('2024-12-22T23:30:00Z'), 'Asia/Tokyo')).toEqual({ date: '2024-12-24', time: '09:00' });
    expect(iso(atFields('America/New_York', { date: '2024-12-23', time: '09:00' }))).toBe('2024-12-23T14:00:00Z');
    expect(fieldsIn('America/New_York', utc('2024-12-23T14:00:00Z'))).toEqual({ date: '2024-12-23', time: '09:00' });
    expect(atFields('UTC', { date: 'nope', time: '09:00' })).toBeNull();
  });
});
