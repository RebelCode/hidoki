import { z } from 'zod';
import { localParts, zonedEpoch } from './zoned-time.ts';

// Recurring threads: the schedule rule, the next time it posts, and the {date} placeholder.
// The same rules are in the web app (web/src/lib/recurrence.ts) and HidokiKit (Recurrence.swift).
//
// A rule is weekly or monthly, every `interval` weeks or months, at `time` in the thread's own
// time zone. Weekly runs on `weekdays` (1 Monday to 7 Sunday). Monthly runs on `monthDay` (a day
// past the month's end runs on its last day) or on the `nth` `weekday` (-1 is the last one).
// "Every 2 weeks" and "every 3 months" count from the week or month of the first run.

export type Rule = {
  freq: 'weekly' | 'monthly';
  interval: number;
  weekdays?: number[];
  monthDay?: number;
  nth?: number;
  weekday?: number;
  time: string;
};

export const MAX_INTERVAL = 12;

const weekday = z.number().int().min(1).max(7);

export const ruleSchema = () => z.object({
  freq: z.enum(['weekly', 'monthly']),
  interval: z.number().int().min(1).max(MAX_INTERVAL).default(1),
  weekdays: z.array(weekday).min(1).max(7).optional(),
  monthDay: z.number().int().min(1).max(31).optional(),
  nth: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4), z.literal(-1)]).optional(),
  weekday: weekday.optional(),
  time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:MM, from 00:00 to 23:59'),
});

// What's wrong with a rule that parsed, as a field and a sentence; null when it's fine.
export function ruleProblem(rule: Rule): { pointer: string; detail: string } | null {
  if (rule.freq === 'weekly') {
    if (!rule.weekdays?.length) return { pointer: '/rule/weekdays', detail: 'Pick at least one day of the week.' };
    if (rule.monthDay != null || rule.nth != null || rule.weekday != null) return { pointer: '/rule', detail: 'A weekly rule takes weekdays only.' };
    return null;
  }
  if (rule.weekdays != null) return { pointer: '/rule/weekdays', detail: 'A monthly rule takes a day of the month or an nth weekday.' };
  const byDay = rule.monthDay != null;
  const byNth = rule.nth != null || rule.weekday != null;
  if (byDay === byNth) return { pointer: '/rule', detail: 'Give either monthDay, or nth and weekday.' };
  if (byNth && (rule.nth == null || rule.weekday == null)) return { pointer: '/rule', detail: 'Give both nth and weekday.' };
  return null;
}

// The rule as stored: defaults filled, weekdays sorted and unique, unused fields left out.
export function normalizeRule(rule: Rule): Rule {
  const out: Rule = { freq: rule.freq, interval: rule.interval ?? 1, time: rule.time };
  if (rule.freq === 'weekly') out.weekdays = [...new Set(rule.weekdays ?? [])].sort((a, b) => a - b);
  else if (rule.monthDay != null) out.monthDay = rule.monthDay;
  else {
    out.nth = rule.nth;
    out.weekday = rule.weekday;
  }
  return out;
}

export function parseRule(text: string): Rule | null {
  try {
    const parsed = ruleSchema().safeParse(JSON.parse(text));
    return parsed.success && !ruleProblem(parsed.data) ? normalizeRule(parsed.data) : null;
  } catch {
    return null;
  }
}

// ---- Calendar helpers on plain dates (no time zone) ----

type Day = { y: number; m: number; d: number };

const dayNumber = (day: Day) => Math.round(Date.UTC(day.y, day.m - 1, day.d) / 86_400_000);
const fromDayNumber = (n: number): Day => {
  const dt = new Date(n * 86_400_000);
  return { y: dt.getUTCFullYear(), m: dt.getUTCMonth() + 1, d: dt.getUTCDate() };
};
// 1 Monday to 7 Sunday.
const isoWeekday = (day: Day) => ((new Date(Date.UTC(day.y, day.m - 1, day.d)).getUTCDay() + 6) % 7) + 1;
const daysIn = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();

// The day in month y-m a monthly rule lands on.
function monthlyDay(rule: Rule, y: number, m: number): number {
  const last = daysIn(y, m);
  if (rule.monthDay != null) return Math.min(rule.monthDay, last);
  const firstWeekday = isoWeekday({ y, m, d: 1 });
  const first = 1 + ((rule.weekday! - firstWeekday + 7) % 7);
  if (rule.nth === -1) {
    let d = first;
    while (d + 7 <= last) d += 7;
    return d;
  }
  return first + 7 * (rule.nth! - 1);
}

