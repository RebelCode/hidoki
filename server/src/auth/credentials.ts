import { now, one, run, type DB } from '../db/db.ts';
import type { UserRow } from '../db/rows.ts';
import { CURRENT_VERSION } from '../api/versions.ts';
import { hashToken, newToken } from './crypto.ts';
import { isAdmin, visibleChannelIds, workspaceRole } from '../permissions.ts';
import { legacyRetired, resolveToken } from './sessions.ts';
import { HttpError } from '../errors.ts';

// Frozen once issued: if the brand changes again, these keep validating.
export const TOKEN_PREFIX = 'hdk';

export type StoredKind = 'pat' | 'agk' | 'oat' | 'ort' | 'whk';
export type CredentialKind = 'session' | StoredKind;
export type Resource = 'api' | 'mcp';
// Where an in-process re-dispatch came from: an MCP client, or the first-party butler.
export type Surface = Resource | 'butler';

export const SCOPES = [
  'workspace:read', 'users:read', 'users:email', 'channels:read', 'threads:read', 'messages:read', 'files:read', 'search:read', 'inbox:read', 'events:read',
  'threads:write', 'messages:write', 'reactions:write', 'files:write', 'inbox:write', 'channels:write',
  'runs:write', 'interactions:write', 'approvals:request',
  'members:admin', 'agents:admin', 'apps:admin', 'webhooks:admin', 'audit:read', 'export:admin',
] as const;
export type Scope = (typeof SCOPES)[number];
const GRANTABLE = new Set<string>(SCOPES);

export type Credential = {
  id: number | null;
  kind: CredentialKind;
  userId: number;
  workspaceId: number | null;
  clientId: number | null;
  grantId: number | null;
  scopes: readonly string[];
  channelIds: readonly number[] | null;
  resources: readonly Resource[];
  legacy: boolean;
  apiVersion: string | null;
  tokenHash: string;
  // The surface the request came through when it isn't REST: /mcp sets 'mcp' on its re-dispatch,
  // the butler 'butler'.
  surface?: Surface;
  // An agent key's channelIds narrowed only by its minter's view (narrowToMinter). Such a list
  // fences channels alone: the agent's conversations and workspace-wide reads stay reachable.
  minterNarrowed?: boolean;
};

export type Resolution =
  | { status: 'ok'; user: UserRow; credential: Credential }
  | { status: 'invalid'; reason: 'expired' | 'revoked' | 'audience'; credential: Credential; user?: undefined };

type CredentialRow = {
  id: number; kind: StoredKind; user_id: number; workspace_id: number | null; client_id: number | null; grant_id: number | null;
  token_hash: string; scopes: string; channel_ids: string | null; resource: string; legacy: number; api_version: string;
  expires_at: number | null; last_used_at: number | null; revoked_at: number | null; created_by: number | null;
};

// Sessions and legacy tokens hold every scope; a scoped credential only what it was granted.
export const isScoped = (c: Credential) => c.kind !== 'session' && !c.legacy;

// Whether a channel list fences the credential into those channels, conversations included.
export const channelFenced = (c: Credential) => c.channelIds != null && !c.minterNarrowed;

// Scopes whose reach is the whole workspace (its people, its apps, its audit log, all of its data),
// which a channel list can't fence: the boundary refuses them to a fenced credential, and nothing
// mints the pair. agents:admin stays fenceable for endpoints a credential owns; the agent routes
// refuse a fenced credential themselves.
const UNFENCEABLE = new Set(['members:admin', 'apps:admin', 'export:admin', 'audit:read']);
export const unfenceableScopes = (scopes: readonly string[]) => scopes.filter((s) => UNFENCEABLE.has(s));

// Making someone an admin, by promotion or by invite, takes a signed-in person: a token of any
// kind (personal, legacy, app or agent) never creates admins.
export function refuseTokenGrantingAdmin(credential: Credential | null, role: string): void {
  if (role === 'ADMIN' && credential && credential.kind !== 'session') {
    throw new HttpError(403, 'session_required', 'Only a signed-in admin can make someone an admin');
  }
}

export function hasScope(c: Credential, scope: string): boolean {
  if (!isScoped(c)) return true;
  return c.scopes.includes(scope);
}

const parseIds = (v: string | null): number[] | null => {
  if (v == null) return null;
  try {
    const ids = JSON.parse(v);
    return Array.isArray(ids) ? ids.filter((n) => Number.isSafeInteger(n)) : [];
  } catch {
    return [];
  }
};

const toCredential = (r: CredentialRow): Credential => ({
  id: r.id,
  kind: r.kind,
  userId: r.user_id,
  workspaceId: r.workspace_id,
  clientId: r.client_id,
  grantId: r.grant_id,
  scopes: r.scopes.split(' ').filter(Boolean),
  channelIds: parseIds(r.channel_ids),
  resources: r.resource.split(' ').filter((x): x is Resource => x === 'api' || x === 'mcp'),
  legacy: r.legacy === 1 && r.kind === 'pat',
  apiVersion: r.api_version,
  tokenHash: r.token_hash,
});

