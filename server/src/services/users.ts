import { hashToken, newToken } from '../auth/crypto.ts';
import { all, nextId, now, one, run, type DB } from '../db/db.ts';
import type { UserRow } from '../db/rows.ts';
import { badRequest, conflict } from '../errors.ts';

export function getUser(db: DB, id: number): UserRow | undefined {
  return one<UserRow>(db, 'SELECT * FROM users WHERE id = ?', id);
}

// An address someone confirmed as an extra on their account. No other account can take it.
export function extraEmailOwner(db: DB, email: string): number | undefined {
  return one<{ user_id: number }>(db, 'SELECT user_id FROM user_emails WHERE email = ?', email.trim())?.user_id;
}

export function findUserByEmail(db: DB, email: string): UserRow | undefined {
  return one<UserRow>(db, 'SELECT * FROM users WHERE email = ?', email.trim());
}

// The account an address belongs to, as its primary email or a confirmed extra. Invites use it, so
// someone invited at an extra address can accept as themselves. Sign-in and password resets go by
// the primary only (findUserByEmail).
export function findUserByAnyEmail(db: DB, email: string): UserRow | undefined {
  const primary = findUserByEmail(db, email);
  if (primary) return primary;
  const owner = extraEmailOwner(db, email);
  return owner === undefined ? undefined : getUser(db, owner);
}

// Whether an address is one of this account's own: its primary or a confirmed extra.
export function isOwnEmail(db: DB, user: Pick<UserRow, 'id' | 'email'>, email: string): boolean {
  return user.email.toLowerCase() === email.trim().toLowerCase() || extraEmailOwner(db, email) === user.id;
}

export function defaultShortName(name: string): string {
  return name.trim().split(/\s+/)[0] ?? name;
}

