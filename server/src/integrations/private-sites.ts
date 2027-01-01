import { all, now, one, run, type DB } from '../db/db.ts';
import { checkOutboundUrl } from '../services/ssrf.ts';
import { addStoredSecretSource, openStored, sealStored, secretKeysFor } from '../services/stored-secrets.ts';

// Sites that need a sign-in, connected by an admin so links to them get a preview
// (services/link-preview.ts). The token is sealed at rest with HIDOKI_SECRET_KEY, opened only right
// before a page is fetched, and never returned by a route, logged or audited.

export type PrivateSiteRow = { id: number; workspace_id: number; name: string; origin: string; token_enc: string; created_by: number | null; created_at: number };

// The origin is part of what the token is sealed to, so a token can't be opened for another site.
const tokenAad = (workspaceId: number, origin: string) => `private_sites:token_enc:${workspaceId}:${origin}`;

addStoredSecretSource((db) => {
  if (!one(db, "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'private_sites'")) return [];
  return all<PrivateSiteRow>(db, 'SELECT * FROM private_sites').map((r) => ({
    aad: tokenAad(r.workspace_id, r.origin),
    value: r.token_enc,
    save: (v: string) => run(db, 'UPDATE private_sites SET token_enc = ? WHERE id = ?', v, r.id),
  }));
});

// Scheme, host and port on their own, as URL writes them. Null for anything with a path, a query or
// credentials, and for an address the server wouldn't fetch from.
export function siteOrigin(address: string, allowHttp: boolean): string | null {
  try {
    const url = checkOutboundUrl(address, { allowHttp });
    return url.href === `${url.origin}/` ? url.origin : null;
  } catch {
    return null;
  }
}

export const listPrivateSites = (db: DB, workspaceId: number) =>
  all<PrivateSiteRow>(db, 'SELECT * FROM private_sites WHERE workspace_id = ? ORDER BY id', workspaceId);

export const getPrivateSite = (db: DB, workspaceId: number, id: number) =>
  one<PrivateSiteRow>(db, 'SELECT * FROM private_sites WHERE workspace_id = ? AND id = ?', workspaceId, id);

// The workspace's private site a link points at, by its exact origin.
export const privateSiteFor = (db: DB, workspaceId: number, url: string) =>
  one<PrivateSiteRow>(db, 'SELECT * FROM private_sites WHERE workspace_id = ? AND origin = ?', workspaceId, new URL(url).origin);

export function savePrivateSite(db: DB, o: { workspaceId: number; name: string; origin: string; token: string; userId: number }): PrivateSiteRow {
  const sealed = sealStored(secretKeysFor(db), tokenAad(o.workspaceId, o.origin), o.token);
  const id = Number(run(db, 'INSERT INTO private_sites (workspace_id, name, origin, token_enc, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    o.workspaceId, o.name, o.origin, sealed, o.userId, now()).lastInsertRowid);
  return getPrivateSite(db, o.workspaceId, id)!;
}

export const deletePrivateSite = (db: DB, id: number) => run(db, 'DELETE FROM private_sites WHERE id = ?', id);

export const siteToken = (db: DB, site: PrivateSiteRow) => openStored(secretKeysFor(db), tokenAad(site.workspace_id, site.origin), site.token_enc);

export const privateSiteJson = (r: PrivateSiteRow) => ({
  object: 'private_site' as const, id: r.id, workspaceId: r.workspace_id, name: r.name, origin: r.origin, createdBy: r.created_by, createdAt: r.created_at,
});
