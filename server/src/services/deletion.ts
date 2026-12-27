import { all, one, run, type DB } from '../db/db.ts';
import { revokeUserGrants } from '../auth/oauth.ts';
import { conflict, notFound } from '../errors.ts';
import { revokeCredentialIds, revokeMintedAgentKeys } from '../routes/credentials.ts';
import { releaseDepartingMember } from './agents.ts';
import { unindexWorkspace } from './search-index.ts';
import { getWorkspace, isLastAdmin, recordDecision } from './workspaces.ts';

export const DELETED_USER_NAME = 'Deleted user';

type Named = { id: number; name: string };

// What deleting this person's account would do to each team they're in. A team where they're the
// only admin and other people remain blocks it; a team where nobody else is left goes with them.
export function accountDeletionImpact(db: DB, userId: number): { blockedBy: Named[]; willDelete: Named[] } {
  const memberships = all<{ id: number; name: string; role: string }>(db,
    `SELECT w.id, w.name, wu.role FROM workspace_users wu JOIN workspaces w ON w.id = wu.workspace_id
     WHERE wu.user_id = ? AND wu.removed = 0 ORDER BY w.id`, userId);
  const blockedBy: Named[] = [];
  const willDelete: Named[] = [];
  for (const m of memberships) {
    if (m.role !== 'ADMIN') continue;
    if (!isLastAdmin(db, m.id, userId)) continue;
    const otherPeople = one<{ n: number }>(db,
      `SELECT count(*) AS n FROM workspace_users wu JOIN users u ON u.id = wu.user_id AND u.kind = 'human' AND u.removed = 0
       WHERE wu.workspace_id = ? AND wu.removed = 0 AND wu.user_id != ?`, m.id, userId)!.n;
    (otherPeople > 0 ? blockedBy : willDelete).push({ id: m.id, name: m.name });
  }
  return { blockedBy, willDelete };
}

// Everything that has to happen outside the transaction once it commits.
export type Aftermath = {
  paths: string[]; // files to unlink, relative to the data directory
  hashes: string[]; // credentials whose live sockets to close
  paused: { workspaceId: number; agentId: number }[];
  directMessages: { workspaceId: number; conversationId: number; other: number }[];
  departed: { workspaceId: number; remaining: number[] }[];
  deleted: { id: number; name: string; members: number[] }[];
};

const empty = (): Aftermath => ({ paths: [], hashes: [], paused: [], directMessages: [], departed: [], deleted: [] });

const inList = (ids: number[]) => JSON.stringify(ids);

