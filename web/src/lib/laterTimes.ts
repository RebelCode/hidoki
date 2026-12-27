import { intlLocale, t } from '../i18n/index.ts';
import { getTimeFormat, hour12For } from './prefs.ts';

// The time presets behind "Send later" (and, later, reminders and follow-ups): the recipient's
// morning in their own time zone, tomorrow morning, Monday morning. Times are epoch seconds.
// "Morning" is 09:00. The same rules are in HidokiKit's LaterTimes.swift.

export const MORNING = { h: 9, min: 0 };
// The recipient's morning must be at least this far away, or it's the one after.
export const MIN_LEAD_SEC = 15 * 60;
// A custom time: at least a minute ahead, at most a year.
export const CUSTOM_MIN_SEC = 60;
export const CUSTOM_MAX_SEC = 365 * 86_400;

export type LaterId = 'theirMorning' | 'tomorrow' | 'monday';
export interface LaterOption { id: LaterId; label: string; at: number }
export interface LaterRecipient { name: string; shortName?: string; timezone?: string }

type Parts = { y: number; m: number; d: number; h: number; min: number; s: number; weekday: number };

const formatters = new Map<string, Intl.DateTimeFormat>();
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function partsIn(zone: string, at: number): Parts {
  let f = formatters.get(zone);
  if (!f) {
    try {
      f = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', weekday: 'short', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });
    } catch {
      f = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', hourCycle: 'h23', weekday: 'short', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });
    }
    formatters.set(zone, f);
  }
  const ps = f.formatToParts(at * 1000);
  const n = (type: string) => Number(ps.find((p) => p.type === type)?.value ?? 0);
  return { y: n('year'), m: n('month'), d: n('day'), h: n('hour') % 24, min: n('minute'), s: n('second'), weekday: WEEKDAYS.indexOf(ps.find((p) => p.type === 'weekday')?.value ?? 'Sun') };
}

// Seconds east of UTC in `zone` at `at`.
export function zoneOffset(zone: string, at: number): number {
  const p = partsIn(zone, at);
  return Date.UTC(p.y, p.m - 1, p.d, p.h, p.min, p.s) / 1000 - Math.floor(at);
}

// The instant the clock in `zone` reads y-m-d h:min (month 1-12; days roll over). A time skipped by
// a clock change lands just after it.
export function zonedEpoch(zone: string, y: number, m: number, d: number, h: number, min: number): number {
  const wall = Date.UTC(y, m - 1, d, h, min) / 1000;
  const first = wall - zoneOffset(zone, wall);
  const second = wall - zoneOffset(zone, first);
  return first === second ? first : Math.max(first, second);
}

// The next time after `after` that the clock in `zone` reads h:min.
export function nextLocal(zone: string, h: number, min: number, after: number): number {
  const p = partsIn(zone, after);
  for (let add = 0; add < 3; add++) {
    const at = zonedEpoch(zone, p.y, p.m, p.d + add, h, min);
    if (at > after) return at;
  }
  return zonedEpoch(zone, p.y, p.m, p.d + 1, h, min);
}

export const deviceZone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

const firstName = (r: LaterRecipient) => r.shortName?.trim() || r.name.trim().split(/\s+/)[0] || r.name;

// The one time zone every recipient shares, if they all have one and it's the same.
export function sharedZone(recipients: LaterRecipient[]): string | null {
  if (!recipients.length) return null;
  const zones = new Set(recipients.map((r) => r.timezone ?? ''));
  const [only] = [...zones];
  return zones.size === 1 && only ? only : null;
}

export function laterOptions(o: { now: number; myZone?: string; recipients?: LaterRecipient[] }): LaterOption[] {
  const zone = o.myZone ?? deviceZone();
  const now = Math.floor(o.now);
  const today = partsIn(zone, now);
  const out: LaterOption[] = [];
  const recipients = o.recipients ?? [];
  const theirs = sharedZone(recipients);
  if (theirs && zoneOffset(theirs, now) !== zoneOffset(zone, now)) {
    const label = recipients.length === 1 ? t('lib.laterTimes.personMorning', { name: firstName(recipients[0]!) }) : t('lib.laterTimes.theirMorning');
    out.push({ id: 'theirMorning', label, at: nextLocal(theirs, MORNING.h, MORNING.min, now + MIN_LEAD_SEC - 1) });
  }
  out.push({ id: 'tomorrow', label: t('lib.laterTimes.tomorrowMorning'), at: zonedEpoch(zone, today.y, today.m, today.d + 1, MORNING.h, MORNING.min) });
  // Tomorrow is Monday: "Monday morning" would say the same as "Tomorrow morning".
  if (today.weekday !== 0) {
    const ahead = ((1 - today.weekday + 7) % 7) || 7;
    out.push({ id: 'monday', label: t('lib.laterTimes.mondayMorning'), at: zonedEpoch(zone, today.y, today.m, today.d + ahead, MORNING.h, MORNING.min) });
  }
  return out;
}

