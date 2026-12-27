import { one, type DB } from '../db/db.ts';
import { badRequest, HttpError } from '../errors.ts';
import { linkFiles, unlinkFiles } from './files.ts';

// The workspace logo and channel logos share one limit and one set of checks.
export const LOGO_MAX = 4 * 1024 * 1024;
const LOGO_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp']);

// Links an uploaded file to the workspace as a logo and checks its type and size. GIFs are refused, but
// one set before that rule keeps working: callers skip this when the logo isn't changing.
// Channel logos are linked to the workspace too: file_refs.target_type can't name a channel, and a
// logo any member with its id can fetch is acceptable, even for a private channel.
export function linkLogoFile(db: DB, workspaceId: number, fileId: string, actorId: number) {
  const [file] = linkFiles(db, 'workspace', workspaceId, [fileId], actorId);
  if (!LOGO_MIMES.has(file!.mime)) throw badRequest('The logo must be a PNG, JPEG or WebP image', 'not_an_image');
  if (file!.size > LOGO_MAX) throw new HttpError(413, 'too_large', 'The logo must be under 4 MB');
  return file!;
}

// Call after a logo was replaced or removed. The workspace ref is shared by the workspace logo and
// every channel logo, so it goes only when none of them shows the file any more.
export function releaseLogoFile(db: DB, workspaceId: number, fileId: string | null) {
  if (!fileId) return;
  const used = one(db,
    'SELECT 1 FROM workspaces WHERE avatar_file_id = ? UNION ALL SELECT 1 FROM channels WHERE logo_file_id = ? LIMIT 1', fileId, fileId);
  if (!used) unlinkFiles(db, 'workspace', workspaceId, [fileId]);
}

