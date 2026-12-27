import { z } from 'zod';
import { problem } from '../api/problems.ts';
import { defineRoute } from '../api/registry.ts';
import { issueCredential, SCOPES, unfenceableScopes, type Resource } from '../auth/credentials.ts';
import { verifyPassword } from '../auth/crypto.ts';
import { REAUTH_WINDOW } from '../auth/fresh.ts';
import { legacyCutoff, markReauthenticated } from '../auth/sessions.ts';
import { all, getSetting, jsonParse, now, one, run, tx, type DB } from '../db/db.ts';
import { canSeeChannel, workspaceRole } from '../permissions.ts';
import { disableEndpointsWhere, stopEndpointsOfCredentials } from '../services/webhook-delivery.ts';

// Credential lifecycle (API-SPEC 3.2, P2). Personal access tokens are managed here from a session;
// agent keys reuse issue, rotate and revoke from routes/agents.ts (P6).

const DAY = 86400;
export const LIFETIME_DAYS = { pat: { default: 90, max: 365 }, agk: { default: 90, max: 365 } } as const;
// Rotation keeps an agent key working for a day so a running agent can pick up the new one.
export const ROTATION_GRACE: Partial<Record<string, number>> = { agk: DAY };
// A password change or reset ends the person's own tokens, and (revokeMintedAgentKeys) the agent
// keys they minted.
export const PERSONAL_KINDS = ['pat', 'oat', 'ort'] as const;

export type CredentialRow = {
  id: number; kind: 'pat' | 'agk' | 'oat' | 'ort' | 'whk'; user_id: number; workspace_id: number | null; client_id: number | null;
  grant_id: number | null; name: string; token_hash: string; scopes: string; channel_ids: string | null; resource: string; legacy: number;
  api_version: string; created_by: number | null; created_at: number; expires_at: number | null; last_used_at: number | null;
  revoked_at: number | null; family_id: number | null;
};

const words = (s: string) => s.split(' ').filter(Boolean);
const minOf = (a: number | null, b: number | null) => (a === null ? b : b === null ? a : Math.min(a, b));

const int = () => z.number().int();
export const credentialSchema = z.object({
  object: z.literal('credential'), id: int(), kind: z.enum(['pat', 'agk', 'oat', 'ort', 'whk']), name: z.string(), scopes: z.array(z.string()),
  channelIds: z.array(int()).nullable(), workspaceId: int().nullable(), resources: z.array(z.string()), legacy: z.boolean(), apiVersion: z.string(),
  createdAt: int(), expiresAt: int().nullable(), lastUsedAt: int().nullable(), revokedAt: int().nullable(),
});
// The token is in the first answer only: a replay under the same Idempotency-Key has token null and secretShownOnce.
export const issuedCredentialSchema = z.object({ credential: credentialSchema, token: z.string().nullable(), secretShownOnce: z.literal(true).optional() });

export function credentialJson(db: DB, r: CredentialRow) {
  const legacy = r.legacy === 1;
  return {
    object: 'credential' as const,
    id: r.id,
    kind: r.kind,
    name: r.name,
    scopes: legacy ? ['*'] : words(r.scopes),
    channelIds: r.channel_ids === null ? null : jsonParse<number[]>(r.channel_ids, []),
    workspaceId: r.workspace_id,
    resources: words(r.resource),
    legacy,
    apiVersion: r.api_version,
    createdAt: r.created_at,
    // A legacy token stops at the cut-off, so that's its expiry as far as its owner is concerned.
    expiresAt: legacy ? minOf(r.expires_at, legacyCutoff(db)) : r.expires_at,
    lastUsedAt: r.last_used_at,
    revokedAt: r.revoked_at,
  };
}