// Custom time: tomorrow at 09:00 to start with.
export function customDefault(now: number, zone = deviceZone()): number {
  const p = partsIn(zone, now);
  return zonedEpoch(zone, p.y, p.m, p.d + 1, MORNING.h, MORNING.min);
}

export function customError(at: number | null, now: number, minSec = CUSTOM_MIN_SEC): string | null {
  if (at === null || !Number.isFinite(at) || at < now + minSec) return t('lib.laterTimes.pickFuture');
  if (at > now + CUSTOM_MAX_SEC) return t('lib.laterTimes.pickWithinYear');
  return null;
}

// "Tue 24 Dec, 09:00" in the person's language and time format.
export function laterLabel(at: number, locale = intlLocale()): string {
  const d = new Date(at * 1000);
  const day = new Intl.DateTimeFormat(locale, { weekday: 'short', day: 'numeric', month: 'short' }).format(d).replace(/,/g, '');
  const time = new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit', hour12: hour12For(getTimeFormat()) }).format(d);
  return day + ', ' + time;
}

// For screen readers: "Tuesday 24 December, 09:00".
export function laterSpoken(at: number, locale = intlLocale()): string {
  const d = new Date(at * 1000);
  const day = new Intl.DateTimeFormat(locale, { weekday: 'long', day: 'numeric', month: 'long' }).format(d).replace(/,/g, '');
  const time = new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit', hour12: hour12For(getTimeFormat()) }).format(d);
  return day + ', ' + time;
}

