import { renameSync } from 'node:fs';
import { mkdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import type { Config } from '../config.ts';
import { one, type DB } from '../db/db.ts';
import type { FileRow } from '../db/rows.ts';
import { filePath } from './files.ts';

// The largest avatar the web app draws is 88px (the settings editor), so 192px covers 2x with room.
export const AVATAR_SIZE = 192;
const RESIZABLE = new Set(['image/png', 'image/jpeg', 'image/webp']);

// Starts the file id of a poster's picture copied from Twist (importers/twist/mask-pictures.ts). Uploads get hex ids.
export const POSTER_PICTURE = 'tm';

// Only files a user, agent, workspace or channel currently shows as its avatar or logo get a small copy,
// and the pictures integrations' posts from Twist show for their poster.
export const isAvatarFile = (db: DB, id: string): boolean =>
  !!one(db, `SELECT 1 FROM users WHERE avatar_file_id = ? UNION ALL SELECT 1 FROM workspaces WHERE avatar_file_id = ?
    UNION ALL SELECT 1 FROM channels WHERE logo_file_id = ? UNION ALL SELECT 1 FROM files WHERE id = ? AND substr(id, 1, 2) = ? LIMIT 1`, id, id, id, id, POSTER_PICTURE);

export const dropAvatarVariant = (config: Config, id: string) => rm(variantPath(config, id), { force: true });

const variantPath = (config: Config, id: string) => path.join(config.dataDir, 'cache', 'avatars', `${id}-${AVATAR_SIZE}.webp`);

const pending = new Map<string, Promise<string | null>>();
// Files that failed to decode, so a bad one isn't decoded again on every request. Bounded, oldest out.
const failed = new Set<string>();
const MAX_FAILED = 1000;

// At most two decodes at once across all files.
const MAX_BUILDS = 2;
let active = 0;
const waiting: (() => void)[] = [];
export async function decodeSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (active >= MAX_BUILDS) await new Promise<void>((r) => waiting.push(r));
  active++;
  try {
    return await fn();
  } finally {
    active--;
    waiting.shift()?.();
  }
}

// A small WebP copy of an avatar, built on first request and kept under the data dir's cache. Null
// when the original is already small, animated or can't be decoded: the caller serves the original.
export function avatarVariant(config: Config, db: DB, f: FileRow): Promise<string | null> {
  if (!RESIZABLE.has(f.mime.toLowerCase()) || f.width === null || f.height === null || Math.max(f.width, f.height) <= AVATAR_SIZE) return Promise.resolve(null);
  if (failed.has(f.id)) return Promise.resolve(null);
  const out = variantPath(config, f.id);
  let job = pending.get(out);
  if (!job) {
    job = decodeSlot(() => build(db, filePath(config, f), out, f.id)).finally(() => pending.delete(out));
    pending.set(out, job);
  }
  return job;
}

// Not retried until restart.
function remember(id: string) {
  if (failed.size >= MAX_FAILED) failed.delete(failed.values().next().value!);
  failed.add(id);
}

async function build(db: DB, src: string, out: string, id: string): Promise<string | null> {
  if (await stat(out).catch(() => null)) return out;
  const tmp = `${out}.${process.pid}.${Date.now()}.tmp`;
  let decoded = false;
  try {
    await mkdir(path.dirname(out), { recursive: true });
    const input = sharp(src, { limitInputPixels: 16_000_000, animated: true });
    // An animated WebP or PNG would flatten to one frame, so it's served as uploaded.
    const meta = await input.metadata().catch((e) => { decoded = true; throw e; });
    if ((meta.pages ?? 1) > 1) {
      remember(id);
      return null;
    }
    await input.rotate().resize(AVATAR_SIZE, AVATAR_SIZE, { fit: 'cover' }).webp({ quality: 82 }).toFile(tmp).catch((e) => { decoded = true; throw e; });
    // Checked and moved in one step: an avatar deleted while this decoded must not leave a copy behind.
    if (!isAvatarFile(db, id)) {
      await rm(tmp, { force: true });
      return null;
    }
    renameSync(tmp, out);
    return out;
  } catch {
    // Only a file sharp can't read is remembered; a full disk or too many open files may pass.
    if (decoded) remember(id);
    await rm(tmp, { force: true }).catch(() => {});
    return null;
  }
}