// Revokes each live credential and drops the push devices registered through it. Returns the token
// hashes so the caller can close their sockets after the transaction.
export function revokeCredentialIds(db: DB, ids: readonly number[], at = now()): string[] {
  const hashes: string[] = [];
  for (const id of ids) {
    const row = one<{ token_hash: string; legacy: number }>(db, 'SELECT token_hash, legacy FROM credentials WHERE id = ? AND revoked_at IS NULL', id);
    if (!row) continue;
    // A legacy token's exchanged token (routes/legacy-exchange.ts) and its rotations end with it, through
    // this same path, before the legacy row's update fires migration 0092's fallback trigger.
    if (row.legacy) hashes.push(...revokeCredentialIds(db, exchangedFrom(db, id), at));
    run(db, 'UPDATE credentials SET revoked_at = ? WHERE id = ?', at, id);
    run(db, 'DELETE FROM push_subscriptions WHERE credential_id = ?', id);
    hashes.push(row.token_hash);
  }
  stopEndpointsOfCredentials(db, ids, at);
  return hashes;
}

const exchangedFrom = (db: DB, legacyId: number): number[] =>
  all<{ id: number }>(db, 'SELECT id FROM credentials WHERE family_id = ? AND legacy = 0 AND revoked_at IS NULL', legacyId).map((r) => r.id);

// After a password change or reset: the agent keys this person minted could have been minted by
// whoever had the account, so they end, along with the webhook endpoints the person set up from a
// session. Endpoints created by the revoked keys stop through revokeCredentialIds.
export function revokeMintedAgentKeys(db: DB, userId: number): { hashes: string[]; agentKeys: number; webhookEndpoints: number } {
  const ids = all<{ id: number }>(db,
    "SELECT id FROM credentials WHERE kind = 'agk' AND created_by = ? AND user_id != ? AND revoked_at IS NULL", userId, userId).map((r) => r.id);
  const before = one<{ n: number }>(db, "SELECT count(*) AS n FROM webhook_endpoints WHERE status = 'disabled'")!.n;
  const hashes = revokeCredentialIds(db, ids);
  disableEndpointsWhere(db, 'created_by = ? AND credential_id IS NULL', [userId], 'password_reset');
  const after = one<{ n: number }>(db, "SELECT count(*) AS n FROM webhook_endpoints WHERE status = 'disabled'")!.n;
  return { hashes, agentKeys: hashes.length, webhookEndpoints: after - before };
}

export function revokePersonalCredentials(db: DB, userId: number): string[] {
  const ids = all<{ id: number }>(db,
    `SELECT id FROM credentials WHERE user_id = ? AND kind IN (${PERSONAL_KINDS.map(() => '?').join(', ')}) AND revoked_at IS NULL`,
    userId, ...PERSONAL_KINDS).map((r) => r.id);
  return revokeCredentialIds(db, ids);
}

// Issues a replacement with the same grant (scopes, channels, audience, workspace, pinned version)
// and a fresh lifetime of the same length. The old one ends now, or after ROTATION_GRACE for its kind.
export function rotateCredential(db: DB, id: number, opts: { createdBy?: number } = {}): { id: number; token: string; endedTokenHash: string | null } {
  return tx(db, () => {
    const old = one<CredentialRow>(db, 'SELECT * FROM credentials WHERE id = ? AND revoked_at IS NULL', id);
    if (!old) throw problem('not-found', { detail: 'Credential not found' });
    if (old.legacy) throw problem('conflict', { code: 'legacy_not_rotatable', detail: "A legacy token can't be rotated. Create a scoped token to replace it." });
    if (old.kind !== 'pat' && old.kind !== 'agk') throw problem('conflict', { code: 'not_rotatable', detail: `A ${old.kind} credential can't be rotated` });
    const at = now();
    const life = old.expires_at === null ? null : Math.min(Math.max(old.expires_at - old.created_at, DAY), LIFETIME_DAYS[old.kind].max * DAY);
    const issued = issueCredential(db, {
      userId: old.user_id,
      kind: old.kind,
      name: old.name,
      scopes: words(old.scopes),
      workspaceId: old.workspace_id,
      channelIds: old.channel_ids === null ? null : jsonParse<number[]>(old.channel_ids, []),
      resources: words(old.resource) as Resource[],
      expiresAt: life === null ? null : at + life,
      createdBy: opts.createdBy ?? old.created_by,
      clientId: old.client_id,
      grantId: old.grant_id,
      familyId: old.family_id ?? old.id,
      apiVersion: old.api_version,
    });
    const grace = ROTATION_GRACE[old.kind];
    let endedTokenHash: string | null = null;
    if (grace) run(db, 'UPDATE credentials SET expires_at = min(coalesce(expires_at, ?), ?) WHERE id = ?', at + grace, at + grace, id);
    else endedTokenHash = revokeCredentialIds(db, [id], at)[0] ?? null;
    return { ...issued, endedTokenHash };
  });
}

