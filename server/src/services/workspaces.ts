import { all, nextId, now, one, run, tx, type DB } from '../db/db.ts';
import type { InviteRow, Role, WorkspaceRow } from '../db/rows.ts';
import { auditSystem } from '../api/audit.ts';
import { newToken } from '../auth/crypto.ts';
import { conflict } from '../errors.ts';
import { markVisibleThreadsRead } from './notify.ts';
import type { AccentKey } from './accents.ts';

export function getWorkspace(db: DB, id: number): WorkspaceRow | undefined {
  return one<WorkspaceRow>(db, 'SELECT * FROM workspaces WHERE id = ?', id);
}

// accent is the server's default for new workspaces (HIDOKI_DEFAULT_ACCENT); left out, the column
// stays NULL, which reads as Hidoki blue.
export function createWorkspace(db: DB, name: string, creatorId: number, trialEndsAt?: number, accent?: AccentKey): number {
  return tx(db, () => {
    const t = now();
    const wsId = nextId(db, 'workspaces');
    run(db, 'INSERT INTO workspaces (id, name, creator, created_at, invite_link_token) VALUES (?, ?, ?, ?, ?)', wsId, name.trim(), creatorId, t, newToken());
    run(db, "INSERT INTO workspace_users (workspace_id, user_id, role, joined_at) VALUES (?, ?, 'ADMIN', ?)", wsId, creatorId, t);
    const channelId = nextId(db, 'channels');
    run(db, 'INSERT INTO channels (id, workspace_id, name, creator, public, created_at) VALUES (?, ?, ?, ?, 1, ?)',
      channelId, wsId, 'General', creatorId, t);
    run(db, 'INSERT INTO channel_members (channel_id, user_id, joined_at) VALUES (?, ?, ?)', channelId, creatorId, t);
    run(db, 'UPDATE workspaces SET default_channel_id = ? WHERE id = ?', channelId, wsId);
    if (trialEndsAt !== undefined) run(db, "UPDATE workspaces SET billing_status = 'trialing', trial_ends_at = ? WHERE id = ?", trialEndsAt, wsId);
    if (accent) run(db, 'UPDATE workspaces SET accent = ? WHERE id = ?', accent, wsId);
    return wsId;
  });
}

// Whether this person is the only one who can run the workspace. An imported admin who hasn't joined
// yet can't, so they don't count.
export function isLastAdmin(db: DB, workspaceId: number, userId: number): boolean {
  const admins = all<{ id: number }>(db,
    `SELECT u.id FROM workspace_users wu JOIN users u ON u.id = wu.user_id
     WHERE wu.workspace_id = ? AND wu.role = 'ADMIN' AND wu.removed = 0 AND u.removed = 0 AND u.pending = 0 AND u.bot = 0`, workspaceId);
  return admins.length === 1 && admins[0]!.id === userId;
}

export function refuseLastAdmin(db: DB, workspaceId: number, userId: number): void {
  if (isLastAdmin(db, workspaceId, userId)) throw conflict('A workspace needs at least one admin', 'last_admin');
}

// The next place in a workspace's order of invites sent and decisions about its members. A counter,
// because two of them can share a second. Call it in the transaction that writes what it's for.
export function nextMemberSeq(db: DB, workspaceId: number): number {
  return one<{ s: number }>(db, 'UPDATE workspaces SET member_seq = member_seq + 1 WHERE id = ? RETURNING member_seq AS s', workspaceId)!.s;
}

// Call it whenever someone is removed or given another role. Every invite sent before then is beaten
// (inviteBeaten), also one to an address they confirm later, which nothing links to them yet. The open
// invites that are known to concern them go at once, and the team link changes if they may still hold
// it. Pass everyone one import takes out together, so that it changes once. left: they went themselves.
// claiming: they join with this, taking over an imported account, so they never held the link.
export function recordDecision(db: DB, workspaceId: number, userIds: number[], decision: 'removed' | 'left' | Role, claiming = false): void {
  const role = decision === 'removed' || decision === 'left' ? null : decision;
  for (const userId of userIds) {
    run(db, 'UPDATE workspace_users SET decided_seq = ? WHERE workspace_id = ? AND user_id = ?', nextMemberSeq(db, workspaceId), workspaceId, userId);
    const invites = [...cancelInvitesTo(db, workspaceId, userId), ...cancelInvitesFrom(db, workspaceId, userId, role)];
    if (invites.length) auditSystem(db, 'cancelInvites', { type: 'user', id: userId, workspaceId }, { reason: role ? 'role_changed' : 'removed', invites });
  }
  if (decision === 'removed') changeTeamLink(db, workspaceId, userIds, 'member_removed');
  if (decision === 'GUEST' && !claiming) changeTeamLink(db, workspaceId, userIds, 'made_guest');
}