export function resolveCredential(db: DB, token: string | null | undefined, resource: Resource, opts: { ip?: string } = {}): Resolution | null {
  if (!token) return null;
  const tokenHash = hashToken(token);
  const row = one<CredentialRow>(db, 'SELECT * FROM credentials WHERE token_hash = ?', tokenHash);
  if (!row) {
    const session = resolveToken(db, token);
    if (!session) return null;
    const legacy = session.via === 'api_token';
    return {
      status: 'ok',
      user: session.user,
      credential: {
        id: null, kind: legacy ? 'pat' : 'session', userId: session.user.id, workspaceId: null, clientId: null, grantId: null,
        scopes: legacy ? ['*'] : [], channelIds: null, resources: ['api'], legacy, apiVersion: legacy ? 'legacy' : null, tokenHash,
      },
    };
  }
  const credential = toCredential(row);
  const user = one<UserRow>(db, 'SELECT * FROM users WHERE id = ? AND removed = 0', row.user_id);
  if (!user) return null;
  const t = now();
  if (row.revoked_at != null) return { status: 'invalid', reason: 'revoked', credential };
  if (row.expires_at != null && row.expires_at <= t) return { status: 'invalid', reason: 'expired', credential };
  if (credential.legacy && legacyRetired(db, t)) return { status: 'invalid', reason: 'expired', credential };
  if (!credential.resources.includes(resource)) return { status: 'invalid', reason: 'audience', credential };
  const narrowed = credential.kind === 'agk' ? narrowToMinter(db, credential, row.created_by) : credential;
  if (!narrowed) return { status: 'invalid', reason: 'revoked', credential };
  if ((row.last_used_at ?? 0) < t - 60) {
    run(db, 'UPDATE credentials SET last_used_at = ?, last_used_ip = coalesce(?, last_used_ip) WHERE id = ?', t, opts.ip ?? null, row.id);
    if (credential.legacy) run(db, 'UPDATE api_tokens SET last_used_at = ? WHERE token_hash = ?', t, tokenHash);
  }
  return { status: 'ok', user, credential: narrowed };
}

// An agent key reaches no further than the person who minted it can see now (checked at each use):
// the minter must still be in the workspace, and a channel the agent sees but the minter doesn't
// drops out of the key's channel list. The minter must also still manage the agent (own it or be
// an admin), so a transfer or a demotion ends their keys. Null means the key is refused.
export function narrowToMinter(db: DB, credential: Credential, minterId: number | null): Credential | null {
  if (minterId == null || minterId === credential.userId || credential.workspaceId == null) return credential;
  if (!workspaceRole(db, credential.workspaceId, minterId)) return null;
  const agent = one<{ owner_id: number | null }>(db, 'SELECT owner_id FROM agents WHERE user_id = ?', credential.userId);
  if (agent && agent.owner_id !== minterId && !isAdmin(db, credential.workspaceId, minterId)) return null;
  const minterSees = new Set(visibleChannelIds(db, credential.workspaceId, minterId));
  if (visibleChannelIds(db, credential.workspaceId, credential.userId).every((id) => minterSees.has(id))) return credential;
  return {
    ...credential,
    channelIds: (credential.channelIds ?? [...minterSees]).filter((id) => minterSees.has(id)),
    minterNarrowed: credential.channelIds == null,
  };
}

export type IssueOptions = {
  userId: number;
  kind: StoredKind;
  scopes: readonly string[];
  name?: string;
  workspaceId?: number | null;
  channelIds?: readonly number[] | null;
  resources?: readonly Resource[];
  expiresAt?: number | null;
  createdBy?: number | null;
  clientId?: number | null;
  grantId?: number | null;
  familyId?: number | null;
  apiVersion?: string;
};

// Mints a scoped credential and returns the token once; only its hash is stored. Lifetime and
// who may mint what are the caller's policy (P2); this only refuses scopes nothing may grant.
export function issueCredential(db: DB, o: IssueOptions): { id: number; token: string } {
  const bad = o.scopes.filter((s) => !GRANTABLE.has(s));
  if (bad.length) throw new Error(`Scopes not grantable to a credential: ${bad.join(', ')}`);
  const resources = o.resources ?? ['api'];
  if (!resources.length) throw new Error('A credential needs at least one resource');
  const token = `${TOKEN_PREFIX}_${o.kind}_${newToken()}`;
  const res = run(db,
    `INSERT INTO credentials (kind, user_id, workspace_id, client_id, grant_id, name, token_hash, scopes, channel_ids, resource, legacy,
       api_version, created_by, created_at, expires_at, family_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`,
    o.kind, o.userId, o.workspaceId ?? null, o.clientId ?? null, o.grantId ?? null, o.name ?? '', hashToken(token), [...new Set(o.scopes)].join(' '),
    o.channelIds ? JSON.stringify(o.channelIds) : null, [...new Set(resources)].join(' '), o.apiVersion ?? CURRENT_VERSION,
    o.createdBy ?? o.userId, now(), o.expiresAt ?? null, o.familyId ?? null);
  return { id: Number(res.lastInsertRowid), token };
}
