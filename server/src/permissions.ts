import { hasScope, type Credential } from './auth/credentials.ts';
import { all, one, type DB } from './db/db.ts';
import type { AgentRow, ChannelRow, Role, UserRow } from './db/rows.ts';
import { forbidden, notFound } from './errors.ts';

const ROLE_RANK: Record<Role, number> = { GUEST: 0, USER: 1, ADMIN: 2 };

export function workspaceRole(db: DB, workspaceId: number, userId: number): Role | null {
  const row = one<{ role: Role }>(db,
    `SELECT wu.role FROM workspace_users wu JOIN users u ON u.id = wu.user_id AND u.removed = 0
     WHERE wu.workspace_id = ? AND wu.user_id = ? AND wu.removed = 0`, workspaceId, userId);
  return row?.role ?? null;
}

export function isAdmin(db: DB, workspaceId: number, userId: number): boolean {
  return workspaceRole(db, workspaceId, userId) === 'ADMIN';
}

export function requireRole(db: DB, workspaceId: number, userId: number, min: Role = 'GUEST'): Role {
  const role = workspaceRole(db, workspaceId, userId);
  if (!role) throw notFound('Workspace not found');
  if (ROLE_RANK[role] < ROLE_RANK[min]) throw forbidden(min === 'ADMIN' ? 'Admins only' : 'Guests cannot do this');
  return role;
}

// Admins install integrations; a member may once an admin turns Prevent members from installing
// integrations off (Twist's Security settings). Guests never may.
export function mayInstall(db: DB, workspaceId: number, userId: number): boolean {
  const role = workspaceRole(db, workspaceId, userId);
  if (role === 'ADMIN') return true;
  return role === 'USER' && one<{ v: number }>(db, 'SELECT prevent_integrations AS v FROM workspaces WHERE id = ?', workspaceId)?.v === 0;
}

export function workspaceUserIds(db: DB, workspaceId: number): number[] {
  return all<{ user_id: number }>(db,
    `SELECT wu.user_id FROM workspace_users wu JOIN users u ON u.id = wu.user_id AND u.removed = 0
     WHERE wu.workspace_id = ? AND wu.removed = 0`, workspaceId).map((r) => r.user_id);
}

const CHANNEL_VISIBLE = `((c.public = 1 AND wu.role != 'GUEST')
  OR EXISTS (SELECT 1 FROM channel_members m WHERE m.channel_id = c.id AND m.user_id = wu.user_id))`;

export function canSeeChannel(db: DB, userId: number, channelId: number): boolean {
  return !!one(db,
    `SELECT 1 FROM channels c
     JOIN workspace_users wu ON wu.workspace_id = c.workspace_id AND wu.user_id = ? AND wu.removed = 0
     JOIN users u ON u.id = wu.user_id AND u.removed = 0
     WHERE c.id = ? AND ${CHANNEL_VISIBLE}`, userId, channelId);
}

// The channels in a workspace someone can see now.
export function visibleChannelIds(db: DB, workspaceId: number, userId: number): number[] {
  return all<{ id: number }>(db,
    `SELECT c.id FROM channels c
     JOIN workspace_users wu ON wu.workspace_id = c.workspace_id AND wu.user_id = ? AND wu.removed = 0
     JOIN users u ON u.id = wu.user_id AND u.removed = 0
     WHERE c.workspace_id = ? AND ${CHANNEL_VISIBLE}`, userId, workspaceId).map((r) => r.id);
}

export function visibleUserIdsForChannel(db: DB, channelId: number): number[] {
  return all<{ user_id: number }>(db,
    `SELECT wu.user_id FROM channels c
     JOIN workspace_users wu ON wu.workspace_id = c.workspace_id AND wu.removed = 0
     JOIN users u ON u.id = wu.user_id AND u.removed = 0
     WHERE c.id = ? AND ${CHANNEL_VISIBLE}`, channelId).map((r) => r.user_id);
}

export function requireChannel(db: DB, userId: number, channelId: number): ChannelRow {
  const channel = one<ChannelRow>(db, 'SELECT * FROM channels WHERE id = ?', channelId);
  if (!channel || !canSeeChannel(db, userId, channelId)) throw notFound();
  return channel;
}

export function canSeeThread(db: DB, userId: number, threadId: number): boolean {
  const t = one<{ channel_id: number }>(db, 'SELECT channel_id FROM threads WHERE id = ? AND deleted = 0', threadId);
  return !!t && canSeeChannel(db, userId, t.channel_id);
}

export function visibleUserIdsForThread(db: DB, threadId: number): number[] {
  const t = one<{ channel_id: number }>(db, 'SELECT channel_id FROM threads WHERE id = ?', threadId);
  return t ? visibleUserIdsForChannel(db, t.channel_id) : [];
}

