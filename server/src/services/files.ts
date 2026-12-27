import { createHash, randomBytes } from 'node:crypto';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Config } from '../config.ts';
import { all, now, one, run, tx, type DB } from '../db/db.ts';
import type { FileRow } from '../db/rows.ts';
import { badRequest, HttpError } from '../errors.ts';
import { canSeeConversation, canSeeThread, workspaceRole } from '../permissions.ts';
import type { UploadBudget, UploadedFile } from '../upload.ts';
import { imageInfo, type ImageInfo } from './images.ts';

export function safeFileName(name: string): string {
  const base = name.replace(/[\\/]/g, '_').replace(/[\x00-\x1f\x7f]/g, '').trim();
  return (base && !/^\.+$/.test(base) ? base : 'file').slice(0, 200);
}

// Lowercase only: ids become directory and file names, and a case-insensitive filesystem treats 'Ab' and 'aB' as one.
export const newFileId = () => randomBytes(18).toString('hex');

export function fileRelPath(workspaceId: number | null, id: string): string {
  return path.posix.join('files', workspaceId === null ? 'users' : String(workspaceId), id.slice(0, 2), id);
}

export function getFile(db: DB, id: string): FileRow | undefined {
  return one<FileRow>(db, 'SELECT * FROM files WHERE id = ?', id);
}

// For work that looks a file up now and links it to a post later, outside one transaction (imports,
// file copies): starts the file's wait again, so the erase job, in this process or another, can't
// remove it in between.
export function claimFile(db: DB, id: string): FileRow | undefined {
  run(db, 'UPDATE files SET unlinked_at = ?, erase_from = NULL WHERE id = ?', now(), id);
  return getFile(db, id);
}

export function filePath(config: Config, f: FileRow): string {
  return path.join(config.dataDir, f.path);
}

type FileInput = { workspaceId: number | null; uploader: number; fileName: string; mime: string };

