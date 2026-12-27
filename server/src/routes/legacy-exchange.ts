import { problem } from '../api/problems.ts';
import { defineRoute } from '../api/registry.ts';
import { issueCredential, SCOPES } from '../auth/credentials.ts';
import { legacyCutoff } from '../auth/sessions.ts';
import { now, one, run, tx, type DB } from '../db/db.ts';
import { credentialJson, issuedCredentialSchema, LIFETIME_DAYS, type CredentialRow } from './credentials.ts';

const DAY = 86400;
// How long past the cut-off an exchanged token lasts. Keeping it working after that takes a person:
// rotating it from a signed-in session (POST /me/credentials/:id/rotate).
export const EXCHANGE_GRACE = 14 * DAY;
export const EXCHANGED_SUFFIX = ' (from legacy token)';

// A legacy token trades itself, once, for a prefixed personal access token, so a script that stores
// its own token moves to a credential with a visible expiry before the cut-off. The new token holds
// every scope (what the legacy one had), keeps the legacy API version (the same answer shapes) and
// the name, marked as exchanged, and ends EXCHANGE_GRACE after the cut-off: the legacy token alone
// can't buy more time than it had. It carries the legacy id as its family, so revoking the legacy
// token ends it too (revokeCredentialIds, with migration 0092 as a fallback). The legacy token works for one more day.
export function exchangeLegacyToken(db: DB, legacyId: number): { id: number; token: string } {
  return tx(db, () => {
    const old = one<CredentialRow>(db, "SELECT * FROM credentials WHERE id = ? AND kind = 'pat' AND legacy = 1 AND revoked_at IS NULL", legacyId);
    if (!old) throw problem('not-found', { detail: 'Credential not found' });
    if (one(db, 'SELECT 1 FROM credentials WHERE family_id = ?', old.id)) {
      throw problem('conflict', { code: 'already_exchanged', detail: 'This legacy token was already exchanged; use the token that exchange returned' });
    }
    const at = now();
    const cutoff = legacyCutoff(db);
    const issued = issueCredential(db, {
      userId: old.user_id,
      kind: 'pat',
      name: (old.name + EXCHANGED_SUFFIX).slice(0, 120),
      scopes: SCOPES,
      resources: ['api'],
      expiresAt: cutoff === null ? at + LIFETIME_DAYS.pat.default * DAY : cutoff + EXCHANGE_GRACE,
      createdBy: old.user_id,
      familyId: old.id,
      apiVersion: old.api_version,
    });
    run(db, 'UPDATE credentials SET expires_at = min(coalesce(expires_at, ?), ?) WHERE id = ?', at + DAY, at + DAY, old.id);
    return issued;
  });
}

export const exchangeLegacyTokenOperation = defineRoute({
  operationId: 'exchangeLegacyToken',
  method: 'POST',
  path: '/me/tokens/exchange',
  summary: 'Trade the legacy token making this call, once, for a personal access token with every scope that lasts 14 days past the cut-off; the token is returned once',
  tags: ['me'],
  stability: 'beta',
  problems: ['conflict'],
  responses: { 201: issuedCredentialSchema },
  handler: ({ deps, credential, mutate }) => {
    const { db } = deps;
    const legacyId = credential?.legacy ? credential.id : null;
    if (legacyId == null) throw problem('conflict', { code: 'not_legacy', detail: 'Only a legacy token can be exchanged; this credential is already current' });
    const issued = mutate({ type: 'credential', id: legacyId }, () => exchangeLegacyToken(db, legacyId));
    const row = one<CredentialRow>(db, 'SELECT * FROM credentials WHERE id = ?', issued.id)!;
    return { status: 201, body: { credential: credentialJson(db, row), token: issued.token } };
  },
});
