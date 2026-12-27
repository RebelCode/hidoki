import { holesBetween, mergeRanges, sizeOf, without, type Held, type Range } from '../../importers/twist/by-index.ts';
import { shortageOf, shortageText, type Unit } from '../../importers/twist/shortage.ts';
import { all, jsonParse, now, one, run, tx, type DB } from '../../db/db.ts';
import { SOURCE } from './store.ts';

// What is known about the Twist history of a conversation ('message') or thread ('comment') that was found
// short: the twist_history row. Which posts are missing isn't stored, it's worked out from the positions
// (import_id_map.remote_index) of the posts that are here, so a stopped read carries on where it was.
export type HistoryKind = 'message' | 'comment';

export type HistoryRow = {
  workspace_id: number;
  kind: HistoryKind;
  local_id: number;
  // open: still being read. waiting: Twist neither returned some posts nor showed they're gone, and is asked
  // again at next_at. done: everything Twist has is here.
  status: 'open' | 'waiting' | 'done';
  // Ranges of positions Twist showed it has no post for: they were deleted there.
  absent: string;
  // Ranges this read asked for without an answer that settles them.
  unsettled: string;
  // How many reads in a row ended without settling anything.
  tries: number;
  // Twist returned nothing before this position, though it counts posts there.
  withheld: number;
  missing: number;
  renumbered: number;
  // The positions that meant another post before this was renumbered: from here up to and including there.
  stale_from: number | null;
  stale_to: number | null;
  added: number;
  next_at: number;
  error: string | null;
};

export const POSTS = {
  message: { table: 'conversation_messages', parent: 'conversation_id', container: 'conversation', containers: 'conversations' },
  comment: { table: 'comments', parent: 'thread_id', container: 'thread', containers: 'threads' },
} as const;

export const historyRow = (db: DB, ws: number, kind: HistoryKind, localId: number) =>
  one<HistoryRow>(db, 'SELECT * FROM twist_history WHERE workspace_id = ? AND kind = ? AND local_id = ?', ws, kind, localId);

export const rangesOf = (json: string | undefined): Range[] => jsonParse<Range[]>(json ?? '[]', []);

// The positions before the newest imported post that have no post here and that Twist hasn't shown to be empty, oldest first.
export function holesIn(db: DB, ws: number, kind: HistoryKind, localId: number): Range[] {
  const { table, parent } = POSTS[kind];
  const gaps = all<{ i: number; prev: number }>(db,
    `SELECT i, prev FROM (SELECT m.remote_index AS i, lag(m.remote_index, 1, -1) OVER (ORDER BY m.remote_index) AS prev
       FROM ${table} x JOIN import_id_map m ON m.source = ? AND m.workspace_id = ? AND m.kind = ? AND m.local_id = x.id
       WHERE x.${parent} = ? AND m.remote_index >= 0) WHERE i - prev > 1 ORDER BY i`, SOURCE, ws, kind, localId);
  if (!gaps.length) return [];
  return without(gaps.map((g): Range => [g.prev + 1, g.i - 1]), rangesOf(historyRow(db, ws, kind, localId)?.absent));
}

// Lets the server answer others between two steps of something long.
export const breathe = () => new Promise<void>((resolve) => setImmediate(resolve));

const READ_STEP = 2000;

export type HeldPost = Held & { id: number };

// The imported posts here by their position in Twist, read a part at a time.
export async function heldPosts(db: DB, ws: number, kind: HistoryKind, localId: number): Promise<HeldPost[]> {
  const { table, parent } = POSTS[kind];
  const held: HeldPost[] = [];
  let after = -1;
  for (;;) {
    const rows = all<{ pos: number; id: number; deleted: number; i: number | null }>(db,
      `SELECT x.obj_index AS pos, x.id, x.deleted, m.remote_index AS i FROM ${table} x
       LEFT JOIN import_id_map m ON m.source = ? AND m.workspace_id = ? AND m.kind = ? AND m.local_id = x.id
       WHERE x.${parent} = ? AND x.obj_index > ? ORDER BY x.obj_index LIMIT ?`, SOURCE, ws, kind, localId, after, READ_STEP);
    for (const r of rows) if (r.i !== null && r.i >= 0) held.push({ i: r.i, id: r.id, live: !r.deleted });
    if (rows.length < READ_STEP) break;
    after = rows.at(-1)!.pos;
    await breathe();
  }
  return held.sort((a, b) => a.i - b.i);
}

