import type { Boundary } from '../api/boundary.ts';
import { eventLogFor } from './event-log.ts';
import { addEndpointCheck, disableEndpointsWhere } from './webhook-delivery.ts';
import { revokeWorkspaceGrants } from '../auth/oauth.ts';
import { revokeCredentialIds } from '../routes/credentials.ts';
import { problem } from '../api/problems.ts';
import type { Credential, Surface } from '../auth/credentials.ts';
import { all, getSetting, nextId, now, one, run, setSetting, tx, type DB } from '../db/db.ts';
import type { AgentRow, MentionPolicy, Role, UserRow } from '../db/rows.ts';
import { isAdmin } from '../permissions.ts';
import { markChannelThreadsRead } from './notify.ts';
import { avatarFileUrl, isAiUser, userJson } from './serialize.ts';

// Agents are users (API-SPEC 3.2): a users row with kind 'agent', a workspace membership whose
// role sets what it sees, and an agents row with its owner and settings. The permission code
// treats it like anyone else; a new agent is a guest, so it sees only what it's added to.

export const MENTION_POLICIES = ['anyone', 'members', 'owner'] as const satisfies readonly MentionPolicy[];
// Guests can't wake an agent until its owner or an admin opens the policy up.
export const DEFAULT_MENTION_POLICY: MentionPolicy = 'members';
export const VISIBILITIES = ['guest', 'member'] as const;
export type Visibility = (typeof VISIBILITIES)[number];
const ROLE_OF: Record<Visibility, Role> = { guest: 'GUEST', member: 'USER' };

export type AuthorStamp = { ai: boolean; viaClientId: number | null };

// How an app that connects says it's an AI agent: it uses the tools at /mcp, or it asks to take runs.
// Any other app, like a website or a form, is a plain app.
export const saysItsAnAgent = (scopes: readonly string[], resources: readonly string[]) => resources.includes('mcp') || scopes.includes('runs:write');

// What a write through this credential records on the post (threads, comments and messages carry
// ai and via_client_id). An agent's posts follow the agent. A person's are AI-written when an
// assistant acts as them: through /mcp, or an app that takes runs. OAuth also names the app; a
// person's own PAT over REST and a session are the person.
export function authorStamp(author: Pick<UserRow, 'kind' | 'app'>, credential: Credential | null, surface: Surface = credential?.surface ?? 'api'): AuthorStamp {
  if (!credential) return { ai: false, viaClientId: null };
  const oauth = credential.kind === 'oat' || credential.kind === 'ort';
  const ai = author.kind === 'agent' ? isAiUser(author) : surface === 'mcp' || (oauth && saysItsAnAgent(credential.scopes, credential.resources));
  return { ai, viaClientId: credential.clientId ?? null };
}

// Whether a live key someone made for the agent in settings sets it up as one.
const hasAgentKey = (db: DB, agentId: number) =>
  all<{ scopes: string; resource: string }>(db, "SELECT scopes, resource FROM credentials WHERE user_id = ? AND kind = 'agk' AND revoked_at IS NULL", agentId)
    .some((k) => saysItsAnAgent(k.scopes.split(' '), k.resource.split(' ')));

// Records whether an installed app is an AI agent or a plain app, from what it asked for just now:
// the badge people see, and whether it can be given runs. Returns whether it's an agent.
export function markInstalled(db: DB, agentId: number, asked: { scopes: readonly string[]; resource: string }): boolean {
  const isAgent = saysItsAnAgent(asked.scopes, [asked.resource]) || hasAgentKey(db, agentId);
  run(db, 'UPDATE users SET app = ? WHERE id = ?', isAgent ? 0 : 1, agentId);
  return isAgent;
}

export type PostTable = 'threads' | 'comments' | 'conversation_messages';

// Records authorStamp's verdict on a post just written or edited. Nothing to write for a person's own
// post, and an edit through a plain app leaves an AI-written one marked.
export function writeAuthorStamp(db: DB, table: PostTable, id: number, stamp: AuthorStamp | undefined): void {
  if (!stamp || (!stamp.ai && stamp.viaClientId == null)) return;
  run(db, `UPDATE ${table} SET ai = max(ai, ?), via_client_id = ? WHERE id = ?`, stamp.ai ? 1 : 0, stamp.viaClientId, id);
}

// What post JSON says about authorship: the flag, the app's id and its name for "via {app}".
export function postAuthorship(db: DB | null, row: object): { ai: boolean; viaClientId: number | null; via: string | null } {
  const r = row as { ai?: number; via_client_id?: number | null };
  const viaClientId = r.via_client_id ?? null;
  const via = db && viaClientId != null ? one<{ name: string }>(db, 'SELECT name FROM oauth_clients WHERE id = ?', viaClientId)?.name ?? null : null;
  return { ai: r.ai === 1, viaClientId, via };
}