export const patGrant = z.object({
  name: z.string().trim().min(1).max(100),
  scopes: z.array(z.enum(SCOPES)).min(1).max(SCOPES.length),
  expiresInDays: z.number().int().min(1).max(LIFETIME_DAYS.pat.max).nullable().optional(),
});

export function issuePersonalToken(db: DB, userId: number, b: z.infer<typeof patGrant> & {
  resources?: Resource[]; workspaceId?: number | null; channelIds?: number[] | null;
}) {
  if (b.expiresInDays === null && getSetting(db, 'pat_allow_no_expiry') !== '1') {
    throw invalid('/expiresInDays', 'Tokens on this server must expire; pick 1 to 365 days', 'no_expiry_not_allowed');
  }
  const days = b.expiresInDays === undefined ? LIFETIME_DAYS.pat.default : b.expiresInDays;
  return issueCredential(db, {
    userId,
    kind: 'pat',
    name: b.name,
    scopes: b.scopes,
    workspaceId: b.workspaceId ?? null,
    channelIds: b.channelIds ?? null,
    resources: b.resources ?? ['api'],
    expiresAt: days === null ? null : now() + days * DAY,
  });
}

const invalid = (pointer: string, detail: string, code: string) => problem('validation', {
  detail: '1 field failed validation',
  errors: [{ pointer, detail, code }],
  legacy: { status: 400, code: 'validation_error', message: `${pointer.slice(1).replace(/\//g, '.')}: ${detail}` },
});

// A channel list can't fence a workspace-wide scope, so the pair is never minted.
export function refuseFencedAdmin(scopes: readonly string[]): void {
  const wide = unfenceableScopes(scopes);
  if (wide.length) throw invalid('/channelIds', `${wide.join(', ')} reaches the whole workspace, so it can't be limited to channels`, 'unfenceable_scope');
}

const ownPat = (db: DB, userId: number, id: number) =>
  one<CredentialRow>(db, "SELECT * FROM credentials WHERE id = ? AND user_id = ? AND kind = 'pat' AND revoked_at IS NULL", id, userId);

const idParams = z.object({ id: z.coerce.number().int().positive() });

