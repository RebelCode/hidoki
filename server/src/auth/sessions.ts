import { BRAND } from '../brand.ts';
import { getSetting, now, one, run, type DB } from '../db/db.ts';
import type { UserRow } from '../db/rows.ts';
import { hashToken, newToken } from './crypto.ts';

export const SESSION_COOKIE = `${BRAND.slug}_session`;
export const SESSION_TTL = 90 * 24 * 3600;
export const DEVICE_COOKIE = `${BRAND.slug}_device`;
export const DEVICE_TTL = 90 * 86400;
export { LEGACY_DEVICE_COOKIE, LEGACY_SESSION_COOKIE } from '../legacy.ts';

export type ResolvedToken = { user: UserRow; via: 'session' | 'api_token'; tokenHash: string };

// How long a session lasts since its last use, and since sign-in however active it is (config.ts).
export type SessionPolicy = { sessionLifetime: number; sessionMaxLifetime: number };

// A used session slides to a full idle lifetime from now, never past the cap since sign-in. It's
// renewed only once a day of it has gone (half of it, for a lifetime under two days), so most
// requests write nothing. Null when it needn't move.
export function renewedExpiry(session: { created_at: number; expires_at: number }, t: number, policy: SessionPolicy): number | null {
  const step = Math.min(86400, policy.sessionLifetime / 2);
  if (session.expires_at - t > policy.sessionLifetime - step) return null;
  const next = Math.min(t + policy.sessionLifetime, session.created_at + policy.sessionMaxLifetime);
  return next > session.expires_at ? next : null;
}

// Called for each request a live session makes (auth middleware). Returns the new expiry when it
// moved; a session ended in the meantime stays ended, since only an existing row is updated.
export function renewSession(db: DB, tokenHash: string, policy: SessionPolicy): number | null {
  const t = now();
  const session = one<{ created_at: number; expires_at: number }>(db,
    'SELECT created_at, expires_at FROM sessions WHERE token_hash = ? AND expires_at > ?', tokenHash, t);
  const next = session ? renewedExpiry(session, t, policy) : null;
  if (next === null) return null;
  run(db, 'UPDATE sessions SET expires_at = ?, last_seen_at = ? WHERE token_hash = ?', next, t, tokenHash);
  return next;
}

// At startup: a lowered idle lifetime or cap also shortens the sessions that already exist.
export function clampSessions(db: DB, policy: SessionPolicy): void {
  run(db, 'UPDATE sessions SET expires_at = min(expires_at, created_at + ?, last_seen_at + ?) WHERE expires_at > min(created_at + ?, last_seen_at + ?)',
    policy.sessionMaxLifetime, policy.sessionLifetime, policy.sessionMaxLifetime, policy.sessionLifetime);
}

