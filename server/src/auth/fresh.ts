import type { Boundary, Check } from '../api/boundary.ts';
import { problem } from '../api/problems.ts';
import { now, type DB } from '../db/db.ts';
import type { Auth } from '../http.ts';
import type { Credential } from './credentials.ts';
import { reauthenticatedAt } from './sessions.ts';

// A fresh session is one re-authenticated (signed in, or password confirmed) in the last 10
// minutes (API-SPEC 3.2). Creating credentials needs one.
export const REAUTH_WINDOW = 10 * 60;

// Registry operations that need a fresh session; checked in the boundary, so no route forgets it.
export const FRESH_OPERATIONS = new Set(['createCredential', 'rotateCredential']);

export function isFresh(db: DB, credential: Pick<Credential, 'kind' | 'tokenHash'>, at = now()): boolean {
  if (credential.kind !== 'session') return false;
  const reauth = reauthenticatedAt(db, credential.tokenHash);
  return reauth !== null && reauth > at - REAUTH_WINDOW;
}

const MESSAGES = {
  session: 'This needs a signed-in session, not an API credential',
  reauth: 'Confirm your password to continue',
};

export const sessionRequired = () =>
  problem('forbidden', { code: 'session_required', detail: MESSAGES.session, legacy: { status: 403, code: 'session_required', message: MESSAGES.session } });

export const reauthRequired = () =>
  problem('reauth-required', { detail: MESSAGES.reauth, extra: { reauthWindow: REAUTH_WINDOW } });

// For routes still outside the registry: the same rules the boundary applies to sessionOnly.
export function requireSession(auth: Auth): void {
  if (auth.credential.kind !== 'session') throw sessionRequired();
}

export function requireFresh(db: DB, auth: Auth): void {
  requireSession(auth);
  if (!isFresh(db, auth.credential)) throw reauthRequired();
}

export function freshCheck(db: DB): Check {
  return ({ operation, credential }) => {
    if (!FRESH_OPERATIONS.has(operation.operationId) || credential.kind !== 'session') return undefined;
    return isFresh(db, credential) ? undefined : { outcome: 'deny', problem: reauthRequired() };
  };
}

export function installFreshCheck(boundary: Boundary): void {
  boundary.addCheck(freshCheck(boundary.db));
}