// Removes a team and everything in it. The caller runs this inside one transaction and unlinks
// the returned paths and closes the returned sockets after it commits.
export function deleteWorkspaceRows(db: DB, workspaceId: number, into: Aftermath = empty()): Aftermath {
  const ws = getWorkspace(db, workspaceId);
  if (!ws) throw notFound('Workspace not found');
  const members = all<{ user_id: number }>(db,
    "SELECT wu.user_id FROM workspace_users wu JOIN users u ON u.id = wu.user_id AND u.kind = 'human' WHERE wu.workspace_id = ? AND wu.removed = 0", workspaceId)
    .map((r) => r.user_id);
  // Agents and integrations belong to one team, so their user rows go with it. A person never does.
  const bots = all<{ id: number }>(db,
    `SELECT u.id FROM users u WHERE u.kind != 'human' AND (
       u.id IN (SELECT user_id FROM agents WHERE workspace_id = ?)
       OR u.id IN (SELECT user_id FROM incoming_webhooks WHERE workspace_id = ? AND user_id IS NOT NULL)
       OR (u.id IN (SELECT user_id FROM workspace_users WHERE workspace_id = ?)
           AND NOT EXISTS (SELECT 1 FROM workspace_users o WHERE o.user_id = u.id AND o.workspace_id != ?)))`,
    workspaceId, workspaceId, workspaceId, workspaceId).map((r) => r.id);

  into.hashes.push(...all<{ token_hash: string }>(db,
    'SELECT token_hash FROM credentials WHERE revoked_at IS NULL AND (workspace_id = ? OR user_id IN (SELECT value FROM json_each(?)))',
    workspaceId, inList(bots)).map((r) => r.token_hash));
  into.paths.push(...all<{ path: string }>(db,
    `SELECT path FROM files WHERE workspace_id = ?
     OR id = (SELECT avatar_file_id FROM workspaces WHERE id = ?)
     OR id IN (SELECT avatar_file_id FROM users WHERE id IN (SELECT value FROM json_each(?)) AND avatar_file_id IS NOT NULL)`,
    workspaceId, workspaceId, inList(bots)).map((r) => r.path));
  into.paths.push(...all<{ result_path: string }>(db,
    'SELECT result_path FROM jobs WHERE workspace_id = ? AND result_path IS NOT NULL', workspaceId).map((r) => r.result_path));

  run(db, 'DELETE FROM files WHERE id = (SELECT avatar_file_id FROM workspaces WHERE id = ?)', workspaceId);
  run(db, 'DELETE FROM files WHERE id IN (SELECT avatar_file_id FROM users WHERE id IN (SELECT value FROM json_each(?)) AND avatar_file_id IS NOT NULL)', inList(bots));
  // Tables that point at the team without a foreign key to it.
  run(db,
    `DELETE FROM reactions WHERE
       (target_type = 'thread' AND target_id IN (SELECT id FROM threads WHERE workspace_id = ?))
       OR (target_type = 'comment' AND target_id IN (SELECT id FROM comments WHERE workspace_id = ?))
       OR (target_type = 'message' AND target_id IN (SELECT id FROM conversation_messages WHERE workspace_id = ?))`,
    workspaceId, workspaceId, workspaceId);
  unindexWorkspace(db, workspaceId);
  for (const table of ['shortcuts', 'saved_items', 'twist_user_state', 'twist_oauth_states', 'import_jobs', 'jobs', 'audit_log']) {
    run(db, `DELETE FROM ${table} WHERE workspace_id = ?`, workspaceId);
  }
  run(db, 'DELETE FROM budget_usage WHERE subject = ? OR subject IN (SELECT \'agent:\' || value FROM json_each(?))', `workspace:${workspaceId}`, inList(bots));
  run(db, 'DELETE FROM users WHERE id IN (SELECT value FROM json_each(?))', inList(bots));
  // The rest (channels, threads, comments, conversations, messages, files, groups, invites, webhooks,
  // agents, runs, grants, email-in addresses, the Twist sync config and its stored secrets) goes by cascade, and the
  // event log and import map by trigger.
  run(db, 'DELETE FROM workspaces WHERE id = ?', workspaceId);
  into.deleted.push({ id: workspaceId, name: ws.name, members });
  return into;
}

