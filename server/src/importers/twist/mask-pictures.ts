import { createHash } from 'node:crypto';
import { all, jsonParse, now, one, run, tx, type DB } from '../../db/db.ts';
import type { FileRow } from '../../db/rows.ts';
import { POSTER_PICTURE } from '../../services/avatar-variant.ts';
import { getFile } from '../../services/files.ts';
import { avatarFileUrl } from '../../services/serialize.ts';

// An integration's post from Twist carries the name and picture it posted under (its mask). The picture
// is on files.twist.com, which only serves it to a request from a twist.com page, so the server keeps a
// copy and the mask points at that. There's one copy per picture and workspace, linked to each post that
// shows it (file_refs): whoever can read one of those posts can load it, and it goes when the last one does.
// Only posts that came from Twist are touched. A mask can only point at a file with an id made here, from
// the picture's own URL, so it never opens another file.

export type PostKind = 'thread' | 'comment' | 'message';
type Mask = { name: string; avatarUrl: string | null };

const TABLES: Record<PostKind, string> = { thread: 'threads', comment: 'comments', message: 'conversation_messages' };
const KINDS = Object.keys(TABLES) as PostKind[];
const HOST = 'https://files.twist.com/';
const onTwist = (url: unknown): url is string => typeof url === 'string' && url.startsWith(HOST);

const fromTwist = (kind: PostKind) => `EXISTS (SELECT 1 FROM import_id_map m WHERE m.source = 'twist' AND m.kind = '${kind}' AND m.local_id = p.id
  AND m.workspace_id = p.workspace_id AND coalesce(m.origin, 'twist') = 'twist')`;

// A picture the copier gave up on is tried again when a new post shows it this long after.
export const TRY_AGAIN_AFTER = 7 * 86400;

export const maskPictureId = (workspaceId: number, url: string) =>
  POSTER_PICTURE + createHash('sha256').update(workspaceId + ' ' + url).digest('hex').slice(0, 34);

// The mask as it's stored here: with the copy of its picture when there is one.
export function withStoredPicture<T extends Mask>(db: DB, workspaceId: number, mask: T): T {
  if (!onTwist(mask.avatarUrl)) return mask;
  const f = getFile(db, maskPictureId(workspaceId, mask.avatarUrl));
  return f ? { ...mask, avatarUrl: avatarFileUrl(f.id) } : mask;
}

const link = (db: DB, fileId: string, kind: PostKind, id: number) =>
  run(db, 'INSERT OR IGNORE INTO file_refs (file_id, target_type, target_id, created_at) VALUES (?, ?, ?, ?)', fileId, kind, id, now());

// For a post just written from Twist, in the same transaction and after its import_id_map row: links it to
// the copy its mask shows, or queues the picture.
export function keepMaskPicture(db: DB, workspaceId: number, kind: PostKind, id: number): void {
  const row = one<{ mask: string; deleted: number }>(db,
    `SELECT p.mask, p.deleted FROM ${TABLES[kind]} p WHERE p.id = ? AND p.workspace_id = ? AND p.mask IS NOT NULL AND ${fromTwist(kind)}`, id, workspaceId);
  const url = row && jsonParse<Mask | null>(row.mask, null)?.avatarUrl;
  if (!url) return;
  if (!onTwist(url)) {
    const fileId = new RegExp(`/files/(${POSTER_PICTURE}[0-9a-f]{34})/`).exec(url)?.[1];
    if (fileId && url === avatarFileUrl(fileId) && getFile(db, fileId)?.workspace_id === workspaceId) link(db, fileId, kind, id);
    return;
  }
  if (row.deleted) return;
  const t = now();
  run(db,
    `INSERT INTO twist_mask_pictures (workspace_id, url, next_at, created_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (workspace_id, url) DO UPDATE SET attempts = 0, next_at = excluded.next_at, last_error = NULL, gave_up_at = NULL WHERE gave_up_at < ?`,
    workspaceId, url, t, t, t - TRY_AGAIN_AFTER);
}

export type MaskedPost = { kind: PostKind; local_id: number; posted_at: number };

const showing = (db: DB, workspaceId: number, url: string, limit: number) => all<MaskedPost>(db,
  `SELECT * FROM (${KINDS.map((kind) => `SELECT '${kind}' AS kind, p.id AS local_id, p.posted_at FROM ${TABLES[kind]} p
    WHERE p.workspace_id = ?1 AND p.deleted = 0 AND p.mask IS NOT NULL
      AND CASE WHEN json_valid(p.mask) THEN json_extract(p.mask, '$.avatarUrl') END = ?2 AND ${fromTwist(kind)}`).join(' UNION ALL ')}) LIMIT ?3`,
  workspaceId, url, limit);

// True, and the picture is off the queue, when no post shows its Twist URL. In one transaction, so a post
// written by another process is either seen here or queues the picture again.
export function pictureSettled(db: DB, workspaceId: number, url: string): boolean {
  return tx(db, () => {
    if (showing(db, workspaceId, url, 1).length) return false;
    run(db, 'DELETE FROM twist_mask_pictures WHERE workspace_id = ? AND url = ?', workspaceId, url);
    return true;
  });
}

// The pictures these posts show that are queued or given up on, to pass to pictureSettled once the posts are gone.
export const queuedPictures = (db: DB, kind: PostKind, ids: number[]) => all<{ workspace_id: number; url: string }>(db,
  `SELECT DISTINCT q.workspace_id, q.url FROM ${TABLES[kind]} p JOIN twist_mask_pictures q ON q.workspace_id = p.workspace_id
     AND q.url = CASE WHEN json_valid(p.mask) THEN json_extract(p.mask, '$.avatarUrl') END
   WHERE p.id IN (SELECT value FROM json_each(?))`, JSON.stringify(ids));

// Points some of the posts that show this picture at its copy and returns them. The sync's baselines don't
// cover the mask, so the sync doesn't take this for an edit made here.
export function showStoredPicture(db: DB, workspaceId: number, url: string, file: FileRow, batch = 100): MaskedPost[] {
  return tx(db, () => {
    const posts = showing(db, workspaceId, url, batch);
    for (const p of posts) {
      run(db, `UPDATE ${TABLES[p.kind]} SET mask = json_set(mask, '$.avatarUrl', ?) WHERE id = ?`, avatarFileUrl(file.id), p.local_id);
      link(db, file.id, p.kind, p.local_id);
    }
    return posts;
  });
}