export default [
  defineRoute({
    operationId: 'listCredentials',
    method: 'GET',
    path: '/me/credentials',
    summary: "List the caller's personal access tokens, legacy ones included",
    tags: ['credentials'],
    sessionOnly: true,
    stability: 'beta',
    handler: ({ deps, user }) => {
      const rows = all<CredentialRow>(deps.db, "SELECT * FROM credentials WHERE user_id = ? AND kind = 'pat' AND revoked_at IS NULL ORDER BY id", user!.id);
      return { body: { object: 'list', data: rows.map((r) => credentialJson(deps.db, r)), nextCursor: null } };
    },
  }),

  defineRoute({
    operationId: 'createCredential',
    method: 'POST',
    path: '/me/credentials',
    summary: 'Create a personal access token; the token is returned once',
    tags: ['credentials'],
    sessionOnly: true,
    stability: 'beta',
    problems: ['reauth-required', 'validation'],
    body: z.object({
      name: patGrant.shape.name,
      scopes: patGrant.shape.scopes,
      resources: z.array(z.enum(['api', 'mcp'])).min(1).max(2).optional(),
      workspaceId: z.number().int().positive().nullable().optional(),
      channelIds: z.array(z.number().int().positive()).min(1).max(200).nullable().optional(),
      expiresInDays: patGrant.shape.expiresInDays,
    }),
    handler: ({ deps, input, user, mutate }) => {
      const { db } = deps;
      const b = input.body;
      let workspaceId = b.workspaceId ?? null;
      if (workspaceId !== null && !workspaceRole(db, workspaceId, user!.id)) {
        throw invalid('/workspaceId', "You aren't a member of that workspace", 'not_a_member');
      }
      const channelIds = b.channelIds ? [...new Set(b.channelIds)] : null;
      if (channelIds) refuseFencedAdmin(b.scopes);
      for (const [i, channelId] of (channelIds ?? []).entries()) {
        const ws = one<{ workspace_id: number }>(db, 'SELECT workspace_id FROM channels WHERE id = ?', channelId)?.workspace_id;
        if (ws === undefined || !canSeeChannel(db, user!.id, channelId)) throw invalid(`/channelIds/${i}`, "That channel doesn't exist or you can't see it", 'not_visible');
        workspaceId ??= ws;
        if (ws !== workspaceId) throw invalid(`/channelIds/${i}`, 'Every channel must be in the same workspace', 'other_workspace');
      }
      const issued = mutate({ type: 'credential', workspaceId: null }, () => issuePersonalToken(db, user!.id, { ...b, workspaceId, channelIds }));
      const row = one<CredentialRow>(db, 'SELECT * FROM credentials WHERE id = ?', issued.id)!;
      return { status: 201, body: { credential: credentialJson(db, row), token: issued.token } };
    },
  }),

  defineRoute({
    operationId: 'rotateCredential',
    method: 'POST',
    path: '/me/credentials/:id/rotate',
    summary: 'Replace a personal access token with a new one carrying the same grant; the old one stops at once',
    tags: ['credentials'],
    sessionOnly: true,
    stability: 'beta',
    params: idParams,
    problems: ['reauth-required', 'not-found', 'conflict'],
    handler: ({ deps, input, user, mutate }) => {
      const { db } = deps;
      if (!ownPat(db, user!.id, input.params.id)) throw problem('not-found', { detail: 'Credential not found' });
      const rotated = mutate({ type: 'credential', id: input.params.id }, () => rotateCredential(db, input.params.id, { createdBy: user!.id }));
      if (rotated.endedTokenHash) deps.hub.revoke(rotated.endedTokenHash);
      const row = one<CredentialRow>(db, 'SELECT * FROM credentials WHERE id = ?', rotated.id)!;
      return { status: 201, body: { credential: credentialJson(db, row), token: rotated.token } };
    },
  }),

  defineRoute({
    operationId: 'revokeCredential',
    method: 'DELETE',
    path: '/me/credentials/:id',
    summary: 'Revoke a personal access token; anything using it gets 401 at once',
    tags: ['credentials'],
    sessionOnly: true,
    stability: 'beta',
    params: idParams,
    problems: ['not-found'],
    handler: ({ deps, input, user, mutate }) => {
      const { db } = deps;
      if (!ownPat(db, user!.id, input.params.id)) throw problem('not-found', { detail: 'Credential not found' });
      const ended = mutate({ type: 'credential', id: input.params.id }, () => revokeCredentialIds(db, [input.params.id]));
      for (const hash of ended) deps.hub.revoke(hash);
      const row = one<CredentialRow>(db, 'SELECT * FROM credentials WHERE id = ?', input.params.id)!;
      return { body: { credential: credentialJson(db, row) } };
    },
  }),

  defineRoute({
    operationId: 'reauthenticate',
    method: 'POST',
    path: '/me/reauth',
    summary: 'Confirm the password to make this session fresh for 10 minutes',
    tags: ['credentials'],
    sessionOnly: true,
    stability: 'beta',
    problems: ['forbidden', 'rate-limited'],
    body: z.object({ password: z.string().min(1).max(200) }),
    handler: async ({ c, deps, input, user, credential, mutate }) => {
      if (!deps.limiter.hit('reauth', String(user!.id))) throw problem('rate-limited', { detail: 'Too many attempts, try again later' });
      if (!(await verifyPassword(input.body.password, user!.password_hash, { signal: c.req.raw.signal }))) {
        throw problem('forbidden', { code: 'invalid_credentials', detail: 'Password is wrong' });
      }
      const at = now();
      mutate({ type: 'session' }, () => markReauthenticated(deps.db, credential!.tokenHash, at));
      return { body: { reauthenticatedAt: at, freshUntil: at + REAUTH_WINDOW } };
    },
  }),
];