export const MAGIC: Record<string, (b: Buffer) => boolean> = {
  'image/png': (b) => b.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')),
  'image/jpeg': (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  'image/gif': (b) => b.toString('latin1', 0, 4) === 'GIF8',
  'image/webp': (b) => b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP',
};

// Image types the server can serve inline come from the bytes: a declared one whose bytes don't
// carry its signature (HTML sent as image/png) is stored as octet-stream. Imports use this too.
export function storedMime(declared: string, img: ImageInfo | null, head: Buffer): string {
  if (img) return img.mime;
  const d = declared.split(';')[0]!.trim().toLowerCase();
  if (!/^[\w.+-]+\/[\w.+-]+$/.test(d)) return 'application/octet-stream';
  const magic = MAGIC[d];
  return !magic || magic(head) ? d : 'application/octet-stream';
}

function insertFile(db: DB, input: FileInput, id: string, rel: string, size: number, sha256: string, head: Buffer): FileRow {
  const img = imageInfo(head);
  const mime = storedMime(input.mime, img, head);
  const row: FileRow = {
    id,
    workspace_id: input.workspaceId,
    uploader: input.uploader,
    file_name: safeFileName(input.fileName),
    mime,
    size,
    sha256,
    width: img?.width ?? null,
    height: img?.height ?? null,
    created_at: now(),
    path: rel,
  };
  run(db,
    `INSERT INTO files (id, workspace_id, uploader, file_name, mime, size, sha256, width, height, created_at, path)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    row.id, row.workspace_id, row.uploader, row.file_name, row.mime, row.size, row.sha256, row.width, row.height,
    row.created_at, row.path);
  return row;
}

export function checkQuota(db: DB, quotaBytes: number | null, workspaceId: number | null, size: number): void {
  if (quotaBytes === null || workspaceId === null) return;
  const used = one<{ n: number }>(db, 'SELECT coalesce(sum(size), 0) AS n FROM files WHERE workspace_id = ?', workspaceId)!.n;
  if (used + size > quotaBytes) throw new HttpError(413, 'quota_exceeded', 'This workspace has used all of its file storage');
}

const reserved = new WeakMap<DB, Map<number, number>>();

export function quotaBudget(db: DB, quotaBytes: number | null, ws: number): UploadBudget | null {
  if (quotaBytes === null) return null;
  let held = reserved.get(db);
  if (!held) reserved.set(db, (held = new Map()));
  const map = held;
  const limit = quotaBytes - one<{ n: number }>(db, 'SELECT coalesce(sum(size), 0) AS n FROM files WHERE workspace_id = ?', ws)!.n - (map.get(ws) ?? 0);
  let mine = 0;
  const hold = (bytes: number) => {
    const left = (map.get(ws) ?? 0) + bytes - mine;
    if (left > 0) map.set(ws, left);
    else map.delete(ws);
    mine = bytes;
  };
  return { check: (bytes) => (hold(bytes), bytes <= limit), release: () => hold(0) };
}

type Write = <T>(fn: () => T) => T;

async function record(db: DB, config: Config, abs: string, insert: () => FileRow, workspaceId: number | null, size: number, write?: Write): Promise<FileRow> {
  try {
    return (write ?? ((fn) => tx(db, fn)))(() => {
      checkQuota(db, config.workspaceQuotaBytes, workspaceId, size);
      return insert();
    });
  } catch (err) {
    await rm(abs, { force: true });
    throw err;
  }
}

export async function storeFile(db: DB, config: Config, input: FileInput & { data: Buffer }): Promise<FileRow> {
  const id = newFileId();
  const rel = fileRelPath(input.workspaceId, id);
  const abs = path.join(config.dataDir, rel);
  checkQuota(db, config.workspaceQuotaBytes, input.workspaceId, input.data.length);
  await mkdir(path.dirname(abs), { recursive: true });
  await writeFile(abs, input.data, { flag: 'wx' });
  const sha256 = createHash('sha256').update(input.data).digest('hex');
  return record(db, config, abs, () => insertFile(db, input, id, rel, input.data.length, sha256, input.data), input.workspaceId, input.data.length);
}

// write runs the row's insert in the caller's transaction (a registry mutate, so it's audited).
export async function storeUpload(db: DB, config: Config, input: FileInput & { file: UploadedFile; write?: Write }): Promise<FileRow> {
  const id = newFileId();
  const rel = fileRelPath(input.workspaceId, id);
  const abs = path.join(config.dataDir, rel);
  checkQuota(db, config.workspaceQuotaBytes, input.workspaceId, input.file.size);
  await mkdir(path.dirname(abs), { recursive: true });
  await rename(input.file.tempPath, abs);
  const { size, sha256, head } = input.file;
  return record(db, config, abs, () => insertFile(db, input, id, rel, size, sha256, head), input.workspaceId, size, input.write);
}

export const INLINE_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

export type FileTarget = 'thread' | 'comment' | 'message' | 'workspace';

function targetVisible(db: DB, userId: number, type: FileTarget, id: number): boolean {
  if (type === 'thread') return canSeeThread(db, userId, id);
  if (type === 'comment') {
    const c = one<{ thread_id: number }>(db, 'SELECT thread_id FROM comments WHERE id = ? AND deleted = 0', id);
    return !!c && canSeeThread(db, userId, c.thread_id);
  }
  if (type === 'message') {
    const m = one<{ conversation_id: number }>(db, 'SELECT conversation_id FROM conversation_messages WHERE id = ? AND deleted = 0', id);
    return !!m && canSeeConversation(db, userId, m.conversation_id);
  }
  return !!workspaceRole(db, id, userId);
}

const POST_TABLES = { thread: 'threads', comment: 'comments', message: 'conversation_messages' } as const;

function targetWorkspace(db: DB, type: FileTarget, id: number): number | null {
  if (type === 'workspace') return one<{ id: number }>(db, 'SELECT id FROM workspaces WHERE id = ?', id)?.id ?? null;
  return one<{ w: number }>(db, `SELECT workspace_id AS w FROM ${POST_TABLES[type]} WHERE id = ?`, id)?.w ?? null;
}

// Whether the file is the photo someone in a workspace with this user shows now. An import stores a
// photo under its own workspace, and the person can be in others too. The file must also be linked to
// its whole workspace, as every way of setting such an avatar does, so an avatar pointed at a file
// from a private thread doesn't open that file.
function isCoworkerAvatar(db: DB, userId: number, f: FileRow): boolean {
  return !!one(db,
    `SELECT 1 FROM users p
     JOIN workspace_users theirs ON theirs.user_id = p.id AND theirs.removed = 0
     JOIN workspace_users mine ON mine.workspace_id = theirs.workspace_id AND mine.user_id = ? AND mine.removed = 0
     JOIN users me ON me.id = mine.user_id AND me.removed = 0
     WHERE p.avatar_file_id = ? AND p.removed = 0
       AND EXISTS (SELECT 1 FROM file_refs WHERE file_id = ? AND target_type = 'workspace' AND target_id = ?)`,
    userId, f.id, f.id, f.workspace_id);
}

export function canReadFile(db: DB, userId: number, f: FileRow): boolean {
  if (f.workspace_id === null) return true;
  if (!workspaceRole(db, f.workspace_id, userId)) return isCoworkerAvatar(db, userId, f);
  const refs = all<{ target_type: FileTarget; target_id: number }>(db,
    'SELECT target_type, target_id FROM file_refs WHERE file_id = ?', f.id);
  if (refs.length === 0) return f.uploader === userId;
  return refs.some((r) => targetVisible(db, userId, r.target_type, r.target_id));
}

export function linkFiles(db: DB, targetType: FileTarget, targetId: number, fileIds: string[], actorId: number | null): FileRow[] {
  const workspaceId = targetWorkspace(db, targetType, targetId);
  if (workspaceId === null) throw new Error(`linkFiles: no ${targetType} ${targetId}`);
  const rows: FileRow[] = [];
  for (const id of new Set(fileIds)) {
    const f = getFile(db, id);
    const linked = !!f && !!one(db, 'SELECT 1 FROM file_refs WHERE file_id = ? AND target_type = ? AND target_id = ?', id, targetType, targetId);
    if (!f || f.workspace_id !== workspaceId || (!linked && actorId !== null && !canReadFile(db, actorId, f))) {
      throw badRequest(`Unknown file ${id}`, 'invalid_file');
    }
    if (!linked) {
      run(db, 'INSERT INTO file_refs (file_id, target_type, target_id, created_at) VALUES (?, ?, ?, ?)', id, targetType, targetId, now());
    }
    rows.push(f);
  }
  return rows;
}

export function unlinkFiles(db: DB, targetType: FileTarget, targetId: number, fileIds?: string[]): void {
  if (!fileIds) {
    run(db, 'DELETE FROM file_refs WHERE target_type = ? AND target_id = ?', targetType, targetId);
    return;
  }
  // A post can also show one of them as its poster's picture (importers/twist/mask-pictures.ts), which needs the link.
  const mask = targetType === 'workspace' ? '' : one<{ mask: string | null }>(db, `SELECT mask FROM ${POST_TABLES[targetType]} WHERE id = ?`, targetId)?.mask ?? '';
  for (const id of fileIds) {
    if (!mask.includes(id)) run(db, 'DELETE FROM file_refs WHERE file_id = ? AND target_type = ? AND target_id = ?', id, targetType, targetId);
  }
}
