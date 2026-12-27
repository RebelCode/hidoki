import type { RecurrenceRule } from '../api/types.ts';
import { intlLocale, t } from '../i18n/index.ts';
import { getTimeFormat, hour12For } from './prefs.ts';

// Recurring threads: a rule in words ("Every Monday 9:00"), its next run, and the Repeat menu's
// presets. The server's server/src/services/recurrence.ts runs the same rules, and its tests share
// these cases (web/src/lib/recurrence.test.ts). Weekdays are 1 Monday to 7 Sunday.

export type Rule = RecurrenceRule;
type Day = { y: number; m: number; d: number };
type Parts = Day & { h: number; min: number };

const formatters = new Map<string, Intl.DateTimeFormat>();

function partsIn(zone: string, at: number): Parts {
  let f = formatters.get(zone);
  if (!f) {
    const opts: Intl.DateTimeFormatOptions = { hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' };
    try {
      f = new Intl.DateTimeFormat('en-US', { ...opts, timeZone: zone });
    } catch {
      f = new Intl.DateTimeFormat('en-US', { ...opts, timeZone: 'UTC' });
    }
    formatters.set(zone, f);
  }
  const ps = f.formatToParts(at * 1000);
  const n = (type: string) => Number(ps.find((p) => p.type === type)?.value ?? 0);
  return { y: n('year'), m: n('month'), d: n('day'), h: n('hour') % 24, min: n('minute') };
}

const wallOf = (zone: string, at: number) => {
  const p = partsIn(zone, at);
  return Date.UTC(p.y, p.m - 1, p.d, p.h, p.min) / 1000;
};

const dayNumber = (day: Day) => Math.round(Date.UTC(day.y, day.m - 1, day.d) / 86_400_000);
const fromDayNumber = (n: number): Day => {
  const dt = new Date(n * 86_400_000);
  return { y: dt.getUTCFullYear(), m: dt.getUTCMonth() + 1, d: dt.getUTCDate() };
};
export const isoWeekday = (day: Day) => ((new Date(Date.UTC(day.y, day.m - 1, day.d)).getUTCDay() + 6) % 7) + 1;
const daysIn = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();

function monthlyDay(rule: Rule, y: number, m: number): number {
  const last = daysIn(y, m);
  if (rule.monthDay != null) return Math.min(rule.monthDay, last);
  const first = 1 + ((rule.weekday! - isoWeekday({ y, m, d: 1 }) + 7) % 7);
  if (rule.nth === -1) {
    let d = first;
    while (d + 7 <= last) d += 7;
    return d;
  }
  return first + 7 * ((rule.nth ?? 1) - 1);
}

// The instant `zone` reads day at hh:mm. A skipped time runs at the first minute after the clock
// change; a time that happens twice runs at the first.
export function runInstant(zone: string, day: Day, time: string): number {
  const [h, min] = time.split(':').map(Number) as [number, number];
  const target = Date.UTC(day.y, day.m - 1, day.d, h, min) / 1000;
  // As zonedEpoch (laterTimes.ts and the server's zoned-time.ts) finds it.
  const first = target - (wallOf(zone, target) - target);
  const second = target - (wallOf(zone, first) - first);
  let at = first === second ? first : Math.max(first, second);
  if (wallOf(zone, at) !== target) {
    let lo = at - 3 * 3600;
    let hi = at;
    while (hi - lo > 60) {
      const mid = lo + Math.floor((hi - lo) / 120) * 60;
      if (wallOf(zone, mid) >= target) hi = mid;
      else lo = mid;
    }
    return hi;
  }
  for (const back of [3600, 1800]) {
    if (wallOf(zone, at - back) === target) {
      at -= back;
      break;
    }
  }
  return at;
}

// The first run strictly after `after` and never before `startsAt`, the first run, which also
// anchors "every 2 weeks" and "every 3 months". Null for a rule that never runs.
export function nextOccurrence(rule: Rule, zone: string, startsAt: number, after: number): number | null {
  const from = Math.max(after, startsAt - 1);
  const anchor = partsIn(zone, startsAt);
  const start = partsIn(zone, from);
  const interval = Math.max(1, rule.interval || 1);
  if (rule.freq === 'weekly') {
    if (!rule.weekdays?.length) return null;
    const anchorWeek = dayNumber(anchor) - (isoWeekday(anchor) - 1);
    const firstDay = dayNumber(start) - 1;
    for (let n = firstDay; n <= firstDay + interval * 7 + 8; n++) {
      const day = fromDayNumber(n);
      const wd = isoWeekday(day);
      if (!rule.weekdays.includes(wd)) continue;
      if (Math.round((n - (wd - 1) - anchorWeek) / 7) % interval !== 0) continue;
      const at = runInstant(zone, day, rule.time);
      if (at > from && at >= startsAt) return at;
    }
    return null;
  }
  if (rule.monthDay == null && (rule.nth == null || rule.weekday == null)) return null;
  const anchorMonth = anchor.y * 12 + (anchor.m - 1);
  const firstMonth = start.y * 12 + (start.m - 1) - 1;
  for (let k = firstMonth; k <= firstMonth + (interval * 2 + 2) * interval; k++) {
    if ((((k - anchorMonth) % interval) + interval) % interval !== 0) continue;
    const y = Math.floor(k / 12);
    const m = (k % 12) + 1;
    const at = runInstant(zone, { y, m, d: monthlyDay(rule, y, m) }, rule.time);
    if (at > from && at >= startsAt) return at;
  }
  return null;
}

// ---- Words ----

// "Monday" in the person's language. 2024-01-01 was a Monday.
export function weekdayName(wd: number, locale = intlLocale(), width: 'long' | 'short' = 'long'): string {
  return new Intl.DateTimeFormat(locale, { weekday: width, timeZone: 'UTC' }).format(Date.UTC(2024, 0, wd));
}

// "9:00" or "9:00 AM", as the person's clock shows times.
export function ruleTime(time: string, locale = intlLocale()): string {
  const [h, min] = time.split(':').map(Number) as [number, number];
  return new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit', hour12: hour12For(getTimeFormat()), timeZone: 'UTC' })
    .format(Date.UTC(2024, 0, 1, h, min));
}

function dayList(days: number[], locale: string): string {
  const names = days.map((d) => weekdayName(d, locale));
  try {
    return new Intl.ListFormat(locale, { style: 'long', type: 'conjunction' }).format(names);
  } catch {
    return names.join(', ');
  }
}

const isWeekdays = (days: number[] = []) => days.length === 5 && [1, 2, 3, 4, 5].every((d) => days.includes(d));

function nthWord(nth: number): string {
  switch (nth) {
    case 1: return t('lib.recurrence.first');
    case 2: return t('lib.recurrence.second');
    case 3: return t('lib.recurrence.third');
    case 4: return t('lib.recurrence.fourth');
    default: return t('lib.recurrence.last');
  }
}

// The schedule without its time: "Every Monday", "Every 2 weeks on Tuesday", "Every month on the last Friday".
export function ruleDays(rule: Rule, locale = intlLocale()): string {
  const count = Math.max(1, rule.interval || 1);
  if (rule.freq === 'weekly') {
    const days = [...(rule.weekdays ?? [])].sort((a, b) => a - b);
    if (count === 1 && isWeekdays(days)) return t('lib.recurrence.everyWeekday');
    if (count === 1) return t('lib.recurrence.everyDays', { days: dayList(days, locale) });
    return t('lib.recurrence.everyNWeeks', { count, days: dayList(days, locale) });
  }
  if (rule.monthDay != null) {
    return count === 1 ? t('lib.recurrence.monthlyOnDay', { day: rule.monthDay }) : t('lib.recurrence.everyNMonthsOnDay', { count, day: rule.monthDay });
  }
  const nth = nthWord(rule.nth ?? 1);
  const weekday = weekdayName(rule.weekday ?? 1, locale);
  return count === 1 ? t('lib.recurrence.monthlyOnNth', { nth, weekday }) : t('lib.recurrence.everyNMonthsOnNth', { count, nth, weekday });
}

// "Every Monday 9:00".
export function ruleWords(rule: Rule, locale = intlLocale()): string {
  return t('lib.recurrence.withTime', { schedule: ruleDays(rule, locale), time: ruleTime(rule.time, locale) });
}

// ---- The Repeat menu ----

export type RepeatPreset = 'weekdays' | 'weekly' | 'biweekly' | 'monthlyDay' | 'monthlyFirst';
export const REPEAT_PRESETS: RepeatPreset[] = ['weekdays', 'weekly', 'biweekly', 'monthlyDay', 'monthlyFirst'];

// The day and time the Starts field holds, as a plain date and HH:MM.
export type StartFields = { date: string; time: string };

function startDay(start: StartFields): Day {
  const [y, m, d] = start.date.split('-').map(Number) as [number, number, number];
  return { y, m, d };
}

// A preset's rule for a start date: the weekday and day of the month come from it.
export function presetRule(preset: RepeatPreset, start: StartFields): Rule {
  const day = startDay(start);
  const wd = isoWeekday(day);
  const time = start.time;
  switch (preset) {
    case 'weekdays': return { freq: 'weekly', interval: 1, weekdays: [1, 2, 3, 4, 5], time };
    case 'weekly': return { freq: 'weekly', interval: 1, weekdays: [wd], time };
    case 'biweekly': return { freq: 'weekly', interval: 2, weekdays: [wd], time };
    case 'monthlyDay': return { freq: 'monthly', interval: 1, monthDay: day.d, time };
    case 'monthlyFirst': return { freq: 'monthly', interval: 1, nth: 1, weekday: wd, time };
  }
}

// The menu's words for a preset, without the time: "Every week on Monday".
export function presetLabel(preset: RepeatPreset, start: StartFields, locale = intlLocale()): string {
  const day = startDay(start);
  const weekday = weekdayName(isoWeekday(day), locale);
  switch (preset) {
    case 'weekdays': return t('lib.recurrence.everyWeekday');
    case 'weekly': return t('lib.recurrence.everyWeekOn', { weekday });
    case 'biweekly': return t('lib.recurrence.every2WeeksOn', { weekday });
    case 'monthlyDay': return t('lib.recurrence.monthlyOnDay', { day: day.d });
    case 'monthlyFirst': return t('lib.recurrence.monthlyOnNth', { nth: nthWord(1), weekday });
  }
}

// The rule with the Starts field's time; a preset also takes its weekday or day from the date.
export function ruleWithStart(rule: Rule, preset: RepeatPreset | 'custom', start: StartFields): Rule {
  return preset === 'custom' ? { ...rule, time: start.time } : presetRule(preset, start);
}

// Today in `zone` with {date} filled in, as a template is filled into the form: "Mon 23 Dec".
export function postingDate(at: number, zone?: string, locale = intlLocale()): string {
  const opts: Intl.DateTimeFormatOptions = { weekday: 'short', day: 'numeric', month: 'short' };
  let f: Intl.DateTimeFormat;
  try {
    f = new Intl.DateTimeFormat(locale, zone ? { ...opts, timeZone: zone } : opts);
  } catch {
    f = new Intl.DateTimeFormat(locale, opts);
  }
  return f.format(at * 1000).replace(/,/g, '').replace(/\s+/g, ' ').trim();
}

export const DATE_PLACEHOLDER = '{date}';

export function fillDate(text: string, at: number, zone?: string, locale = intlLocale()): string {
  return text.includes(DATE_PLACEHOLDER) ? text.split(DATE_PLACEHOLDER).join(postingDate(at, zone, locale)) : text;
}

// The Starts field in `zone`, and back.
export function fieldsIn(zone: string, at: number): StartFields {
  const p = partsIn(zone, at);
  const pad = (n: number) => String(n).padStart(2, '0');
  return { date: `${p.y}-${pad(p.m)}-${pad(p.d)}`, time: `${pad(p.h)}:${pad(p.min)}` };
}

export function atFields(zone: string, f: StartFields): number | null {
  const dm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(f.date);
  const tm = /^(\d{1,2}):(\d{2})$/.exec(f.time.trim());
  if (!dm || !tm || Number(tm[1]) > 23 || Number(tm[2]) > 59) return null;
  const time = String(Number(tm[1])).padStart(2, '0') + ':' + tm[2];
  return runInstant(zone, { y: Number(dm[1]), m: Number(dm[2]), d: Number(dm[3]) }, time);
}

// Tomorrow at 09:00 in `zone`: where Starts begins.
export function defaultStart(now: number, zone: string): StartFields {
  const p = partsIn(zone, now);
  const tomorrow = fromDayNumber(dayNumber(p) + 1);
  const pad = (n: number) => String(n).padStart(2, '0');
  return { date: `${tomorrow.y}-${pad(tomorrow.m)}-${pad(tomorrow.d)}`, time: '09:00' };
}

// Which menu choice a stored rule reads as, for its start: a preset if one matches, else custom.
export function presetOf(rule: Rule, start: StartFields): RepeatPreset | 'custom' {
  const same = (a: Rule, b: Rule) => JSON.stringify({ ...a, time: '' }) === JSON.stringify({ ...b, time: '' });
  return REPEAT_PRESETS.find((p) => same(normalize(rule), normalize(presetRule(p, start)))) ?? 'custom';
}

function normalize(rule: Rule): Rule {
  const out: Rule = { freq: rule.freq, interval: rule.interval || 1, time: rule.time };
  if (rule.freq === 'weekly') out.weekdays = [...new Set(rule.weekdays ?? [])].sort((a, b) => a - b);
  else if (rule.monthDay != null) out.monthDay = rule.monthDay;
  else {
    out.nth = rule.nth;
    out.weekday = rule.weekday;
  }
  return out;
}