export function insertUser(db: DB, u: { email: string; name: string; passwordHash: string | null; pending?: boolean }): number {
  if (findUserByEmail(db, u.email) || extraEmailOwner(db, u.email) !== undefined) throw conflict('A user with that email already exists', 'email_taken');
  const id = nextId(db, 'users');
  run(db,
    'INSERT INTO users (id, email, name, short_name, password_hash, pending, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    id, u.email.trim(), u.name.trim(), defaultShortName(u.name), u.passwordHash, u.pending ? 1 : 0, now());
  return id;
}


// Whether Twist lists someone as a current member. NULL is unknown: Twist didn't say.
export const twistStatus = (removed: unknown): 'current' | 'removed' | null =>
  removed === false ? 'current' : removed === true ? 'removed' : null;

// An imported placeholder's address: scoped to the workspace that made it, so two tenants' copies
// of one Twist person never meet in users.email.
export const twistPlaceholderEmail = (twistUserId: number, workspaceId: number) => 'twist-user-' + twistUserId + '-w' + workspaceId + '@import.invalid';

// Which imported accounts (users u) a person may take over with their history. Twist has to have
// listed them as a current member the last time it was asked, and nobody may have removed them here.
// Someone who left, or whose status Twist didn't give, stays unclaimed: their old mailbox can belong
// to the company by now, and their private chats aren't the company's to read. Every workspace the
// placeholder is in must agree, since an invite to any of them would open its chats.
const CLAIMABLE = `u.pending = 1 AND u.removed = 0 AND u.bot = 0 AND u.password_hash IS NULL
  AND EXISTS (SELECT 1 FROM workspace_users m WHERE m.user_id = u.id)
  AND NOT EXISTS (SELECT 1 FROM workspace_users m WHERE m.user_id = u.id AND (m.removed = 1 OR m.twist_status IS NOT 'current'))`;

export function isClaimable(db: DB, userId: number): boolean {
  return !!one(db, `SELECT 1 FROM users u WHERE u.id = ? AND ${CLAIMABLE}`, userId);
}

// What the import holds for an invited address in this workspace: the account an invite claims, or
// else one that stays unclaimed, with whether the person left.
export function importedAccount(db: DB, workspaceId: number, email: string): { id: number; claimable: boolean; left: boolean; unconfirmed: boolean } | undefined {
  const row = one<{ id: number; claimable: number; gone: number; unconfirmed: number }>(db,
    `SELECT u.id, (${CLAIMABLE}) AS claimable, (wu.removed = 1 OR wu.twist_status IS 'removed') AS gone,
       (wu.removed = 0 AND wu.twist_status IS NULL) AS unconfirmed
     FROM users u JOIN workspace_users wu ON wu.user_id = u.id AND wu.workspace_id = ?
     WHERE u.claim_email = ? AND u.pending = 1 AND u.bot = 0 ORDER BY claimable DESC, gone DESC, u.id LIMIT 1`, workspaceId, email.trim());
  return row && { id: row.id, claimable: !!row.claimable, left: !!row.gone, unconfirmed: !!row.unconfirmed };
}

// Whether this account belongs to someone who left the team or was removed from it: by its own
// membership, or by what the import holds for any address they've proven.
export function leftTeam(db: DB, workspaceId: number, userId: number): boolean {
  if (one(db, 'SELECT 1 FROM workspace_users WHERE workspace_id = ? AND user_id = ? AND removed = 1', workspaceId, userId)) return true;
  return all<{ email: string }>(db, 'SELECT email FROM users WHERE id = ? UNION SELECT email FROM user_emails WHERE user_id = ?', userId, userId)
    .some((r) => importedAccount(db, workspaceId, r.email)?.left);
}

// Unclaimed imported accounts by state, for the operator. Reads only, and works on a database from
// before migration 110, where it gives the states the migration will fill in: who left, and the rest unknown.
export function pendingAccountCounts(db: DB): { current: number; removed: number; unknown: number; bots: number } {
  const stored = all<{ name: string }>(db, 'PRAGMA table_info(workspace_users)').some((c) => c.name === 'twist_status');
  const status = stored ? 'm.twist_status' : 'NULL';
  const counts = one<{ current: number; removed: number; unknown: number; bots: number }>(db,
    `SELECT count(*) FILTER (WHERE state = 'current') AS current, count(*) FILTER (WHERE state = 'removed') AS removed,
       count(*) FILTER (WHERE state = 'unknown') AS unknown, count(*) FILTER (WHERE state = 'bot') AS bots
     FROM (SELECT CASE WHEN u.bot = 1 THEN 'bot'
         WHEN u.removed = 1 OR max(m.removed = 1 OR ${status} IS 'removed') = 1 THEN 'removed'
         WHEN count(m.user_id) = 0 OR max(${status} IS NULL) = 1 THEN 'unknown' ELSE 'current' END AS state
       FROM users u LEFT JOIN workspace_users m ON m.user_id = u.id WHERE u.pending = 1 GROUP BY u.id)`)!;
  return { ...counts };
}

// The audit note for an invite or a link that met an imported account: who it was, never what they wrote.
export const claimNote = (importedAccount: number, claimed: boolean) => ({ detail: { importedAccount, claimed } });

export const memberWorkspaces = (db: DB, userId: number): number[] =>
  all<{ w: number }>(db, 'SELECT workspace_id AS w FROM workspace_users WHERE user_id = ? ORDER BY workspace_id', userId).map((r) => r.w);

// The placeholders that may still be claimed by reset link: only the ones migration 60 moved off
// the live single-tenant instance. A workspace name is the importer's choice, so it can't be what
// someone relies on to pick a link; every newer placeholder is claimed by an invite instead.
export function claimablePlaceholders(db: DB, email: string): { id: number; workspaces: string | null }[] {
  return all<{ id: number; workspaces: string | null }>(db,
    `SELECT u.id, group_concat(w.name, ', ') AS workspaces FROM users u
       LEFT JOIN workspace_users wu ON wu.user_id = u.id LEFT JOIN workspaces w ON w.id = wu.workspace_id
     WHERE u.claim_email = ? AND u.claim_legacy = 1 AND ${CLAIMABLE}
     GROUP BY u.id ORDER BY u.id LIMIT 10`, email.trim());
}

// The person proved the claim email, so it becomes the placeholder's own. Only one account holds an
// email: once one claim binds, the rest can't. claimer is who accepted an invite; null is a reset
// link, which only a legacy row accepts. Outside legacy rows the name, avatar and profession were
// the importer's choice, so the claimer's name replaces them and the rest go back to defaults.
export function claimPlaceholder(db: DB, userId: number, claimer: { name: string } | null): void {
  const u = one<{ claim_email: string | null; claim_legacy: number; pending: number }>(db, 'SELECT claim_email, claim_legacy, pending FROM users WHERE id = ?', userId);
  if (!u?.pending) return;
  if (!isClaimable(db, userId)) throw badRequest('This link is invalid or has expired', 'invalid_token');
  if (!u.claim_email) return;
  if (!claimer && !u.claim_legacy) throw badRequest('This reset link is invalid or has expired', 'invalid_token');
  // One guarded statement: the row must still be a claimable placeholder (an import can turn it into
  // a bot after the link went out) and nobody else may hold the email.
  const bound = run(db,
    `UPDATE users SET email = claim_email, claim_email = NULL, claim_legacy = 0
     WHERE id = ? AND pending = 1 AND removed = 0 AND bot = 0 AND password_hash IS NULL AND claim_email IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM users o WHERE o.email = users.claim_email AND o.id != users.id)`, userId);
  if (Number(bound.changes) !== 1) {
    if (findUserByEmail(db, u.claim_email)) throw conflict('An account with this email already exists; sign in with it instead', 'email_taken');
    throw badRequest('This link is invalid or has expired', 'invalid_token');
  }
  if (claimer && !u.claim_legacy) {
    run(db, "UPDATE users SET name = ?, short_name = ?, avatar_file_id = NULL, profession = '' WHERE id = ?", claimer.name.trim(), defaultShortName(claimer.name), userId);
  }
}

export function createPasswordReset(db: DB, publicUrl: string, userId: number): string {
  const token = newToken();
  run(db, 'INSERT INTO password_resets (token_hash, user_id, created_at) VALUES (?, ?, ?)', hashToken(token), userId, now());
  return `${publicUrl}/reset/${token}`;
}