// Ends a person's account. Their posts stay, shown as a deleted user. The caller runs this inside
// one transaction and finishes the Aftermath once it commits.
export function deleteAccountRows(db: DB, userId: number): Aftermath {
  const { blockedBy, willDelete } = accountDeletionImpact(db, userId);
  if (blockedBy.length) {
    const names = blockedBy.map((w) => w.name).join(', ');
    throw conflict(`You're the only admin of ${names}. Make someone else an admin or delete the team first.`, 'last_admin');
  }
  const out = empty();
  for (const w of willDelete) deleteWorkspaceRows(db, w.id, out);
  const gone = new Set(willDelete.map((w) => w.id));

  const memberships = all<{ workspace_id: number }>(db,
    'SELECT workspace_id FROM workspace_users WHERE user_id = ? AND removed = 0', userId).map((r) => r.workspace_id).filter((id) => !gone.has(id));
  for (const workspaceId of memberships) {
    const remaining = all<{ user_id: number }>(db,
      'SELECT user_id FROM workspace_users WHERE workspace_id = ? AND removed = 0 AND user_id != ?', workspaceId, userId).map((r) => r.user_id);
    for (const dm of all<{ conversation_id: number; other: number }>(db,
      `SELECT cu.conversation_id, o.user_id AS other FROM conversation_users cu
       JOIN conversations c ON c.id = cu.conversation_id AND c.workspace_id = ?
       JOIN conversation_users o ON o.conversation_id = cu.conversation_id AND o.user_id != cu.user_id
       WHERE cu.user_id = ? AND (SELECT count(*) FROM conversation_users n WHERE n.conversation_id = cu.conversation_id) = 2`, workspaceId, userId)) {
      out.directMessages.push({ workspaceId, conversationId: dm.conversation_id, other: dm.other });
    }
    run(db, 'UPDATE workspace_users SET removed = 1, removed_here = 1, returned_here = 0 WHERE workspace_id = ? AND user_id = ?', workspaceId, userId);
    recordDecision(db, workspaceId, [userId], 'left');
    // Recurring threads they set up stop posting; an admin can still see and stop them.
    run(db, "UPDATE recurring_threads SET next_at = NULL, paused_reason = 'author_removed' WHERE workspace_id = ? AND author_id = ? AND next_at IS NOT NULL",
      workspaceId, userId);
    const released = releaseDepartingMember(db, workspaceId, userId);
    out.hashes.push(...released.hashes);
    out.paused.push(...released.paused.map((agentId) => ({ workspaceId, agentId })));
    run(db, 'DELETE FROM channel_members WHERE user_id = ? AND channel_id IN (SELECT id FROM channels WHERE workspace_id = ?)', userId, workspaceId);
    run(db, 'DELETE FROM group_members WHERE user_id = ? AND group_id IN (SELECT id FROM groups WHERE workspace_id = ?)', userId, workspaceId);
    out.departed.push({ workspaceId, remaining });
  }

  out.hashes.push(...all<{ token_hash: string }>(db, 'SELECT token_hash FROM sessions WHERE user_id = ?', userId).map((r) => r.token_hash));
  out.hashes.push(...all<{ token_hash: string }>(db, 'SELECT token_hash FROM api_tokens WHERE user_id = ?', userId).map((r) => r.token_hash));
  out.hashes.push(...revokeCredentialIds(db, all<{ id: number }>(db,
    'SELECT id FROM credentials WHERE user_id = ? AND revoked_at IS NULL', userId).map((r) => r.id)));
  out.hashes.push(...revokeUserGrants(db, userId));
  out.hashes.push(...revokeMintedAgentKeys(db, userId).hashes);

  const avatar = one<{ id: string; path: string }>(db,
    `SELECT f.id, f.path FROM users u JOIN files f ON f.id = u.avatar_file_id AND f.workspace_id IS NULL
     WHERE u.id = ? AND NOT EXISTS (SELECT 1 FROM users o WHERE o.avatar_file_id = f.id AND o.id != u.id)`, userId);
  run(db,
    `UPDATE users SET email = ?, name = ?, short_name = '', password_hash = NULL, avatar_file_id = NULL, profession = '', about = '', contact = '',
       display_email = 0, removed = 1, pending = 0, claim_email = NULL, claim_legacy = 0, away_type = NULL, away_from = NULL, away_to = NULL,
       snooze_until = NULL, dnd = NULL WHERE id = ?`, `deleted-${userId}@deleted.invalid`, DELETED_USER_NAME, userId);
  if (avatar) {
    run(db, 'DELETE FROM files WHERE id = ?', avatar.id);
    out.paths.push(avatar.path);
  }
  run(db, 'DELETE FROM user_blocks WHERE blocker_id = ? OR blocked_id = ?', userId, userId);
  run(db, 'DELETE FROM follow_ups WHERE assignee_id = ? OR creator_id = ?', userId, userId);
  for (const table of ['sessions', 'api_tokens', 'password_resets', 'email_changes', 'email_additions', 'user_emails', 'known_devices', 'push_subscriptions',
    'notification_settings', 'notification_digest', 'inbox_settings', 'inbox_triage', 'shortcuts', 'scheduled_posts', 'saved_items', 'poll_votes', 'twist_user_tokens', 'twist_user_state', 'twist_oauth_states', 'butler_plan_nonces',
    'user_logins', 'sign_in_attempts']) {
    run(db, `DELETE FROM ${table} WHERE user_id = ?`, userId);
  }  return out;
}