export function openUnit(db: DB, ws: number, kind: HistoryKind, localId: number, missing: number): void {
  run(db,
    `INSERT INTO twist_history (workspace_id, kind, local_id, status, missing, updated_at) VALUES (?, ?, ?, 'open', ?, ?)
     ON CONFLICT (workspace_id, kind, local_id) DO UPDATE SET next_at = CASE status WHEN 'open' THEN next_at ELSE 0 END, status = 'open', missing = excluded.missing`,
    ws, kind, localId, missing, now());
}

// Whether the positions missing here make up for a reading that came up short by some posts: then it's
// known which ones they are, and nothing else was lost.
export function explains(db: DB, ws: number, kind: HistoryKind, localId: number, short: number): boolean {
  const row = historyRow(db, ws, kind, localId);
  return !!row && short <= sizeOf(holesIn(db, ws, kind, localId)) + sizeOf(rangesOf(row.absent));
}

// Notes a conversation or thread whose stored posts have a hole, so the next cycles read it. Whether it has one.
export function openIfShort(db: DB, ws: number, kind: HistoryKind, localId: number): boolean {
  return noteHoles(db, ws, kind, localId, holesIn(db, ws, kind, localId));
}

function noteHoles(db: DB, ws: number, kind: HistoryKind, localId: number, holes: Range[]): boolean {
  if (!holes.length) return false;
  const row = historyRow(db, ws, kind, localId);
  // Asked for already, and to be asked again when its time comes.
  if (row?.status === 'waiting' && !without(holes, rangesOf(row.unsettled)).length) return true;
  openUnit(db, ws, kind, localId, sizeOf(holes));
  return true;
}

// Looks through everything imported for holes: posts an earlier version left out. A conversation with no posts
// at all is read as well. What Twist didn't settle before is asked for again now, since an old Twist plan's
// posts may have come back. It goes a little at a time and writes through `apply`; a hole seen because posts
// moved meanwhile is gone when the read looks again.
export async function findShort(db: DB, ws: number, apply: <T>(fn: () => T) => T = (fn) => tx(db, fn)): Promise<number> {
  apply(() => run(db, "UPDATE twist_history SET next_at = 0 WHERE workspace_id = ? AND status = 'waiting'", ws));
  let found = 0;
  let sinceBreath = 0;
  for (const kind of ['message', 'comment'] as const) {
    const units = all<{ id: number }>(db, 'SELECT local_id AS id FROM import_id_map WHERE source = ? AND workspace_id = ? AND kind = ?', SOURCE, ws, POSTS[kind].container);
    await breathe();
    for (const { id } of units) {
      const held = await heldPosts(db, ws, kind, id);
      const holes = without(holesBetween(held), rangesOf(historyRow(db, ws, kind, id)?.absent));
      if (holes.length && apply(() => noteHoles(db, ws, kind, id, holes))) found++;
      if (!held.length && kind === 'message' && historyRow(db, ws, kind, id)?.status !== 'waiting') {
        apply(() => openUnit(db, ws, kind, id, 0));
        found++;
      }
      // Most are short, so it's not worth a pause after each.
      sinceBreath += held.length % READ_STEP + 50;
      if (sinceBreath < READ_STEP) continue;
      sinceBreath = 0;
      await breathe();
    }
  }
  apply(() => run(db, 'UPDATE twist_sync SET history_checked_at = ? WHERE workspace_id = ?', now(), ws));
  return found;
}

