import { now } from '../db/db.ts';
import { eraseClock, eraseDeleted, ERASE_LIMITS } from './erase-deleted.ts';

type Deps = Parameters<typeof eraseDeleted>[0];

// Lets days pass the way they do on a running server: a run every day that erases nothing, then one
// with these limits. Returns what the last one erased.
export async function passDays(deps: Deps, days: number, limits = ERASE_LIMITS) {
  const last = eraseClock(deps.db, now()).last;
  const from = last?.at ?? now();
  const up = (d: number) => (last?.up ?? 1000) + d * 86400;
  for (let d = 0; d <= days; d++) await eraseDeleted(deps, from + d * 86400, { ...ERASE_LIMITS, posts: 0, files: 0 }, up(d));
  return eraseDeleted(deps, from + days * 86400, limits, up(days));
}
