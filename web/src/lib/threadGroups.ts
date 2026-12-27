import type { Id, Thread } from '../api/types.ts';
import { getLocale, type Locale } from '../i18n/index.ts';
import { groupText } from '../views/channelText.ts';

// Twist's named sections; anything older than this year is grouped under the year number.
export type GroupKey = keyof typeof groupText | `${number}`;

export interface ThreadGroup {
  key: GroupKey;
  label: string;
  ids: Id[];
}

const DAY = 86_400_000;

// Twist groups by moment's startOf('week') for the UI language: Sunday for en, ja and pt-BR, Monday elsewhere.
const SUNDAY_START: ReadonlySet<Locale> = new Set<Locale>(['en', 'ja', 'pt-BR']);

type DateKey = Exclude<GroupKey, 'priority' | 'pinned'>;

// The same cut-offs and checks, in the same order, as Twist's grouped thread list.
function bucket(updatedAtSec: number, now: number, weekStartsOn: 0 | 1): DateKey {
  const at = updatedAtSec * 1000;
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const weekStart = new Date(today);
  weekStart.setDate(today.getDate() - ((today.getDay() - weekStartsOn + 7) % 7));
  const lastWeekStart = new Date(weekStart);
  lastWeekStart.setDate(weekStart.getDate() - 7);
  const monthStart = new Date(today.getFullYear(), today.getMonth(), 1).getTime();
  const yearStart = new Date(today.getFullYear(), 0, 1).getTime();
  if (at >= now - DAY) return 'latest';
  if (at >= lastWeekStart.getTime() && at < weekStart.getTime()) return 'lastWeek';
  if (at >= weekStart.getTime()) return 'thisWeek';
  if (at >= monthStart) return 'thisMonth';
  if (at >= yearStart) return 'thisYear';
  return `${new Date(at).getFullYear()}`;
}

export interface GroupOptions {
  now?: number;
  locale?: Locale;
  priority?: (t: Thread) => boolean;
  pinned?: boolean;
}

const NAMED: GroupKey[] = ['priority', 'pinned', 'latest', 'thisWeek', 'lastWeek', 'thisMonth', 'thisYear'];

export function groupThreads(ids: Id[], threads: Record<Id, Thread>, opts: GroupOptions = {}): ThreadGroup[] {
  const now = opts.now ?? Date.now();
  const weekStartsOn = SUNDAY_START.has(opts.locale ?? getLocale()) ? 0 : 1;
  const buckets = new Map<GroupKey, Id[]>();
  for (const id of ids) {
    const t = threads[id];
    if (!t) continue;
    const key: GroupKey = opts.priority?.(t) ? 'priority' : opts.pinned && t.pinned ? 'pinned' : bucket(t.lastUpdatedAt, now, weekStartsOn);
    const list = buckets.get(key);
    if (list) list.push(id);
    else buckets.set(key, [id]);
  }
  const years = [...buckets.keys()].filter((k) => !NAMED.includes(k)).sort((a, b) => Number(b) - Number(a));
  return [...NAMED, ...years]
    .filter((k) => buckets.has(k))
    .map((key) => ({ key, label: key in groupText ? groupText[key as keyof typeof groupText] : key, ids: buckets.get(key)! }));
}

export type InboxTab = 'active' | 'done' | 'mentions' | 'favorites';

export function greetingKey(hour: number): 'Morning' | 'Day' | 'Evening' {
  if (hour >= 5 && hour < 12) return 'Morning';
  if (hour >= 12 && hour < 17) return 'Day';
  return 'Evening';
}
