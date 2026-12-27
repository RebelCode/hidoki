import { all, one, type DB } from '../db/db.ts';

// People the viewer has blocked. Their posts are hidden from the viewer and nobody else.
export function blockedBy(db: DB, viewerId: number | null | undefined): Set<number> {
  if (viewerId == null) return new Set();
  return new Set(all<{ blocked_id: number }>(db, 'SELECT blocked_id FROM user_blocks WHERE blocker_id = ?', viewerId).map((r) => r.blocked_id));
}

export function hasBlocked(db: DB, blockerId: number, userId: number): boolean {
  return !!one(db, 'SELECT 1 FROM user_blocks WHERE blocker_id = ? AND blocked_id = ?', blockerId, userId);
}

// Of these people, the ones who have blocked the author.
export function blockers(db: DB, authorId: number, among: number[]): Set<number> {
  if (among.length === 0) return new Set();
  return new Set(all<{ blocker_id: number }>(db,
    'SELECT blocker_id FROM user_blocks WHERE blocked_id = ? AND blocker_id IN (SELECT value FROM json_each(?))',
    authorId, JSON.stringify(among)).map((r) => r.blocker_id));
}

// Live events that carry a post's content. Someone who blocked the author doesn't get them.
export const POST_EVENT_TYPES = new Set(['thread.created', 'thread.updated', 'comment.created', 'comment.updated', 'message.created', 'message.updated']);

// SQL for "this row's creator isn't someone the viewer (bound parameter) blocked".
export const NOT_BLOCKED_SQL = (creator: string) =>
  `(${creator} IS NULL OR ${creator} NOT IN (SELECT blocked_id FROM user_blocks WHERE blocker_id = ?))`;

// A post by someone the viewer blocked keeps its place and author (so counts and ordering hold) and loses its content.
export function stripPost<T extends Record<string, unknown>>(json: T) {
  const { parts: _parts, ...rest } = json;
  return { ...rest, content: '', attachments: [] as unknown[], reactions: {} as Record<string, number[]>, ...('linkPreview' in json ? { linkPreview: null } : {}), blocked: true as const };
}

export const DROP = Symbol('drop');

// An event's payload as someone who has blocked people may see it: posts by a blocked person are dropped, except a
// thread.updated for their thread, which keeps its place with the content stripped; and a snippet that quotes
// a blocked person's latest comment is blanked.
export function blockView(db: DB, viewerId: number, type: string, data: unknown): unknown {
  if (!POST_EVENT_TYPES.has(type) || !data || typeof data !== 'object') return data;
  const blocked = blockedBy(db, viewerId);
  if (blocked.size === 0) return data;
  const d = data as { creator?: unknown; snippetCreator?: unknown };
  if (typeof d.creator === 'number' && blocked.has(d.creator)) {
    if (type !== 'thread.updated') return DROP;
    return { ...stripPost(d as Record<string, unknown>), title: '', snippet: '', snippetAttachments: [], snippetReactions: {} };
  }
  if (typeof d.snippetCreator === 'number' && blocked.has(d.snippetCreator)) return { ...d, snippet: '', snippetAttachments: [], snippetReactions: {} };
  return data;
}