// YYYY-MM-DD and HH:MM on this device, and back, for the custom time fields.
export function toLocalFields(at: number): { date: string; time: string } {
  const d = new Date(at * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return { date: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`, time: `${pad(d.getHours())}:${pad(d.getMinutes())}` };
}

export function fromLocalFields(date: string | undefined, time: string | undefined): number | null {
  const dm = date && /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  const tm = time && /^(\d{1,2}):(\d{2})$/.exec(time.trim());
  if (!dm || !tm || Number(tm[1]) > 23 || Number(tm[2]) > 59) return null;
  return Math.floor(new Date(Number(dm[1]), Number(dm[2]) - 1, Number(dm[3]), Number(tm[1]), Number(tm[2])).getTime() / 1000);
}

// What someone typed in the time field: "9", "09:30", "9:30 pm", "21.30".
export function parseTypedTime(text: string): string | null {
  const m = /^\s*(\d{1,2})(?:[:.](\d{2}))?\s*([ap])?\.?\s*m?\.?\s*$/i.exec(text);
  if (!m) return null;
  let h = Number(m[1]);
  const min = Number(m[2] ?? 0);
  if (m[3]) {
    if (h < 1 || h > 12) return null;
    h = (h % 12) + (m[3].toLowerCase() === 'p' ? 12 : 0);
  }
  if (h > 23 || min > 59) return null;
  return String(h).padStart(2, '0') + ':' + String(min).padStart(2, '0');
}

// ---- Remind me (entry 22): the same presets as Send later, with two sooner ones first ----

export const AFTERNOON = { h: 14, min: 0 };
// "This afternoon" is hidden from 13:00 on.
export const AFTERNOON_HIDDEN_FROM_H = 13;
// A custom reminder: at least five minutes ahead.
export const REMIND_CUSTOM_MIN_SEC = 5 * 60;

export type RemindId = 'hour' | 'afternoon' | 'tomorrow' | 'monday';
export interface RemindOption { id: RemindId; label: string; at: number }

// In 1 hour (rounded up to the next 5 minutes), This afternoon (14:00, until 13:00), then Send
// later's own Tomorrow morning and Monday morning, in that order.
export function reminderOptions(o: { now: number; myZone?: string }): RemindOption[] {
  const zone = o.myZone ?? deviceZone();
  const now = Math.floor(o.now);
  const today = partsIn(zone, now);
  const out: RemindOption[] = [{ id: 'hour', label: t('lib.laterTimes.inOneHour'), at: Math.ceil((now + 3600) / 300) * 300 }];
  if (today.h < AFTERNOON_HIDDEN_FROM_H) {
    out.push({ id: 'afternoon', label: t('lib.laterTimes.thisAfternoon'), at: zonedEpoch(zone, today.y, today.m, today.d, AFTERNOON.h, AFTERNOON.min) });
  }
  for (const l of laterOptions({ now, myZone: zone })) if (l.id === 'tomorrow' || l.id === 'monday') out.push({ id: l.id, label: l.label, at: l.at });
  return out;
}

// ---- Due dates: a day, stored as 23:59 on it in the device's zone ----

export const endOfDay = (zone: string, y: number, m: number, d: number) => zonedEpoch(zone, y, m, d, 23, 59);

// A date field's YYYY-MM-DD as the end of that day here.
export function dueFromDate(date: string | undefined, zone = deviceZone()): number | null {
  const m = date && /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  return m ? endOfDay(zone, Number(m[1]), Number(m[2]), Number(m[3])) : null;
}

// Days from today to the day of `at`, in the device's zone (0 today, -1 yesterday).
export function daysFromToday(at: number, now: number, zone = deviceZone()): number {
  const a = partsIn(zone, at);
  const b = partsIn(zone, now);
  return Math.round((Date.UTC(a.y, a.m - 1, a.d) - Date.UTC(b.y, b.m - 1, b.d)) / 86_400_000);
}

const shortDay = (at: number, locale: string, zone: string) =>
  new Intl.DateTimeFormat(locale, { weekday: 'short', day: 'numeric', month: 'short', timeZone: zone }).format(new Date(at * 1000)).replace(/,/g, '');

// The due chip: "Due today", "Due tomorrow", "Due Fri 27 Dec", or "Overdue · Fri 20 Dec".
export function dueChip(dueAt: number, now: number, zone = deviceZone(), locale = intlLocale()): { text: string; overdue: boolean } {
  if (dueAt < now) return { text: t('lib.laterTimes.overdueOn', { date: shortDay(dueAt, locale, zone) }), overdue: true };
  const days = daysFromToday(dueAt, now, zone);
  if (days <= 0) return { text: t('lib.laterTimes.dueTodayChip'), overdue: false };
  if (days === 1) return { text: t('lib.laterTimes.dueTomorrowChip'), overdue: false };
  return { text: t('lib.laterTimes.dueOn', { date: shortDay(dueAt, locale, zone) }), overdue: false };
}

// The reminder chip: "Mon 09:00".
export function reminderChip(at: number, locale = intlLocale()): string {
  const d = new Date(at * 1000);
  const day = new Intl.DateTimeFormat(locale, { weekday: 'short' }).format(d).replace(/,/g, '');
  const time = new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit', hour12: hour12For(getTimeFormat()) }).format(d);
  return day + ' ' + time;
}

// The end of the day `days` after today, in the device's zone.
export function endOfDayIn(days: number, now: number, zone = deviceZone()): number {
  const p = partsIn(zone, Math.floor(now));
  return endOfDay(zone, p.y, p.m, p.d + days);
}

// Due day presets, shared by follow-ups and saved items and worked out in my own zone. Follow-ups send
// `day` ('YYYY-MM-DD'), which the server reads in the assignee's zone; saved items send `at`, the end
// of that day here.
export type DueId = 'today' | 'tomorrow' | 'friday' | 'nextWeek';
export interface DueOption { id: DueId; label: string; day: string; at: number }

const pad = (n: number) => String(n).padStart(2, '0');
const dayOf = (y: number, m: number, d: number) => {
  const dt = new Date(Date.UTC(y, m - 1, d));
  return `${dt.getUTCFullYear()}-${pad(dt.getUTCMonth() + 1)}-${pad(dt.getUTCDate())}`;
};

// Today in `zone`, as 'YYYY-MM-DD'.
export function localDay(now: number, zone = deviceZone()): string {
  const p = partsIn(zone, now);
  return dayOf(p.y, p.m, p.d);
}

// 'YYYY-MM-DD' plus n days.
export function addDays(day: string, n: number): string {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  return dayOf(y, m, d + n);
}

// Today, Tomorrow, This Friday (left out from Friday to Sunday) and Next week (Monday). The same
// rules are in HidokiKit's LaterTimes.swift.
export function dueOptions(now: number, zone = deviceZone()): DueOption[] {
  const p = partsIn(zone, now);
  const today = dayOf(p.y, p.m, p.d);
  const option = (id: DueId, label: string, days: number): DueOption => ({ id, label, day: addDays(today, days), at: endOfDay(zone, p.y, p.m, p.d + days) });
  const out: DueOption[] = [option('today', t('later.due.today'), 0), option('tomorrow', t('later.due.tomorrow'), 1)];
  // Monday to Thursday: this week's Friday.
  if (p.weekday >= 1 && p.weekday <= 4) out.push(option('friday', t('later.due.friday'), 5 - p.weekday));
  out.push(option('nextWeek', t('later.due.nextWeek'), ((8 - p.weekday) % 7) || 7));
  return out;
}

// English reads due days day-first, as the designs do ("Fri 27 Dec"); other languages their own way.
const dayLocale = (locale: string) => (/^en\b/.test(locale) ? 'en-GB' : locale);

// "Fri 27 Dec" in the person's language.
export function dayLabel(day: string, locale = intlLocale()): string {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString(dayLocale(locale), { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' }).replace(',', '');
}

// "Friday 27 December", for screen readers.
export function daySpoken(day: string, locale = intlLocale()): string {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString(dayLocale(locale), { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' }).replace(',', '');
}