type AgentWithUser = AgentRow & { user: UserRow; role: Role; last_active_at: number | null };

export function getAgent(db: DB, agentId: number): AgentWithUser | undefined {
  const a = one<AgentRow>(db, 'SELECT * FROM agents WHERE user_id = ?', agentId);
  if (!a) return undefined;
  const user = one<UserRow>(db, "SELECT * FROM users WHERE id = ? AND kind = 'agent' AND removed = 0", agentId);
  const role = one<{ role: Role }>(db, 'SELECT role FROM workspace_users WHERE workspace_id = ? AND user_id = ? AND removed = 0', a.workspace_id, agentId)?.role;
  // Last activity is the last time one of its keys was used (credentials record it once a minute).
  const lastActive = one<{ at: number | null }>(db, 'SELECT max(last_used_at) AS at FROM credentials WHERE user_id = ?', agentId)?.at ?? null;
  return user && role ? { ...a, user, role, last_active_at: lastActive } : undefined;
}

export const canManageAgent = (db: DB, agent: Pick<AgentRow, 'owner_id' | 'workspace_id'>, userId: number) =>
  agent.owner_id === userId || isAdmin(db, agent.workspace_id, userId);

export function agentJson(a: AgentWithUser) {
  return {
    object: 'agent' as const,
    id: a.user_id,
    workspaceId: a.workspace_id,
    ownerId: a.owner_id,
    name: a.user.name,
    shortName: a.user.short_name,
    avatarUrl: a.user.avatar_file_id ? avatarFileUrl(a.user.avatar_file_id) : null,
    description: a.description,
    modelLabel: a.model_label,
    homepageUrl: a.homepage_url,
    delivery: a.delivery,
    mentionPolicy: a.mention_policy,
    status: a.status,
    // An admin can still make an agent an admin through the members list; say so rather than hide it.
    visibility: (a.role === 'GUEST' ? 'guest' : a.role === 'USER' ? 'member' : 'admin') as Visibility | 'admin',
    createdAt: a.created_at,
    lastActiveAt: a.last_active_at,
    user: userJson(a.user, false),
  };
}

const memberCreateKey = (workspaceId: number) => `workspace:${workspaceId}:members_create_agents`;

export const membersCanCreateAgents = (db: DB, workspaceId: number) => getSetting(db, memberCreateKey(workspaceId)) === '1';

export const setMembersCanCreateAgents = (db: DB, workspaceId: number, allowed: boolean) =>
  setSetting(db, memberCreateKey(workspaceId), allowed ? '1' : '0');

export type NewAgent = {
  workspaceId: number;
  ownerId: number;
  createdBy?: number;
  name: string;
  shortName?: string;
  description?: string;
  modelLabel?: string;
  homepageUrl?: string | null;
  mentionPolicy?: MentionPolicy;
  visibility?: Visibility;
  channelIds?: readonly number[];
};

