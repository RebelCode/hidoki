import { getDateFormat, getTimeFormat, hour12For, type DateFormat } from './prefs.ts';
import { formatNumber, intlLocale, t } from '../i18n/index.ts';

const DAY = 86400;

function startOfDay(d: Date): number {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() / 1000;
}

const pad = (n: number) => String(n).padStart(2, '0');

// The one place an absolute date becomes text: the person's Date format preference, with a two-digit year in lists and four digits elsewhere.
export function formatDay(at: number | Date, opts: { shortYear?: boolean; format?: DateFormat } = {}): string {
  const d = at instanceof Date ? at : new Date(at * 1000);
  const f = opts.format ?? getDateFormat();
  const year = opts.shortYear ? pad(d.getFullYear() % 100) : String(d.getFullYear());
  const parts = { dd: pad(d.getDate()), mm: pad(d.getMonth() + 1), yyyy: year };
  const sep = f.replace(/[a-z]/g, '')[0]!;
  return f.split(sep).map((p) => parts[p as keyof typeof parts]).join(sep);
}

// Parses what formatDay writes (four-digit year) back to YYYY-MM-DD, or null when it isn't a real date.
export function parseDay(text: string, format: DateFormat = getDateFormat()): string | null {
  const sep = format.replace(/[a-z]/g, '')[0]!;
  const bits = text.trim().split(sep);
  const order = format.split(sep);
  if (bits.length !== 3 || bits.some((b) => !/^\d+$/.test(b))) return null;
  const v: Record<string, number> = {};
  order.forEach((k, i) => { v[k] = Number(bits[i]); });
  const { dd, mm, yyyy } = v as { dd: number; mm: number; yyyy: number };
  if (String(bits[order.indexOf('yyyy')]).length !== 4) return null;
  const d = new Date(yyyy, mm - 1, dd);
  if (d.getFullYear() !== yyyy || d.getMonth() !== mm - 1 || d.getDate() !== dd) return null;
  return yyyy + '-' + pad(mm) + '-' + pad(dd);
}

// Twist's timeAgo (Reactist): under a minute "<1m", then minutes, hours, "1d", and from two days the short date with a two-digit year.
export function relativeTime(at: number, now: number = Date.now() / 1000, _locale: string = intlLocale()): string {
  const diff = now - at;
  const days = Math.floor(diff / DAY);
  if (days > 1) return formatDay(at, { shortYear: true });
  if (days === 1) return t('lib.time.daysAgo', { count: 1 });
  if (diff >= 3600) return t('lib.time.hoursAgo', { count: Math.floor(diff / 3600) });
  if (diff >= 60) return t('lib.time.minutesAgo', { count: Math.floor(diff / 60) });
  return t('lib.time.now');
}

export function dayKey(at: number): string {
  const d = new Date(at * 1000);
  return d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate();
}

export function dayLabel(at: number, now: number = Date.now() / 1000, locale: string = intlLocale()): string {
  const today = startOfDay(new Date(now * 1000));
  if (at >= today) return t('lib.time.today');
  if (at >= today - DAY) return t('lib.time.yesterday');
  const d = new Date(at * 1000);
  const sameYear = d.getFullYear() === new Date(now * 1000).getFullYear();
  return d.toLocaleDateString(locale, sameYear
    ? { weekday: 'long', day: 'numeric', month: 'long' }
    : { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
}

// Building a formatter is the slow part of toLocaleTimeString, and every post and list row shows a
// time in its tooltip, so formatters are kept. A formatter keeps the time zone it was made in, so the
// key carries the current zone's winter and summer offsets, and a laptop that changes zone gets a fresh one.
const clockFormats = new Map<string, Intl.DateTimeFormat>();

export function clockTime(at: number, locale: string = intlLocale()): string {
  const d = new Date(at * 1000);
  const hour12 = hour12For(getTimeFormat());
  const key = locale + '|' + hour12 + '|' + new Date(2000, 0, 1).getTimezoneOffset() + '|' + new Date(2000, 6, 1).getTimezoneOffset();
  let format = clockFormats.get(key);
  if (!format) clockFormats.set(key, (format = new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit', hour12 })));
  return format.format(d);
}

export function fullDate(at: number, locale: string = intlLocale()): string {
  return formatDay(at) + ', ' + clockTime(at, locale);
}

export function withDaySeparators<T extends { postedAt: number }>(items: T[]): ({ kind: 'day'; key: string; at: number } | { kind: 'item'; item: T })[] {
  const out: ({ kind: 'day'; key: string; at: number } | { kind: 'item'; item: T })[] = [];
  let last = '';
  for (const item of items) {
    const k = dayKey(item.postedAt);
    if (k !== last) {
      out.push({ kind: 'day', key: k, at: item.postedAt });
      last = k;
    }
    out.push({ kind: 'item', item });
  }
  return out;
}

export function formatBytes(n: number): string {
  if (n < 1024) return t('lib.time.bytes', { n });
  const digits = (d: number) => ({ minimumFractionDigits: d, maximumFractionDigits: d });
  if (n < 1024 * 1024) return t('lib.time.kilobytes', { n: formatNumber(n / 1024, digits(n < 10240 ? 1 : 0)) });
  return t('lib.time.megabytes', { n: formatNumber(n / 1024 / 1024, digits(1)) });
}