// ---- Wall clock to instant, with the clock change rules ----

const wallOf = (timezone: string, at: number) => {
  const p = localParts(timezone, at);
  return Date.UTC(p.y, p.m - 1, p.d, p.h, p.min) / 1000;
};

// The instant `timezone` reads day at hh:mm. A time skipped by a clock change runs at the first
// minute after the change; a time that happens twice runs at the first of the two.
export function runInstant(timezone: string, day: Day, time: string): number {
  const [h, min] = time.split(':').map(Number) as [number, number];
  const target = Date.UTC(day.y, day.m - 1, day.d, h, min) / 1000;
  let at = zonedEpoch(timezone, day.y, day.m, day.d, h, min);
  if (wallOf(timezone, at) !== target) {
    // In a gap: the first minute whose wall clock is past the target.
    let lo = at - 3 * 3600;
    let hi = at;
    while (hi - lo > 60) {
      const mid = lo + Math.floor((hi - lo) / 120) * 60;
      if (wallOf(timezone, mid) >= target) hi = mid;
      else lo = mid;
    }
    return hi;
  }
  // In an overlap the same wall time comes up to an hour (sometimes half) earlier too.
  for (const back of [3600, 1800]) {
    if (wallOf(timezone, at - back) === target) {
      at -= back;
      break;
    }
  }
  return at;
}

const MAX_DAYS = MAX_INTERVAL * 7 + 8;
const MAX_MONTHS = MAX_INTERVAL * 2 + 2;

// The first run strictly after `after`, never before `startsAt` (the first run, and the anchor of
// the interval). Throws only on a rule that can't run, which validation keeps out.
export function nextOccurrence(rule: Rule, timezone: string, startsAt: number, after: number): number {
  const from = Math.max(after, startsAt - 1);
  const anchor = localParts(timezone, startsAt);
  const start = localParts(timezone, from);
  // A day early, so a time that falls back over midnight is still seen.
  if (rule.freq === 'weekly') {
    const anchorDay = dayNumber(anchor);
    const anchorWeek = anchorDay - (isoWeekday(anchor) - 1);
    const first = dayNumber(start) - 1;
    for (let n = first; n <= first + MAX_DAYS; n++) {
      const day = fromDayNumber(n);
      if (!rule.weekdays!.includes(isoWeekday(day))) continue;
      const week = n - (isoWeekday(day) - 1);
      if (Math.round((week - anchorWeek) / 7) % rule.interval !== 0) continue;
      const at = runInstant(timezone, day, rule.time);
      if (at > from && at >= startsAt) return at;
    }
  } else {
    const anchorMonth = anchor.y * 12 + (anchor.m - 1);
    const firstMonth = start.y * 12 + (start.m - 1) - 1;
    for (let k = firstMonth; k <= firstMonth + MAX_MONTHS * rule.interval; k++) {
      if ((((k - anchorMonth) % rule.interval) + rule.interval) % rule.interval !== 0) continue;
      const y = Math.floor(k / 12);
      const m = (k % 12) + 1;
      const at = runInstant(timezone, { y, m, d: monthlyDay(rule, y, m) }, rule.time);
      if (at > from && at >= startsAt) return at;
    }
  }
  throw new Error('nextOccurrence: the rule never runs');
}

// Whether `at` is a time the rule runs at (used to check a start time someone picked).
export function matchesRule(rule: Rule, timezone: string, at: number): boolean {
  return nextOccurrence(rule, timezone, at, at - 1) === at;
}

// ---- {date} ----

export const DATE_PLACEHOLDER = '{date}';

// "Mon 23 Dec" in the author's language, for the day `at` falls on in their time zone.
export function formatPostingDate(at: number, lang: string, timezone: string): string {
  const opts: Intl.DateTimeFormatOptions = { weekday: 'short', day: 'numeric', month: 'short' };
  let f: Intl.DateTimeFormat;
  try {
    f = new Intl.DateTimeFormat(lang || 'en', { ...opts, timeZone: timezone });
  } catch {
    try {
      f = new Intl.DateTimeFormat('en', { ...opts, timeZone: timezone });
    } catch {
      f = new Intl.DateTimeFormat('en', { ...opts, timeZone: 'UTC' });
    }
  }
  return f.format(at * 1000).replace(/,/g, '').replace(/\s+/g, ' ').trim();
}

export function fillDate(text: string, at: number, lang: string, timezone: string): string {
  if (!text.includes(DATE_PLACEHOLDER)) return text;
  return text.split(DATE_PLACEHOLDER).join(formatPostingDate(at, lang, timezone));
}
