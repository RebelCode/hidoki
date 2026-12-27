import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fillDate, formatPostingDate, matchesRule, nextOccurrence, normalizeRule, parseRule, ruleProblem, runInstant, type Rule } from './recurrence.ts';
import { localParts } from './zoned-time.ts';

// Recurring thread rules. The web app's web/src/lib/recurrence.test.ts checks the same cases.

const utc = (iso: string) => Date.parse(iso) / 1000;
const iso = (at: number) => new Date(at * 1000).toISOString().replace('.000Z', 'Z');
// The runs after `from`, one after another.
function runs(rule: Rule, zone: string, startsAt: number, count: number): string[] {
  const out: string[] = [];
  let after = startsAt - 1;
  for (let i = 0; i < count; i++) {
    after = nextOccurrence(rule, zone, startsAt, after);
    out.push(iso(after));
  }
  return out;
}

test('weekly on Monday at 9:00 in UTC', () => {
  const rule: Rule = { freq: 'weekly', interval: 1, weekdays: [1], time: '09:00' };
  // Mon 23 Dec 2024.
  assert.deepEqual(runs(rule, 'UTC', utc('2024-12-23T09:00:00Z'), 3), ['2024-12-23T09:00:00Z', '2024-12-30T09:00:00Z', '2025-01-06T09:00:00Z']);
  // Starting on a Wednesday, the first run is the next Monday.
  assert.equal(iso(nextOccurrence(rule, 'UTC', utc('2024-12-25T12:00:00Z'), utc('2024-12-25T11:59:59Z'))), '2024-12-30T09:00:00Z');
  assert.ok(matchesRule(rule, 'UTC', utc('2024-12-30T09:00:00Z')));
  assert.ok(!matchesRule(rule, 'UTC', utc('2024-12-31T09:00:00Z')));
});

test('every weekday skips the weekend', () => {
  const rule: Rule = { freq: 'weekly', interval: 1, weekdays: [1, 2, 3, 4, 5], time: '08:30' };
  // Thu 26 Dec 2024.
  assert.deepEqual(runs(rule, 'UTC', utc('2024-12-26T08:30:00Z'), 4),
    ['2024-12-26T08:30:00Z', '2024-12-27T08:30:00Z', '2024-12-30T08:30:00Z', '2024-12-31T08:30:00Z']);
});

test('every 2 weeks counts from the week of the first run', () => {
  const rule: Rule = { freq: 'weekly', interval: 2, weekdays: [2], time: '14:00' };
  // Tue 24 Dec 2024.
  assert.deepEqual(runs(rule, 'UTC', utc('2024-12-24T14:00:00Z'), 3), ['2024-12-24T14:00:00Z', '2025-01-07T14:00:00Z', '2025-01-21T14:00:00Z']);
  // After a gap (say it was paused), it keeps to the same fortnight.
  assert.equal(iso(nextOccurrence(rule, 'UTC', utc('2024-12-24T14:00:00Z'), utc('2025-01-08T00:00:00Z'))), '2025-01-21T14:00:00Z');
});

test('monthly on day 31 runs on the last day of shorter months', () => {
  const rule: Rule = { freq: 'monthly', interval: 1, monthDay: 31, time: '10:00' };
  assert.deepEqual(runs(rule, 'UTC', utc('2025-01-31T10:00:00Z'), 4),
    ['2025-01-31T10:00:00Z', '2025-02-28T10:00:00Z', '2025-03-31T10:00:00Z', '2025-04-30T10:00:00Z']);
  // A leap year.
  assert.equal(iso(nextOccurrence(rule, 'UTC', utc('2028-01-31T10:00:00Z'), utc('2028-02-01T00:00:00Z'))), '2028-02-29T10:00:00Z');
});

test('monthly on the first, nth and last weekday', () => {
  const first: Rule = { freq: 'monthly', interval: 1, nth: 1, weekday: 1, time: '09:00' };
  assert.deepEqual(runs(first, 'UTC', utc('2025-01-06T09:00:00Z'), 3), ['2025-01-06T09:00:00Z', '2025-02-03T09:00:00Z', '2025-03-03T09:00:00Z']);
  const third: Rule = { freq: 'monthly', interval: 1, nth: 3, weekday: 4, time: '09:00' };
  assert.deepEqual(runs(third, 'UTC', utc('2025-01-16T09:00:00Z'), 2), ['2025-01-16T09:00:00Z', '2025-02-20T09:00:00Z']);
  const last: Rule = { freq: 'monthly', interval: 1, nth: -1, weekday: 5, time: '16:00' };
  assert.deepEqual(runs(last, 'UTC', utc('2025-01-31T16:00:00Z'), 3), ['2025-01-31T16:00:00Z', '2025-02-28T16:00:00Z', '2025-03-28T16:00:00Z']);
  const quarterly: Rule = { freq: 'monthly', interval: 3, monthDay: 1, time: '09:00' };
  assert.deepEqual(runs(quarterly, 'UTC', utc('2025-01-01T09:00:00Z'), 3), ['2025-01-01T09:00:00Z', '2025-04-01T09:00:00Z', '2025-07-01T09:00:00Z']);
});

