import type { DoNotDisturb } from '../api/types.ts';
import { getTimeFormat, hour12For } from './prefs.ts';
import { joinList, t, intlLocale } from '../i18n/index.ts';

export const SNOOZE_HOURS = [1, 2, 4, 8, 24];

export const SNOOZE_TEXT = {
  get button() { return t('lib.snooze.snoozeNotifications'); },
  get title() { return t('lib.snooze.snoozeNotifications2'); },
  get tooltip() { return t('lib.snooze.snoozeNotificationsOptions'); },
  get turnOff() { return t('lib.snooze.turnOffSnooze'); },
  get dndSettings() { return t('lib.snooze.doNotDisturbSettings'); },
  get notificationSettings() { return t('lib.snooze.notificationSettings'); },
  hour: (n: number) => t('lib.snooze.hours', { count: n }),
};

export const DND_TEXT = {
  get info() { return t('lib.snooze.doNotDisturbSilences'); },
  get scheduleTitle() { return t('lib.snooze.doNotDisturbSchedule'); },
  get scheduleInfo() { return t('lib.snooze.notificationsStaySilentDuring'); },
  get dailyWindow() { return t('lib.snooze.silenceEveryDay'); },
  get from() { return t('lib.snooze.from'); },
  get until() { return t('lib.snooze.until'); },
  get daysOff() { return t('lib.snooze.daysOff'); },
  get save() { return t('lib.snooze.saveSchedule'); },
  get clear() { return t('lib.snooze.removeSchedule'); },
  get weekdays() { return [t('lib.snooze.sunday'), t('lib.snooze.monday'), t('lib.snooze.tuesday'), t('lib.snooze.wednesday'), t('lib.snooze.thursday'), t('lib.snooze.friday'), t('lib.snooze.saturday')]; },
};

// Half-hour steps for the Starts and Ends dropdowns, labelled in the user's time format. A saved time off the grid stays selectable.
export function dndTimeOptions(current?: string, locale: string = intlLocale()): { value: string; label: string }[] {
  const values: string[] = [];
  for (let m = 0; m < 24 * 60; m += 30) values.push(String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0'));
  if (current && /^\d{2}:\d{2}$/.test(current) && !values.includes(current)) values.push(current), values.sort();
  const hour12 = hour12For(getTimeFormat());
  return values.map((value) => ({ value, label: new Date(2023, 0, 1, Number(value.slice(0, 2)), Number(value.slice(3))).toLocaleTimeString(locale, { hour: hour12 === false ? '2-digit' : 'numeric', minute: '2-digit', hour12 }) }));
}

// Monday first, as Twist lists the week.
export const WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0];

export function dndDraft(dnd: DoNotDisturb | null | undefined): { daily: boolean; start: string; end: string; offDays: number[] } {
  return { daily: !!dnd?.daily, start: dnd?.daily?.start ?? '22:00', end: dnd?.daily?.end ?? '07:00', offDays: dnd?.offDays ?? [] };
}

export function dndFromDraft(d: { daily: boolean; start: string; end: string; offDays: number[] }): DoNotDisturb | null {
  const offDays = [...new Set(d.offDays)].sort();
  if (d.daily && d.start === d.end) return null;
  if (!d.daily && !offDays.length) return null;
  return { daily: d.daily ? { start: d.start, end: d.end } : null, offDays };
}

// 0 is Sunday. 1 January 2023 was a Sunday.
export const shortWeekday = (d: number) => new Intl.DateTimeFormat(intlLocale(), { weekday: 'short', timeZone: 'UTC' }).format(Date.UTC(2023, 0, 1 + d));

export function dndSummary(dnd: DoNotDisturb): string {
  const parts: string[] = [];
  if (dnd.daily) parts.push(t('lib.snooze.everyDayTo', { start: dnd.daily.start, end: dnd.daily.end }));
  if (dnd.offDays.length) parts.push(t('lib.snooze.daysOffSummary', { days: joinList([...dnd.offDays].sort().map(shortWeekday)) }));
  return joinList(parts);
}

export const snoozeUntilFor = (hours: number, nowSec: number): number => Math.floor(nowSec) + Math.round(hours * 3600);

export const isSnoozed = (until: number | null | undefined, nowSec: number): boolean => !!until && until > nowSec;

export function snoozedUntil(until: number): string {
  const d = new Date(until * 1000);
  const date = new Intl.DateTimeFormat(intlLocale(), { month: 'short', day: 'numeric' }).format(d);
  const time = new Intl.DateTimeFormat(intlLocale(), { hour: 'numeric', minute: '2-digit', hour12: hour12For(getTimeFormat()) }).format(d);
  return t('lib.snooze.snoozedUntilAt', { date, time });
}

export function toLocalInput(sec: number): string {
  const d = new Date(sec * 1000);
  const p = (n: number) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + 'T' + p(d.getHours()) + ':' + p(d.getMinutes());
}

export function fromLocalInput(value: string): number | null {
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}
