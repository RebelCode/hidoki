type Row = Record<string, any>;

export type Range = [from: number, to: number];

type Get = <T>(path: string, params: Record<string, string | number | boolean | undefined>) => Promise<T>;

const POSTS = { message: ['conversation_messages/get', 'conversation_id'], comment: ['comments/get', 'thread_id'] } as const;

// A range holding more posts than this comes back with only the newest of them.
const LIMIT = 500;
// How many posts on each side of a hole are asked for when the nearest ones don't come back.
const NEIGHBOURS = 10;

// Reads the posts of one Twist conversation or thread from one position to another, oldest first. Positions
// are Twist's obj_index, so unlike paging by time this can't be stopped by many posts in one second.
export async function readByIndex(get: Get, kind: keyof typeof POSTS, parentId: number, [from, to]: Range): Promise<Row[]> {
  const [path, parent] = POSTS[kind];
  const rows = await get<Row[]>(path, { [parent]: parentId, from_obj_index: from, to_obj_index: to, limit: LIMIT });
  if (rows.some((r) => !Number.isInteger(r.obj_index) || r.obj_index < from || r.obj_index > to)) {
    throw new Error('Twist did not return the positions asked for (' + path + ')');
  }
  return rows.sort((a, b) => a.obj_index - b.obj_index);
}

// The positions one answer proves have no post: those between two posts it returned. An answer may be empty
// or cut short, so it proves nothing about what lies before its first post or after its last.
export function absentIn(rows: Row[]): Range[] {
  const out: Range[] = [];
  for (let n = 1; n < rows.length; n++) {
    const [from, to] = [rows[n - 1]!.obj_index + 1, rows[n]!.obj_index - 1];
    if (from <= to) out.push([from, to]);
  }
  return out;
}

export type Held = { i: number; live: boolean };

// Where a hole's place is in a list of posts sorted by position: the first one after it.
export function afterHole(held: Held[], hole: Range): number {
  let [lo, hi] = [0, held.length];
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (held[mid]!.i > hole[1]) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

// The ranges to ask for the newest of these holes (oldest first), one after the other until one brings
// something. Twist returns a deleted message as a deleted row, but in case it leaves some out, only posts that
// aren't deleted here count as neighbours. Each range reaches from a post that's here above the hole to one below it, so its answer shows whether
// it's whole. The first takes in the holes below that fit, up to a page; a longer hole starts at its upper end.
// The second asks for a long hole at once, which is how a deleted stretch longer than a page is proved. The
// others take in more posts on both sides, since the nearest ones may be deleted in Twist by now: first a few,
// then as many as fit on a page. When none of them settles a hole, it's reported and asked for again later.
export function rangesFor(held: Held[], holes: Range[]): Range[] {
  const hole = holes.at(-1)!;
  const neighbours = (from: number, step: 1 | -1, count: number) => {
    const out: number[] = [];
    for (let n = from; n >= 0 && n < held.length && out.length < count; n += step) if (held[n]!.live) out.push(held[n]!.i);
    return out;
  };
  const at = afterHole(held, hole);
  const above = neighbours(at, 1, NEIGHBOURS);
  const below = neighbours(at - 1, -1, NEIGHBOURS).filter((i) => i < hole[0]);
  const [low, high] = [below[0] ?? 0, above[0] ?? hole[1]];
  const page = high - LIMIT + 1;
  let from = Math.max(low, page);
  for (let n = holes.length - 2; n >= 0 && from > page; n--) {
    const next = neighbours(afterHole(held, holes[n]!) - 1, -1, 1)[0];
    if (next === undefined || next < page) break;
    from = next;
  }
  const few: Range = [below.at(-1) ?? 0, above.at(-1) ?? hole[1]];
  const ranges: Range[] = [[from, high], [low, high], few];
  const spare = LIMIT - (few[1] - few[0] + 1);
  if (spare > 1) ranges.push([Math.max(0, few[0] - (spare >> 1)), Math.min(held.at(-1)!.i, few[1] + (spare >> 1))]);
  return ranges.filter(([a, b], n) => !ranges.slice(0, n).some(([c, d]) => c <= a && d >= b && (n > 1 || c === a)));
}

export const mergeRanges = (ranges: Range[]): Range[] => {
  const out: Range[] = [];
  for (const [from, to] of [...ranges].sort((a, b) => a[0] - b[0])) {
    const last = out.at(-1);
    if (last && from <= last[1] + 1) last[1] = Math.max(last[1], to);
    else out.push([from, to]);
  }
  return out;
};

// What's left of some ranges without the known ones. Both are sorted and don't overlap themselves.
export function without(ranges: Range[], known: Range[]): Range[] {
  const out: Range[] = [];
  let k = 0;
  for (const [a, b] of ranges) {
    while (k < known.length && known[k]![1] < a) k++;
    let from = a;
    for (let j = k; j < known.length && known[j]![0] <= b; j++) {
      if (known[j]![0] > from) out.push([from, known[j]![0] - 1]);
      from = Math.max(from, known[j]![1] + 1);
    }
    if (from <= b) out.push([from, b]);
  }
  return out;
}

// The positions before the last of these posts, sorted by position, that none of them has.
export function holesBetween(held: { i: number }[]): Range[] {
  const out: Range[] = [];
  let next = 0;
  for (const { i } of held) {
    if (i > next) out.push([next, i - 1]);
    next = Math.max(next, i + 1);
  }
  return out;
}

export const sizeOf = (ranges: Range[]) => ranges.reduce((n, [from, to]) => n + to - from + 1, 0);
