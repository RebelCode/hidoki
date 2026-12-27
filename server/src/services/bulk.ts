import type { Target } from '../api/boundary.ts';

// Bulk state changes (mark all read or done) run in chunks, each its own short write transaction
// through the boundary, and yield to the event loop between them, so a large inbox never holds
// HTTP and WebSocket handling for the whole run. Each chunk is a committed mutation of its own, so
// it gets its own audit row and its events carry the actor.
export const BULK_CHUNK = 500;

const yieldToLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

// select returns rows after the given id, in id order, at most limit of them; apply writes one
// chunk; finish runs once, inside the last chunk's transaction (the coalesced notifications).
// Returns how many rows were changed.
export async function inChunks<R extends { id: number }>(
  ctx: { mutate<T>(target: Target, fn: () => T): T },
  target: Target,
  select: (afterId: number, limit: number) => R[],
  apply: (rows: R[]) => void,
  finish: () => void,
): Promise<number> {
  let after = 0;
  let count = 0;
  for (;;) {
    const last = ctx.mutate(target, () => {
      const rows = select(after, BULK_CHUNK);
      if (rows.length) {
        apply(rows);
        after = rows.at(-1)!.id;
        count += rows.length;
      }
      const end = rows.length < BULK_CHUNK;
      if (end) finish();
      return end;
    });
    if (last) return count;
    await yieldToLoop();
  }
}