// Agents have no password and can't sign in; the placeholder address satisfies users.email.
export function createAgentRecord(db: DB, o: NewAgent): number {
  return tx(db, () => {
    const id = nextId(db, 'users');
    const t = now();
    run(db, "INSERT INTO users (id, email, name, short_name, password_hash, bot, kind, created_at) VALUES (?, ?, ?, ?, NULL, 1, 'agent', ?)",
      id, `agent-${id}@agents.invalid`, o.name, o.shortName ?? (o.name.split(/\s+/)[0] || o.name), t);
    run(db, 'INSERT INTO workspace_users (workspace_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)', o.workspaceId, id, ROLE_OF[o.visibility ?? 'guest'], t);
    run(db,
      `INSERT INTO agents (user_id, workspace_id, owner_id, description, model_label, homepage_url, mention_policy, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, o.workspaceId, o.ownerId, o.description ?? '', o.modelLabel ?? '', o.homepageUrl ?? null, o.mentionPolicy ?? DEFAULT_MENTION_POLICY, o.createdBy ?? o.ownerId, t);
    for (const channelId of o.channelIds ?? []) {
      run(db, 'INSERT OR IGNORE INTO channel_members (channel_id, user_id, joined_at) VALUES (?, ?, ?)', channelId, id, t);
      markChannelThreadsRead(db, channelId, [id]);
    }
    return id;
  });
}

export const roleForVisibility = (v: Visibility): Role => ROLE_OF[v];

// Token hashes of the agent's live credentials, so a pause can close its sockets and streams.
export const liveCredentialHashes = (db: DB, agentId: number) =>
  all<{ token_hash: string }>(db, 'SELECT token_hash FROM credentials WHERE user_id = ? AND revoked_at IS NULL', agentId).map((r) => r.token_hash);

// When someone leaves a workspace, what they could steer there stops with them, in the caller's
// transaction: their agents pause with no owner (an admin can take them over), the agent keys they
// minted there and the apps they connected to it alone are revoked, and the webhook endpoints they set up, or
// that their agents own, are disabled. Returns the paused agents and the token hashes whose sockets
// the caller should close.
export function releaseDepartingMember(db: DB, workspaceId: number, userId: number): { paused: number[]; hashes: string[] } {
  const paused = all<{ user_id: number }>(db, 'SELECT user_id FROM agents WHERE workspace_id = ? AND owner_id = ?', workspaceId, userId).map((r) => r.user_id);
  run(db, "UPDATE agents SET owner_id = NULL, status = 'paused' WHERE workspace_id = ? AND owner_id = ?", workspaceId, userId);
  const keys = all<{ id: number }>(db,
    "SELECT id FROM credentials WHERE kind = 'agk' AND workspace_id = ? AND created_by = ? AND revoked_at IS NULL", workspaceId, userId).map((r) => r.id);
  const hashes = [...revokeWorkspaceGrants(db, workspaceId, userId), ...revokeCredentialIds(db, keys)];
  disableEndpointsWhere(db, 'workspace_id = ? AND (created_by = ? OR owner_user_id = ? OR owner_user_id IN (SELECT value FROM json_each(?)))',
    [workspaceId, userId, userId, JSON.stringify(paused)], 'member_removed');
  for (const agentId of paused) hashes.push(...liveCredentialHashes(db, agentId));
  return { paused, hashes };
}

const pausedProblem = () => problem('forbidden', { code: 'agent_paused', detail: 'This agent is paused' });

export const isPausedAgent = (db: DB, userId: number) =>
  one<{ status: string }>(db, 'SELECT status FROM agents WHERE user_id = ?', userId)?.status === 'paused';

// Who answers for what an agent queued: its owner, or the workspace's admins when it has none (its
// owner left). A person answers for their own.
export const agentOwner = (db: DB, id: number) => one<{ owner_id: number | null }>(db, 'SELECT owner_id FROM agents WHERE user_id = ?', id)?.owner_id ?? null;
export function responsibleFor(db: DB, workspaceId: number, userId: number): number[] {
  if (one<{ kind: string }>(db, 'SELECT kind FROM users WHERE id = ?', userId)?.kind !== 'agent') return [userId];
  const owner = agentOwner(db, userId);
  if (owner !== null) return [owner];
  return all<{ user_id: number }>(db,
    "SELECT user_id FROM workspace_users WHERE workspace_id = ? AND role = 'ADMIN' AND removed = 0", workspaceId).map((r) => r.user_id);
}

// The key a queued post is made with, when an agent makes it. A person's queue is their own,
// whatever token or app they used, so revoking one leaves it alone.
export const queuedWith = (user: Pick<UserRow, 'kind'>, credential: Credential | null) =>
  (user.kind === 'agent' && credential && credential.kind !== 'session' ? credential.id : null);

export type AgentHold = 'agent_paused' | 'credential_revoked';

// Why an agent's queued post must wait when its time comes, checked then because pausing the agent
// or revoking its key only stops new calls. A rotated key hands over to its replacement, so the
// newest of its family counts too. A post with no key on record needs the agent to have one left.
export function agentHold(db: DB, user: Pick<UserRow, 'id' | 'kind'>, credentialId: number | null): AgentHold | null {
  if (user.kind !== 'agent') return null;
  if (isPausedAgent(db, user.id)) return 'agent_paused';
  if (credentialId === null) {
    return one(db, 'SELECT 1 FROM credentials WHERE user_id = ? AND revoked_at IS NULL', user.id) ? null : 'credential_revoked';
  }
  const key = one<{ family: number; revoked_at: number | null }>(db,
    'SELECT coalesce(family_id, id) AS family, revoked_at FROM credentials WHERE id = ?', credentialId);
  if (!key || key.revoked_at !== null) return 'credential_revoked';
  const newest = one<{ revoked_at: number | null }>(db, 'SELECT revoked_at FROM credentials WHERE family_id = ? ORDER BY id DESC LIMIT 1', key.family);
  return newest && newest.revoked_at !== null ? 'credential_revoked' : null;
}

// A paused agent's credentials are refused on every registry operation, and its sockets and
// streams close on the next delivery or sweep and can't reopen. Its keys stay valid for when it resumes.
export function installAgentChecks(boundary: Boundary): void {
  boundary.addCheck(({ credential }) =>
    credential.kind !== 'session' && isPausedAgent(boundary.db, credential.userId) ? { outcome: 'deny', problem: pausedProblem() } : undefined);
  eventLogFor(boundary.db).addCredentialCheck((credential) => credential.kind === 'session' || !isPausedAgent(boundary.db, credential.userId));
}

// A paused agent's webhook deliveries are dropped rather than sent (P10's per-attempt check).
addEndpointCheck((db, ep) => !isPausedAgent(db, ep.owner_user_id));