const CONVERSATION_MEMBERS = `SELECT cu.user_id FROM conversation_users cu
  JOIN conversations c ON c.id = cu.conversation_id
  JOIN workspace_users wu ON wu.workspace_id = c.workspace_id AND wu.user_id = cu.user_id AND wu.removed = 0
  JOIN users u ON u.id = cu.user_id AND u.removed = 0
  WHERE cu.conversation_id = ?`;

export function canSeeConversation(db: DB, userId: number, conversationId: number): boolean {
  return !!one(db, `${CONVERSATION_MEMBERS} AND cu.user_id = ?`, conversationId, userId);
}

export function visibleUserIdsForConversation(db: DB, conversationId: number): number[] {
  return all<{ user_id: number }>(db, CONVERSATION_MEMBERS, conversationId).map((r) => r.user_id);
}

// Who may see a person's email: an admin of a team they share and, when the person turned on
// Display email, anyone who is a member (not only a guest) of a team they share. The rest of their
// coworkers are returned here. The person always sees their own.
export function emailHiddenFrom(db: DB, userId: number): Set<number> {
  return new Set(all<{ user_id: number }>(db,
    `SELECT DISTINCT b.user_id FROM workspace_users a
     JOIN workspace_users b ON b.workspace_id = a.workspace_id AND b.removed = 0
     WHERE a.user_id = ? AND a.removed = 0 AND b.user_id != ?
       AND NOT EXISTS (SELECT 1 FROM workspace_users x
         JOIN workspace_users y ON y.workspace_id = x.workspace_id AND y.user_id = ? AND y.removed = 0
         WHERE x.user_id = b.user_id AND x.removed = 0
           AND (x.role = 'ADMIN' OR (x.role != 'GUEST' AND EXISTS (SELECT 1 FROM users u WHERE u.id = ? AND u.display_email = 1))))`,
    userId, userId, userId, userId).map((r) => r.user_id));
}

// The same rule for one viewer inside one workspace's people list.
export function emailShownIn(viewerRole: Role, person: Pick<UserRow, 'display_email'>): boolean {
  return viewerRole === 'ADMIN' || (viewerRole !== 'GUEST' && !!person.display_email);
}

// Whether a credential may carry colleagues' emails at all: a session or a
// personal token sees what the person sees, an OAuth app only with users:email, an agent never.
// The guest and channel-fence rules still apply on top.
export function credentialSeesEmails(user: Pick<UserRow, 'kind'>, credential: Credential | null | undefined): boolean {
  if (user.kind === 'agent' || credential?.kind === 'agk') return false;
  if (!credential || credential.kind === 'session' || credential.kind === 'pat') return true;
  return credential.kind === 'oat' && hasScope(credential, 'users:email');
}

export function coworkerIds(db: DB, userId: number): number[] {
  return all<{ user_id: number }>(db,
    `SELECT DISTINCT b.user_id FROM workspace_users a
     JOIN workspace_users b ON b.workspace_id = a.workspace_id AND b.removed = 0
     WHERE a.user_id = ? AND a.removed = 0`, userId).map((r) => r.user_id);
}

export type DispatchPlace = { channelId?: number; threadId?: number; conversationId?: number };

// Whether the agent can be given runs at all: it's active, and it isn't a plain app, which takes none.
export const canTakeRuns = (db: DB, agentId: number) =>
  one(db, `SELECT 1 FROM agents a JOIN users u ON u.id = a.user_id AND u.removed = 0 AND u.kind = 'agent' AND u.app = 0
    WHERE a.user_id = ? AND a.status = 'active'`, agentId) !== undefined;

// Whether a trigger in place may wake the agent: it can take runs and can see the place through the
// ordinary permission code (a new agent is a guest, so only channels it was added to), and the
// person who mentioned it (by, when there is one) passes its mention policy.
export function agentCanBeDispatched(db: DB, agentId: number, place: DispatchPlace, by?: number): boolean {
  const agent = one<Pick<AgentRow, 'workspace_id' | 'owner_id' | 'mention_policy'>>(db,
    'SELECT workspace_id, owner_id, mention_policy FROM agents WHERE user_id = ?', agentId);
  if (!agent || !canTakeRuns(db, agentId)) return false;
  const checks = [
    place.conversationId != null && (() => canSeeConversation(db, agentId, place.conversationId!)),
    place.threadId != null && (() => canSeeThread(db, agentId, place.threadId!)),
    place.channelId != null && (() => canSeeChannel(db, agentId, place.channelId!)),
  ].filter((c) => c !== false);
  if (!checks.length || !checks.every((see) => see())) return false;
  if (by === undefined) return true;
  if (by === agentId) return false;
  const role = workspaceRole(db, agent.workspace_id, by);
  if (!role) return false;
  if (agent.mention_policy === 'owner') return by === agent.owner_id;
  // Members means no guests. An agent counts as a member whatever its visibility: only a member or
  // an admin can have put it in the workspace, and agents hand work to one another.
  if (agent.mention_policy === 'members') return role !== 'GUEST' || one(db, "SELECT 1 FROM users WHERE id = ? AND kind = 'agent'", by) !== undefined;
  return true;
}