// Signing in counts as authenticating, so a new session starts fresh (auth/fresh.ts).
export function createSession(db: DB, userId: number, userAgent: string | undefined, lifetime: number): string {
  const token = newToken();
  const t = now();
  run(db, 'INSERT INTO sessions (token_hash, user_id, created_at, last_seen_at, user_agent, expires_at, reauth_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    hashToken(token), userId, t, t, (userAgent ?? '').slice(0, 300), t + lifetime, t);
  return token;
}

export function markReauthenticated(db: DB, sessionTokenHash: string, at = now()): void {
  run(db, 'UPDATE sessions SET reauth_at = ? WHERE token_hash = ?', at, sessionTokenHash);
}

export function reauthenticatedAt(db: DB, sessionTokenHash: string): number | null {
  return one<{ reauth_at: number | null }>(db, 'SELECT reauth_at FROM sessions WHERE token_hash = ?', sessionTokenHash)?.reauth_at ?? null;
}

// When unprefixed (legacy) tokens stop working; set by migration 0034, movable by the operator.
export function legacyCutoff(db: DB): number | null {
  const v = Number(getSetting(db, 'legacy_token_cutoff'));
  return Number.isFinite(v) && v > 0 ? v : null;
}

export function legacyRetired(db: DB, at = now()): boolean {
  const cutoff = legacyCutoff(db);
  return cutoff !== null && at >= cutoff;
}

type LegacyRow = { id: number; user_id: number; last_used_at: number | null; expires_at: number | null; revoked_at: number | null };

// The legacy credential behind an unprefixed token, if it still works.
function liveLegacy(db: DB, tokenHash: string, t: number): LegacyRow | null {
  const row = one<LegacyRow>(db,
    "SELECT id, user_id, last_used_at, expires_at, revoked_at FROM credentials WHERE token_hash = ? AND kind = 'pat' AND legacy = 1", tokenHash);
  if (!row || row.revoked_at != null || (row.expires_at != null && row.expires_at <= t) || legacyRetired(db, t)) return null;
  return row;
}

export function knownDevice(db: DB, token: string | undefined, userId: number): string | null {
  if (!token) return null;
  const tokenHash = hashToken(token);
  return one(db, 'SELECT 1 FROM known_devices WHERE token_hash = ? AND user_id = ? AND expires_at > ?', tokenHash, userId, now()) ? tokenHash : null;
}

export function rememberDevice(db: DB, userId: number, sessionTokenHash: string): string {
  const token = newToken();
  const t = now();
  run(db, 'INSERT INTO known_devices (token_hash, user_id, session_token_hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?)',
    hashToken(token), userId, sessionTokenHash, t, t + DEVICE_TTL);
  return token;
}

export function forgetDevices(db: DB, userId: number, keepSession: string | null = null): void {
  run(db, 'DELETE FROM known_devices WHERE user_id = ? AND (? IS NULL OR session_token_hash IS NOT ?)', userId, keepSession, keepSession);
}

export function forgetSessionDevices(db: DB, sessionTokenHash: string): void {
  run(db, 'DELETE FROM known_devices WHERE session_token_hash = ?', sessionTokenHash);
}

export function resolveToken(db: DB, token: string | null | undefined): ResolvedToken | null {
  if (!token) return null;
  const tokenHash = hashToken(token);
  const t = now();
  const session = one<{ user_id: number; last_seen_at: number; expires_at: number }>(db,
    'SELECT user_id, last_seen_at, expires_at FROM sessions WHERE token_hash = ?', tokenHash);
  if (session) {
    if (session.last_seen_at < t - SESSION_TTL || session.expires_at <= t) {
      run(db, 'DELETE FROM sessions WHERE token_hash = ?', tokenHash);
      return null;
    }
    const user = activeUser(db, session.user_id);
    if (!user) return null;
    if (session.last_seen_at < t - 60) run(db, 'UPDATE sessions SET last_seen_at = ? WHERE token_hash = ?', t, tokenHash);
    return { user, via: 'session', tokenHash };
  }
  const legacy = liveLegacy(db, tokenHash, t);
  if (!legacy) return null;
  const user = activeUser(db, legacy.user_id);
  if (!user) return null;
  if ((legacy.last_used_at ?? 0) < t - 60) run(db, 'UPDATE credentials SET last_used_at = ? WHERE id = ?', t, legacy.id);
  return { user, via: 'api_token', tokenHash };
}

function activeUser(db: DB, id: number): UserRow | null {
  const user = one<UserRow>(db, 'SELECT * FROM users WHERE id = ? AND removed = 0', id);
  return user ?? null;
}

export function sessionStillValid(db: DB, tokenHash: string): boolean {
  const t = now();
  if (one(db,
    `SELECT 1 FROM sessions s JOIN users u ON u.id = s.user_id AND u.removed = 0
     WHERE s.token_hash = ? AND s.last_seen_at >= ? AND s.expires_at > ?`,
    tokenHash, t - SESSION_TTL, t)) return true;
  const legacy = liveLegacy(db, tokenHash, t);
  return !!legacy && !!activeUser(db, legacy.user_id);
}

export function readCookie(header: string | undefined | null, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) {
      try {
        return decodeURIComponent(part.slice(i + 1).trim());
      } catch {
        return null;
      }
    }
  }
  return null;
}
