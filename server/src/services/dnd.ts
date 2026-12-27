import { z } from 'zod';
import { jsonParse } from '../db/db.ts';

const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:MM, 24-hour');

export const dndSchema = z.object({
  daily: z.object({ start: clock, end: clock }).refine((d) => d.start !== d.end, 'Start and end must differ').nullable(),
  offDays: z.array(z.number().int().min(0).max(6)).max(7).transform((days) => [...new Set(days)].sort()),
}).refine((d) => d.daily || d.offDays.length, 'Set a daily window or at least one day off');

export type Dnd = z.output<typeof dndSchema>;

export const parseDnd = (raw: string | null): Dnd | null => (raw ? jsonParse<Dnd | null>(raw, null) : null);

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function localClock(timezone: string, at: Date): { day: number; minutes: number } {
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat('en-US', { timeZone: timezone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(at);
  } catch {
    parts = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(at);
  }
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return { day: DAYS.indexOf(get('weekday')), minutes: Number(get('hour')) * 60 + Number(get('minute')) };
}

const toMinutes = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3));

// A window whose end is before its start runs overnight (22:00-07:00).
export function inDnd(dnd: Dnd, timezone: string, at: Date = new Date()): boolean {
  const { day, minutes } = localClock(timezone, at);
  if (dnd.offDays.includes(day)) return true;
  if (!dnd.daily) return false;
  const start = toMinutes(dnd.daily.start);
  const end = toMinutes(dnd.daily.end);
  return start < end ? minutes >= start && minutes < end : minutes >= start || minutes < end;
}
