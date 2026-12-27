import type { SavedItem, SavedState } from '../api/types.ts';
import { deviceZone, endOfDayIn } from './laterTimes.ts';

// Saved as a Later list: In progress splits into "Due this week" (due by the end of the 7th day
// from today, overdue first, soonest first) and "Later" (no due date or due after that, most
// recently saved first). Completed lists the most recently completed first.

export interface SavedGroups {
  dueThisWeek: SavedItem[];
  later: SavedItem[];
}

const tie = (a: SavedItem, b: SavedItem) => a.targetType.localeCompare(b.targetType) || a.targetId - b.targetId;

export function groupInProgress(items: SavedItem[], now: number, zone = deviceZone()): SavedGroups {
  const weekEnd = endOfDayIn(7, now, zone);
  const open = items.filter((i) => i.state === 'open');
  const dueThisWeek = open.filter((i) => i.dueAt != null && i.dueAt <= weekEnd).sort((a, b) => a.dueAt! - b.dueAt! || tie(a, b));
  const later = open.filter((i) => i.dueAt == null || i.dueAt > weekEnd).sort((a, b) => b.savedAt - a.savedAt || tie(a, b));
  return { dueThisWeek, later };
}

export function completedList(items: SavedItem[]): SavedItem[] {
  return items.filter((i) => i.state === 'completed').sort((a, b) => (b.completedAt ?? 0) - (a.completedAt ?? 0) || tie(a, b));
}

export const itemsIn = (items: Record<string, SavedItem>, state: SavedState) => Object.values(items).filter((i) => i.state === state);