test('the wall clock time holds across clock changes in London and New York', () => {
  const rule: Rule = { freq: 'weekly', interval: 1, weekdays: [1], time: '09:00' };
  // London moves to summer time on Sun 30 Mar 2025: 9:00 GMT, then 9:00 BST (8:00 UTC).
  assert.deepEqual(runs(rule, 'Europe/London', utc('2025-03-24T09:00:00Z'), 2), ['2025-03-24T09:00:00Z', '2025-03-31T08:00:00Z']);
  // And back on Sun 26 Oct 2025.
  assert.deepEqual(runs(rule, 'Europe/London', utc('2025-10-20T08:00:00Z'), 2), ['2025-10-20T08:00:00Z', '2025-10-27T09:00:00Z']);
  // New York: Sun 9 Mar 2025 and Sun 2 Nov 2025.
  assert.deepEqual(runs(rule, 'America/New_York', utc('2025-03-03T14:00:00Z'), 2), ['2025-03-03T14:00:00Z', '2025-03-10T13:00:00Z']);
  assert.deepEqual(runs(rule, 'America/New_York', utc('2025-10-27T13:00:00Z'), 2), ['2025-10-27T13:00:00Z', '2025-11-03T14:00:00Z']);
});

test('a time skipped by the clock change runs at the first minute after it; a time that happens twice runs once, at the first', () => {
  // 02:30 doesn't exist in New York on 9 Mar 2025: clocks go from 02:00 to 03:00.
  const gap = runInstant('America/New_York', { y: 2025, m: 3, d: 9 }, '02:30');
  assert.equal(iso(gap), '2025-03-09T07:00:00Z');
  assert.deepEqual(localParts('America/New_York', gap), { y: 2025, m: 3, d: 9, h: 3, min: 0, s: 0 });
  // 01:30 happens twice in London on 26 Oct 2025 (BST, then GMT) and in New York on 2 Nov 2025.
  assert.equal(iso(runInstant('Europe/London', { y: 2025, m: 10, d: 26 }, '01:30')), '2025-10-26T00:30:00Z');
  assert.equal(iso(runInstant('America/New_York', { y: 2025, m: 11, d: 2 }, '01:30')), '2025-11-02T05:30:00Z');
  const sunday: Rule = { freq: 'weekly', interval: 1, weekdays: [7], time: '01:30' };
  const once = runs(sunday, 'Europe/London', utc('2025-10-19T00:30:00Z'), 3);
  assert.deepEqual(once, ['2025-10-19T00:30:00Z', '2025-10-26T00:30:00Z', '2025-11-02T01:30:00Z']);
});

test('rules are checked and stored in one shape', () => {
  assert.equal(ruleProblem({ freq: 'weekly', interval: 1, weekdays: [], time: '09:00' })?.pointer, '/rule/weekdays');
  assert.equal(ruleProblem({ freq: 'monthly', interval: 1, time: '09:00' })?.pointer, '/rule');
  assert.equal(ruleProblem({ freq: 'monthly', interval: 1, monthDay: 3, nth: 1, weekday: 1, time: '09:00' })?.pointer, '/rule');
  assert.equal(ruleProblem({ freq: 'monthly', interval: 1, nth: 2, time: '09:00' })?.pointer, '/rule');
  assert.equal(ruleProblem({ freq: 'monthly', interval: 1, nth: -1, weekday: 5, time: '09:00' }), null);
  assert.deepEqual(normalizeRule({ freq: 'weekly', interval: 1, weekdays: [5, 1, 1], time: '09:00' }), { freq: 'weekly', interval: 1, weekdays: [1, 5], time: '09:00' });
  assert.equal(parseRule('{"freq":"weekly","interval":13,"weekdays":[1],"time":"09:00"}'), null);
  assert.equal(parseRule('nope'), null);
});

test('{date} is the posting day in the author\'s language and time zone', () => {
  const at = utc('2024-12-23T09:00:00Z');
  assert.equal(formatPostingDate(at, 'en-GB', 'Europe/London'), 'Mon 23 Dec');
  assert.equal(formatPostingDate(at, 'en', 'UTC'), 'Mon Dec 23');
  assert.equal(formatPostingDate(at, 'de', 'Europe/Berlin'), 'Mo. 23. Dez.');
  assert.equal(formatPostingDate(at, 'fr', 'Europe/Paris'), 'lun. 23 déc.');
  // Late on Monday in UTC is already Tuesday in Tokyo.
  assert.equal(formatPostingDate(utc('2024-12-23T20:00:00Z'), 'en-GB', 'Asia/Tokyo'), 'Tue 24 Dec');
  assert.equal(fillDate('Check-in {date} ({date})', at, 'en-GB', 'UTC'), 'Check-in Mon 23 Dec (Mon 23 Dec)');
  assert.equal(fillDate('No placeholder', at, 'en-GB', 'UTC'), 'No placeholder');
  assert.equal(formatPostingDate(at, 'xx-not-a-lang', 'Not/AZone'), 'Mon Dec 23', 'bad settings fall back to English and UTC');
});
