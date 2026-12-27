import type { Context } from 'hono';
import type { DB } from '../db/db.ts';
import { mayBeStale, type HistoryKind } from '../sync/twist/history-store.ts';
import { problem } from './problems.ts';
import type { HandlerContext } from './registry.ts';

type Ctx = Pick<HandlerContext<any, any, any>, 'c' | 'credential'>;

// The Twist-compatible API reads through these routes with positions it just looked up. The key is a symbol
// on the Hono env, which no HTTP request can set.
export const FRESH_POSITIONS = Symbol('fresh-positions');
const isFresh = (c: Context) => (c.env as { [FRESH_POSITIONS]?: boolean } | undefined)?.[FRESH_POSITIONS] === true;

type Target = { kind: HistoryKind; ws: number; id: number };

// A position saved before older posts were put in means another post now, and reading on from it would return
// that older history as if it were new. A bare number doesn't say when it was saved, so one that may be from
// before is refused, whoever sends it. Not for signed-in people's apps: they're told to reload when positions
// change, and show posts by position.
export function requireFreshPosition(ctx: Ctx, db: DB, t: Target, position: number | null | undefined, name: string): void {
  if (position === null || position === undefined || ctx.credential?.kind === 'session' || isFresh(ctx.c)) return;
  if (mayBeStale(db, t.ws, t.kind, t.id, position)) throw problem('conflict', { code: 'positions_changed', detail: positionsChanged(t.kind, name, position) });
}

export const positionsChanged = (kind: HistoryKind, name: string, position: number) =>
  `Older posts were added to this ${kind === 'message' ? 'conversation' : 'thread'}, so posts have new positions and ${name}=${position} may be from before. `
  + `Don't treat the posts after it as new: read the newest ones without ${name} and carry on from the last one's position.`;
