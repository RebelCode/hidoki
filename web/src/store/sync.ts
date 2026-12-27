import type { Id } from '../api/types.ts';

export interface Touch {
  seq: number;
  deleted: boolean;
}

export type TouchedSince = (id: Id) => Touch | undefined;

interface Indexed {
  id: Id;
  objIndex: number;
  lastEditedAt?: number | null;
}

export function newer<T extends { lastEditedAt?: number | null }>(current: T, incoming: T): boolean {
  return (current.lastEditedAt ?? 0) > (incoming.lastEditedAt ?? 0);
}

export function reconcileWindow<T extends Indexed>(
  current: T[],
  snapshot: T[],
  lo: number,
  hi: number,
  touched: TouchedSince,
  keep: { min: number; max: number } = { min: -Infinity, max: Infinity },
): T[] {
  const out = new Map<Id, T>();
  const kept = (i: number) => i >= keep.min && i <= keep.max;
  for (const x of current) {
    if (x.id < 0) {
      out.set(x.id, x);
      continue;
    }
    if (!kept(x.objIndex)) continue;
    const t = touched(x.id);
    if (x.objIndex < lo || x.objIndex > hi || (t && !t.deleted) || (t?.deleted && (x as { deleted?: boolean }).deleted)) out.set(x.id, x);
  }
  for (const y of snapshot) {
    const t = touched(y.id);
    if (t?.deleted || !kept(y.objIndex)) continue;
    const have = out.get(y.id);
    if (have && (t || newer(have, y))) continue;
    out.set(y.id, y);
  }
  return [...out.values()].sort((a, b) => a.objIndex - b.objIndex);
}

export function reconcileIds(snapshot: Id[], current: Id[], touched: TouchedSince): Id[] {
  const keep = snapshot.filter((id) => !touched(id));
  const fromEvents = current.filter((id) => {
    const t = touched(id);
    return t && !t.deleted;
  });
  return [...new Set([...keep, ...fromEvents])];
}