// How long until Twist is asked again for what it didn't settle: soon at first, then less and less often, down
// to once a week.
export const retryAfter = (tries: number) => Math.min(600 * 4 ** tries, 7 * 86400);

export type HistoryStatus = {
  // Older posts are still coming over.
  reading: boolean;
  // Posts Twist counts that aren't here, and the oldest day it returned if that's what they have in common.
  missing: number;
  since: number | null;
  text: string | null;
};

// For one person: their conversations. For the workspace: every conversation and thread.
export function historyStatus(db: DB, ws: number, userId?: number): HistoryStatus {
  const mine = userId === undefined ? '' : " AND h.kind = 'message' AND h.local_id IN (SELECT conversation_id FROM conversation_users WHERE user_id = ?)";
  const rows = all<HistoryRow>(db, `SELECT h.* FROM twist_history h WHERE h.workspace_id = ? AND h.status IN ('open', 'waiting')${mine}`,
    ws, ...(userId === undefined ? [] : [userId]));
  if (!rows.length) return { reading: false, missing: 0, since: null, text: null };
  const reading = rows.some((r) => r.status === 'open' && r.error === null);
  const units = rows.map((r): Unit => {
    const { table, parent, containers } = POSTS[r.kind];
    const first = one<{ at: number | null }>(db, `SELECT min(x.posted_at) AS at FROM ${table} x JOIN import_id_map m ON m.source = ? AND m.workspace_id = ? AND m.kind = ? AND m.local_id = x.id
      WHERE x.${parent} = ?`, SOURCE, ws, r.kind, r.local_id)?.at ?? null;
    const started = one<{ at: number }>(db, `SELECT ${r.kind === 'message' ? 'created_at' : 'posted_at'} AS at FROM ${containers} WHERE id = ?`, r.local_id)?.at;
    return {
      kind: r.kind === 'message' ? 'messages' : 'comments', missing: r.missing, startedAt: started, lastAt: started,
      rows: first === null ? [] : [{ obj_index: r.withheld, posted_ts: first }],
    };
  });
  // The oldest post here at all: an older one than a chat's first shows Twist didn't cut off by date.
  const oldest = one<{ at: number | null }>(db, userId === undefined
    ? `SELECT min(at) AS at FROM (SELECT min(posted_at) AS at FROM conversation_messages WHERE workspace_id = ?1 UNION ALL SELECT min(posted_at) FROM comments WHERE workspace_id = ?1)`
    : `SELECT min(x.posted_at) AS at FROM conversation_messages x JOIN conversation_users cu ON cu.conversation_id = x.conversation_id AND cu.user_id = ?2 WHERE x.workspace_id = ?1`,
    ws, ...(userId === undefined ? [] : [userId]))?.at ?? null;
  if (oldest !== null) units.push({ kind: 'messages', missing: 0, rows: [{ obj_index: 0, posted_ts: oldest }] });
  const shortage = shortageOf(units);
  if (reading) shortage.since = null;
  return { reading, missing: shortage.comments + shortage.messages, since: shortage.since, text: shortageText(shortage) };
}

// How often a conversation's or thread's posts changed position. A list cursor names a position, so one
// from before a change would skip posts: it's only good while this stays the same.
export function indexEpoch(db: DB, ws: number, kind: HistoryKind, localId: number): { epoch?: number } {
  const n = historyRow(db, ws, kind, localId)?.renumbered ?? 0;
  return n ? { epoch: n } : {};
}

// Whether a position someone saved may be from before a renumbering, when it meant another post. Positions
// above the ones that moved, like that of the newest post since, are never in doubt.
export function mayBeStale(db: DB, ws: number, kind: HistoryKind, localId: number, position: number): boolean {
  const row = historyRow(db, ws, kind, localId);
  return !!row && row.stale_to !== null && position >= row.stale_from! && position <= row.stale_to;
}