// Gives the team a new link, which also ends the invites asked for with the old one, and says why in
// the audit log. Only people who joined could ever read the link: not an imported person still
// waiting, nor an agent. One that is switched off stays off. Someone who leaves by themselves changes
// nothing: nobody shut them out, and the link they know would take any other address anyway.
function changeTeamLink(db: DB, workspaceId: number, userIds: number[], reason: 'member_removed' | 'made_guest'): void {
  const users = all<{ id: number }>(db, 'SELECT id FROM users WHERE id IN (SELECT value FROM json_each(?)) AND pending = 0 AND bot = 0 ORDER BY id', JSON.stringify(userIds)).map((r) => r.id);
  if (!users.length) return;
  const changed = run(db, 'UPDATE workspaces SET invite_link_token = ? WHERE id = ? AND invite_link_token IS NOT NULL', newToken(), workspaceId).changes;
  if (changed) auditSystem(db, 'resetInviteLink', { type: 'workspace', id: workspaceId, workspaceId }, { reason, users });
}

// Whether this member was removed or given another role since the invite was last sent.
export const decidedSince = (db: DB, invite: InviteRow, userId: number): boolean =>
  !!one(db, 'SELECT 1 FROM workspace_users WHERE workspace_id = ? AND user_id = ? AND decided_seq >= ?', invite.workspace_id, userId, invite.sent_seq);

// Whether the person an invite is for was removed or given another role since. An account also
// answers for the imported ones waiting for its addresses, as in leftTeam.
export function inviteBeaten(db: DB, invite: InviteRow, userId: number): boolean {
  return !!one(db,
    `SELECT 1 FROM workspace_users wu JOIN users u ON u.id = wu.user_id
     WHERE wu.workspace_id = ? AND wu.decided_seq >= ? AND (u.id = ? OR (u.pending = 1 AND u.claim_email IN (
       SELECT email FROM users WHERE id = ? UNION ALL SELECT email FROM user_emails WHERE user_id = ?)))`,
    invite.workspace_id, invite.sent_seq, userId, userId, userId);
}

// The open invites to every address of theirs: the primary, confirmed extras, and the one an imported
// account waits for. Those asked for through the team link stay: they bring nobody back, change
// no role, and stop working once that link is reset.
function cancelInvitesTo(db: DB, workspaceId: number, userId: number): number[] {
  return all<{ id: number }>(db,
    `DELETE FROM invites WHERE workspace_id = ? AND accepted_at IS NULL AND invited_by IS NOT NULL AND email IN (
       SELECT email FROM users WHERE id = ? UNION ALL SELECT email FROM user_emails WHERE user_id = ?
       UNION ALL SELECT claim_email FROM users WHERE id = ? AND claim_email IS NOT NULL) RETURNING id`,
    workspaceId, userId, userId, userId).map((r) => r.id);
}

// The open invites they were the last to send, since one can go to a second address of their own: all
// of them on removal, and once they're a guest those that give a member's role. One that makes an admin
// stays in the list for another admin to resend, and works for nobody until then (openInvite). An
// admin's resend makes it theirs.
function cancelInvitesFrom(db: DB, workspaceId: number, userId: number, role: Role | null): number[] {
  const ended: Role[] = role === null ? ['ADMIN', 'USER', 'GUEST'] : role === 'GUEST' ? ['USER'] : [];
  return all<{ id: number }>(db,
    'DELETE FROM invites WHERE workspace_id = ? AND accepted_at IS NULL AND invited_by = ? AND role IN (SELECT value FROM json_each(?)) RETURNING id',
    workspaceId, userId, JSON.stringify(ended)).map((r) => r.id);
}

export function addWorkspaceMember(db: DB, workspaceId: number, userId: number, role: Role, claiming = false): void {
  tx(db, () => {
    const t = now();
    const before = one<{ role: Role; removed: number }>(db, 'SELECT role, removed FROM workspace_users WHERE workspace_id = ? AND user_id = ?', workspaceId, userId);
    if (role !== 'ADMIN') refuseLastAdmin(db, workspaceId, userId);
    // Whoever comes back starts from what this invite gives, not the channels and groups they were in
    // before: an import can still list them there, whether they were removed here or in Twist.
    if (before?.removed) {
      run(db, 'DELETE FROM channel_members WHERE user_id = ? AND channel_id IN (SELECT id FROM channels WHERE workspace_id = ?)', userId, workspaceId);
      run(db, 'DELETE FROM group_members WHERE user_id = ? AND group_id IN (SELECT id FROM groups WHERE workspace_id = ?)', userId, workspaceId);
    }
    run(db,
      `INSERT INTO workspace_users (workspace_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(workspace_id, user_id) DO UPDATE SET role = excluded.role, removed = 0, removed_here = 0, returned_here = max(returned_here, removed)`,
      workspaceId, userId, role, t);
    if (before && !before.removed && before.role !== role) recordDecision(db, workspaceId, [userId], role, claiming);
    const ws = getWorkspace(db, workspaceId);
    if (ws?.default_channel_id) {
      run(db, 'INSERT OR IGNORE INTO channel_members (channel_id, user_id, joined_at) VALUES (?, ?, ?)',
        ws.default_channel_id, userId, t);
    }
    markVisibleThreadsRead(db, workspaceId, userId);
  });
}
