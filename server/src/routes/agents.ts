import { z } from 'zod';
import { noteAudit } from '../api/audit.ts';
import { problem } from '../api/problems.ts';
import { defineRoute } from '../api/registry.ts';
import { channelFenced, issueCredential, SCOPES, type Credential } from '../auth/credentials.ts';
import { FRESH_OPERATIONS } from '../auth/fresh.ts';
import { all, now, one, run, type DB } from '../db/db.ts';
import type { UserRow } from '../db/rows.ts';
import type { Deps } from '../http.ts';
import { canSeeChannel, isAdmin, workspaceRole } from '../permissions.ts';
import {
  agentJson, canManageAgent, createAgentRecord, getAgent, liveCredentialHashes, MENTION_POLICIES, membersCanCreateAgents,
  roleForVisibility, saysItsAnAgent, setMembersCanCreateAgents, VISIBILITIES,
} from '../services/agents.ts';
import { budgetSchema, setWorkspaceBudget, storedBudget, usageReport, workspaceBudget, workspaceUsage } from '../services/budgets.ts';
import { isHttpUrl } from '../services/content.ts';
import { linkFiles } from '../services/files.ts';
import { markNewlyPublicThreadsRead } from '../services/notify.ts';
import { userJson } from '../services/serialize.ts';
import { credentialJson, credentialSchema, issuedCredentialSchema, LIFETIME_DAYS, refuseFencedAdmin, revokeCredentialIds, rotateCredential, type CredentialRow } from './credentials.ts';

// Agents and their keys (API-SPEC 3.2, P6). Admins create agents, and members too when the
// workspace allows it; keys come only from a fresh session of the agent's owner or an admin.

const DAY = 86400;
FRESH_OPERATIONS.add('createAgentCredential');
FRESH_OPERATIONS.add('rotateAgentCredential');

const forbidden = (code: string, detail: string) => problem('forbidden', { code, detail, legacy: { status: 403, code: 'forbidden', message: detail } });

// An agent's channels, visibility and owner reach past any channel list, so a credential limited to
// channels manages no agents.
const refuseFenced = (credential: Credential | null) => {
  if (credential && channelFenced(credential)) throw forbidden('channel_limited', "A credential limited to channels can't manage agents");
};
const notFound = () => problem('not-found', { detail: 'Agent not found' });
const invalid = (pointer: string, detail: string, code: string) => problem('validation', {
  detail: '1 field failed validation',
  errors: [{ pointer, detail, code }],
  legacy: { status: 400, code: 'validation_error', message: `${pointer.slice(1).replace(/\//g, '.')}: ${detail}` },
});

const wsParams = z.object({ ws: z.coerce.number().int().positive() });
const idParams = z.object({ id: z.coerce.number().int().positive() });
const credParams = z.object({ id: z.coerce.number().int().positive(), credentialId: z.coerce.number().int().positive() });
const homepage = z.string().trim().max(2048).regex(/^https?:\/\//i, { message: 'Must be an http(s) URL', abort: true }).refine(isHttpUrl, 'Must be an http(s) URL').nullable();

// The agent as the caller may see it: 404 when it doesn't exist or sits in a workspace the caller isn't in.
function visibleAgent(db: DB, user: UserRow, id: number) {
  const agent = getAgent(db, id);
  if (!agent || !workspaceRole(db, agent.workspace_id, user.id)) throw notFound();
  return agent;
}

// Owners and admins manage an agent; everyone else gets the same 404 as a missing one.
function managedAgent(db: DB, user: UserRow, id: number) {
  const agent = visibleAgent(db, user, id);
  if (!canManageAgent(db, agent, user.id)) throw notFound();
  return agent;
}

function checkChannels(db: DB, user: UserRow, workspaceId: number, ids: readonly number[] | null | undefined, pointer: string) {
  const unique = ids ? [...new Set(ids)] : null;
  for (const [i, channelId] of (unique ?? []).entries()) {
    const ws = one<{ workspace_id: number }>(db, 'SELECT workspace_id FROM channels WHERE id = ?', channelId)?.workspace_id;
    if (ws !== workspaceId || !canSeeChannel(db, user.id, channelId)) {
      throw invalid(`${pointer}/${i}`, "That channel isn't in this workspace or you can't see it", 'not_visible');
    }
  }
  return unique;
}

// An owner is a person who's a member (not a guest) of the agent's workspace; only an admin names
// someone other than themselves.
function checkOwner(db: DB, user: UserRow, workspaceId: number, ownerId: number | undefined) {
  if (ownerId === undefined || ownerId === user.id) return;
  if (!isAdmin(db, workspaceId, user.id)) throw forbidden('admins_only', 'Only an admin can make someone else the owner');
  const owner = one<{ kind: string }>(db, 'SELECT kind FROM users WHERE id = ? AND removed = 0', ownerId);
  const role = workspaceRole(db, workspaceId, ownerId);
  if (owner?.kind !== 'human' || !role || role === 'GUEST') throw invalid('/ownerId', 'The owner must be a member of this workspace', 'not_a_member');
}

// Links an uploaded image to the workspace, so every member can load it, and makes it the agent's avatar.
function setAvatar(db: DB, user: UserRow, agentId: number, workspaceId: number, fileId: string | null) {
  if (fileId !== null) {
    const [file] = linkFiles(db, 'workspace', workspaceId, [fileId], user.id);
    if (!file?.mime.startsWith('image/')) throw invalid('/avatarFileId', 'The avatar must be an image', 'not_an_image');
  }
  run(db, 'UPDATE users SET avatar_file_id = ? WHERE id = ?', fileId, agentId);
}

const ownKey = (db: DB, agentId: number, credentialId: number) =>
  one<CredentialRow>(db, "SELECT * FROM credentials WHERE id = ? AND user_id = ? AND kind = 'agk' AND revoked_at IS NULL", credentialId, agentId);

export function announce(deps: Deps, agentId: number, type: 'agent.created' | 'agent.updated') {
  const agent = getAgent(deps.db, agentId)!;
  deps.events.toWorkspace(agent.workspace_id, 'workspace.users_updated', { userId: agentId, role: agent.role, user: userJson(agent.user, false) });
  deps.events.toWorkspace(agent.workspace_id, type, { agent: agentJson(agent) });
  return agent;
}

export default [
  defineRoute({
    operationId: 'listAgents',
    method: 'GET',
    path: '/workspaces/:ws/agents',
    summary: "List the workspace's agents",
    tags: ['agents'],
    scopes: ['users:read'],
    stability: 'beta',
    params: wsParams,
    handler: ({ deps, input, user, authorize }) => {
      const ws = input.params.ws;
      authorize({ workspaceId: ws });
      if (!workspaceRole(deps.db, ws, user!.id)) throw problem('not-found', { detail: 'Workspace not found' });
      const ids = all<{ user_id: number }>(deps.db, 'SELECT user_id FROM agents WHERE workspace_id = ? ORDER BY user_id', ws);
      const data = ids.flatMap((r) => {
        const a = getAgent(deps.db, r.user_id);
        return a ? [agentJson(a)] : [];
      });
      return { body: { object: 'list', data, nextCursor: null } };
    },
  }),

  defineRoute({
    operationId: 'createAgent',
    method: 'POST',
    path: '/workspaces/:ws/agents',
    summary: 'Create an agent owned by the caller',
    tags: ['agents'],
    scopes: ['agents:admin'],
    stability: 'beta',
    params: wsParams,
    problems: ['forbidden', 'not-found', 'validation'],
    body: z.object({
      name: z.string().trim().min(1).max(100),
      shortName: z.string().trim().min(1).max(50).optional(),
      description: z.string().trim().max(1000).optional(),
      modelLabel: z.string().trim().max(100).optional(),
      homepageUrl: homepage.optional(),
      mentionPolicy: z.enum(MENTION_POLICIES).optional(),
      visibility: z.enum(VISIBILITIES).optional(),
      channelIds: z.array(z.number().int().positive()).max(200).optional(),
      ownerId: z.number().int().positive().optional(),
      avatarFileId: z.string().min(1).max(64).optional(),
    }),
    handler: ({ deps, input, user, credential, authorize, mutate, requestId }) => {
      const { db } = deps;
      const ws = input.params.ws;
      const b = input.body;
      refuseFenced(credential);
      authorize({ workspaceId: ws });
      const role = workspaceRole(db, ws, user!.id);
      if (!role) throw problem('not-found', { detail: 'Workspace not found' });
      if (user!.kind !== 'human') throw forbidden('agents_cannot_create_agents', 'Only people create agents');
      if (role === 'GUEST') throw forbidden('guests_cannot_create_agents', "Guests can't create agents");
      if (role !== 'ADMIN' && !membersCanCreateAgents(db, ws)) throw forbidden('admins_only', 'Only admins can create agents in this workspace');
      if (b.visibility === 'member' && role !== 'ADMIN') throw forbidden('admins_only', 'Only an admin can give an agent member visibility');
      const channelIds = checkChannels(db, user!, ws, b.channelIds, '/channelIds') ?? [];
      checkOwner(db, user!, ws, b.ownerId);
      const id = mutate({ type: 'agent', workspaceId: ws }, () => {
        const agentId = createAgentRecord(db, { ...b, workspaceId: ws, ownerId: b.ownerId ?? user!.id, createdBy: user!.id, channelIds });
        if (b.avatarFileId) setAvatar(db, user!, agentId, ws, b.avatarFileId);
        noteAudit(requestId, { targetType: 'agent', targetId: agentId, workspaceId: ws });
        announce(deps, agentId, 'agent.created');
        return agentId;
      });
      return { status: 201, body: { agent: agentJson(getAgent(db, id)!) } };
    },
  }),

  defineRoute({
    operationId: 'getAgent',
    versioned: 'agents',
    method: 'GET',
    path: '/agents/:id',
    summary: 'Read an agent',
    tags: ['agents'],
    scopes: ['users:read'],
    stability: 'beta',
    params: idParams,
    problems: ['not-found'],
    handler: ({ deps, input, user, authorize }) => {
      const agent = visibleAgent(deps.db, user!, input.params.id);
      authorize({ type: 'agent', id: agent.user_id, workspaceId: agent.workspace_id });
      return { body: { agent: agentJson(agent) } };
    },
  }),

  defineRoute({
    operationId: 'updateAgent',
    versioned: 'agents',
    method: 'PATCH',
    path: '/agents/:id',
    summary: "Change an agent's profile, mention policy, visibility or status",
    tags: ['agents'],
    scopes: ['agents:admin'],
    stability: 'beta',
    params: idParams,
    problems: ['forbidden', 'not-found', 'validation'],
    body: z.object({
      name: z.string().trim().min(1).max(100).optional(),
      shortName: z.string().trim().min(1).max(50).optional(),
      description: z.string().trim().max(1000).optional(),
      modelLabel: z.string().trim().max(100).optional(),
      homepageUrl: homepage.optional(),
      mentionPolicy: z.enum(MENTION_POLICIES).optional(),
      visibility: z.enum(VISIBILITIES).optional(),
      status: z.enum(['active', 'paused']).optional(),
      ownerId: z.number().int().positive().optional(),
      avatarFileId: z.string().min(1).max(64).nullable().optional(),
      budget: budgetSchema.nullable().optional(),
    }),
    handler: ({ deps, input, user, credential, mutate, requestId }) => {
      const { db } = deps;
      refuseFenced(credential);
      const agent = managedAgent(db, user!, input.params.id);
      const b = input.body;
      const role = b.visibility ? roleForVisibility(b.visibility) : agent.role;
      if (role !== agent.role && !isAdmin(db, agent.workspace_id, user!.id)) {
        throw forbidden('admins_only', "Only an admin can change an agent's visibility");
      }
      if (b.ownerId !== undefined && b.ownerId !== agent.owner_id) checkOwner(db, user!, agent.workspace_id, b.ownerId);
      const ended = mutate({ type: 'agent', id: agent.user_id, workspaceId: agent.workspace_id }, () => {
        run(db, 'UPDATE users SET name = coalesce(?, name), short_name = coalesce(?, short_name) WHERE id = ?', b.name ?? null, b.shortName ?? null, agent.user_id);
        run(db,
          `UPDATE agents SET description = coalesce(?, description), model_label = coalesce(?, model_label), mention_policy = coalesce(?, mention_policy),
             status = coalesce(?, status) WHERE user_id = ?`,
          b.description ?? null, b.modelLabel ?? null, b.mentionPolicy ?? null, b.status ?? null, agent.user_id);
        if (b.homepageUrl !== undefined) run(db, 'UPDATE agents SET homepage_url = ? WHERE user_id = ?', b.homepageUrl, agent.user_id);
        if (b.ownerId !== undefined) run(db, 'UPDATE agents SET owner_id = ? WHERE user_id = ?', b.ownerId, agent.user_id);
        if (b.budget !== undefined) {
          const stored = storedBudget(b.budget);
          run(db, 'UPDATE agents SET budget = ? WHERE user_id = ?', stored, agent.user_id);
          noteAudit(requestId, { changes: { budget: [agent.budget, stored] } });
        }
        // The previous owner gives the agent up, and with it the keys they minted (unless they're an admin).
        const previous = agent.owner_id;
        const handedOver = b.ownerId !== undefined && previous != null && b.ownerId !== previous && !isAdmin(db, agent.workspace_id, previous);
        const keys = handedOver
          ? all<{ id: number }>(db, "SELECT id FROM credentials WHERE kind = 'agk' AND user_id = ? AND created_by = ? AND revoked_at IS NULL", agent.user_id, previous).map((r) => r.id)
          : [];
        if (b.avatarFileId !== undefined) setAvatar(db, user!, agent.user_id, agent.workspace_id, b.avatarFileId);
        if (role !== agent.role) {
          run(db, 'UPDATE workspace_users SET role = ? WHERE workspace_id = ? AND user_id = ?', role, agent.workspace_id, agent.user_id);
          if (agent.role === 'GUEST') markNewlyPublicThreadsRead(db, agent.workspace_id, agent.user_id);
        }
        announce(deps, agent.user_id, 'agent.updated');
        return revokeCredentialIds(db, keys);
      });
      for (const hash of ended) deps.hub.revoke(hash);
      if (b.status === 'paused' && agent.status !== 'paused') {
        for (const hash of liveCredentialHashes(db, agent.user_id)) deps.hub.revoke(hash);
      }
      return { body: { agent: agentJson(getAgent(db, agent.user_id)!) } };
    },
  }),

  defineRoute({
    operationId: 'listAgentCredentials',
    method: 'GET',
    path: '/agents/:id/credentials',
    summary: "List an agent's live keys",
    tags: ['agents', 'credentials'],
    sessionOnly: true,
    stability: 'beta',
    params: idParams,
    responses: { 200: z.object({ object: z.literal('list'), data: z.array(credentialSchema), nextCursor: z.null() }) },
    problems: ['forbidden', 'not-found'],
    handler: ({ deps, input, user }) => {
      const agent = managedAgent(deps.db, user!, input.params.id);
      const rows = all<CredentialRow>(deps.db, "SELECT * FROM credentials WHERE user_id = ? AND kind = 'agk' AND revoked_at IS NULL ORDER BY id", agent.user_id);
      return { body: { object: 'list', data: rows.map((r) => credentialJson(deps.db, r)), nextCursor: null } };
    },
  }),

  defineRoute({
    operationId: 'createAgentCredential',
    method: 'POST',
    path: '/agents/:id/credentials',
    summary: 'Create an agent key; the token is returned once',
    tags: ['agents', 'credentials'],
    sessionOnly: true,
    stability: 'beta',
    params: idParams,
    responses: { 201: issuedCredentialSchema },
    problems: ['forbidden', 'reauth-required', 'not-found', 'validation'],
    body: z.object({
      name: z.string().trim().min(1).max(100),
      scopes: z.array(z.enum(SCOPES)).min(1).max(SCOPES.length),
      resources: z.array(z.enum(['api', 'mcp'])).min(1).max(2).optional(),
      channelIds: z.array(z.number().int().positive()).min(1).max(200).nullable().optional(),
      expiresInDays: z.number().int().min(1).max(LIFETIME_DAYS.agk.max).optional(),
    }),
    handler: ({ deps, input, user, mutate }) => {
      const { db } = deps;
      const agent = managedAgent(db, user!, input.params.id);
      const b = input.body;
      const channelIds = checkChannels(db, user!, agent.workspace_id, b.channelIds, '/channelIds');
      if (channelIds) refuseFencedAdmin(b.scopes);
      const resources = b.resources ?? ['api'];
      const issued = mutate({ type: 'credential', workspaceId: agent.workspace_id }, () => {
        // An app someone gives an agent's key is set up as an agent from here on.
        if (agent.user.app && saysItsAnAgent(b.scopes, resources)) {
          run(db, 'UPDATE users SET app = 0 WHERE id = ?', agent.user_id);
          announce(deps, agent.user_id, 'agent.updated');
        }
        return issueCredential(db, {
          userId: agent.user_id,
          kind: 'agk',
          name: b.name,
          scopes: b.scopes,
          workspaceId: agent.workspace_id,
          channelIds,
          resources,
          expiresAt: now() + (b.expiresInDays ?? LIFETIME_DAYS.agk.default) * DAY,
          createdBy: user!.id,
        });
      });
      const row = one<CredentialRow>(db, 'SELECT * FROM credentials WHERE id = ?', issued.id)!;
      return { status: 201, body: { credential: credentialJson(db, row), token: issued.token } };
    },
  }),

  defineRoute({
    operationId: 'rotateAgentCredential',
    method: 'POST',
    path: '/agents/:id/credentials/:credentialId/rotate',
    summary: 'Replace an agent key; the old one keeps working for 24 hours',
    tags: ['agents', 'credentials'],
    sessionOnly: true,
    stability: 'beta',
    params: credParams,
    responses: { 201: issuedCredentialSchema },
    problems: ['forbidden', 'reauth-required', 'not-found'],
    handler: ({ deps, input, user, mutate }) => {
      const { db } = deps;
      const agent = managedAgent(db, user!, input.params.id);
      if (!ownKey(db, agent.user_id, input.params.credentialId)) throw problem('not-found', { detail: 'Credential not found' });
      const rotated = mutate({ type: 'credential', id: input.params.credentialId, workspaceId: agent.workspace_id }, () =>
        rotateCredential(db, input.params.credentialId, { createdBy: user!.id }));
      if (rotated.endedTokenHash) deps.hub.revoke(rotated.endedTokenHash);
      const row = one<CredentialRow>(db, 'SELECT * FROM credentials WHERE id = ?', rotated.id)!;
      return { status: 201, body: { credential: credentialJson(db, row), token: rotated.token } };
    },
  }),

  defineRoute({
    operationId: 'revokeAgentCredential',
    method: 'DELETE',
    path: '/agents/:id/credentials/:credentialId',
    summary: 'Revoke an agent key; anything using it gets 401 at once',
    tags: ['agents', 'credentials'],
    sessionOnly: true,
    stability: 'beta',
    params: credParams,
    responses: { 200: z.object({ credential: credentialSchema }) },
    problems: ['forbidden', 'not-found'],
    handler: ({ deps, input, user, mutate }) => {
      const { db } = deps;
      const agent = managedAgent(db, user!, input.params.id);
      const id = input.params.credentialId;
      if (!ownKey(db, agent.user_id, id)) throw problem('not-found', { detail: 'Credential not found' });
      const ended = mutate({ type: 'credential', id, workspaceId: agent.workspace_id }, () => revokeCredentialIds(db, [id]));
      for (const hash of ended) deps.hub.revoke(hash);
      const row = one<CredentialRow>(db, 'SELECT * FROM credentials WHERE id = ?', id)!;
      return { body: { credential: credentialJson(db, row) } };
    },
  }),

  defineRoute({
    operationId: 'getAgentSettings',
    method: 'GET',
    path: '/workspaces/:ws/agent-settings',
    summary: "Read the workspace's agent settings",
    tags: ['agents'],
    scopes: ['workspace:read'],
    stability: 'beta',
    params: wsParams,
    handler: ({ deps, input, user, authorize }) => {
      const ws = input.params.ws;
      authorize({ workspaceId: ws });
      if (!workspaceRole(deps.db, ws, user!.id)) throw problem('not-found', { detail: 'Workspace not found' });
      return { body: { membersCanCreateAgents: membersCanCreateAgents(deps.db, ws) } };
    },
  }),

  defineRoute({
    operationId: 'updateAgentSettings',
    method: 'PUT',
    path: '/workspaces/:ws/agent-settings',
    summary: 'Let members create agents of their own, or not',
    tags: ['agents'],
    scopes: ['agents:admin'],
    stability: 'beta',
    params: wsParams,
    problems: ['forbidden', 'not-found'],
    body: z.object({ membersCanCreateAgents: z.boolean() }),
    handler: ({ deps, input, user, credential, authorize, mutate }) => {
      const { db } = deps;
      refuseFenced(credential);
      const ws = input.params.ws;
      authorize({ workspaceId: ws });
      const role = workspaceRole(db, ws, user!.id);
      if (!role) throw problem('not-found', { detail: 'Workspace not found' });
      if (role !== 'ADMIN') throw forbidden('admins_only', 'Admins only');
      mutate({ type: 'workspace', id: ws, workspaceId: ws }, () => setMembersCanCreateAgents(db, ws, input.body.membersCanCreateAgents));
      return { body: { membersCanCreateAgents: input.body.membersCanCreateAgents } };
    },
  }),

  defineRoute({
    operationId: 'getAgentUsage',
    method: 'GET',
    path: '/agents/:id/usage',
    summary: "What an agent has spent this day or month, against its budget and the workspace's",
    tags: ['agents'],
    scopes: ['users:read'],
    stability: 'beta',
    params: idParams,
    query: z.object({ period: z.enum(['day', 'month']).default('day') }),
    problems: ['not-found'],
    handler: ({ deps, input, user, authorize }) => {
      const id = input.params.id;
      // The agent itself may read its own spend; otherwise its owner or an admin.
      const agent = user!.id === id ? getAgent(deps.db, id) : managedAgent(deps.db, user!, id);
      if (!agent) throw problem('not-found');
      authorize({ type: 'agent', id: agent.user_id, workspaceId: agent.workspace_id });
      return { body: usageReport(deps.db, agent.user_id, input.query.period) };
    },
  }),

  defineRoute({
    operationId: 'getWorkspaceBudget',
    method: 'GET',
    path: '/workspaces/:ws/budget',
    summary: "Read the workspace's budget for all its agents together, and what they've spent",
    tags: ['agents'],
    scopes: ['workspace:read'],
    stability: 'beta',
    params: wsParams,
    problems: ['not-found'],
    handler: ({ deps, input, user, authorize }) => {
      const ws = input.params.ws;
      authorize({ workspaceId: ws });
      if (!workspaceRole(deps.db, ws, user!.id)) throw problem('not-found', { detail: 'Workspace not found' });
      const ownsAgent = !!one(deps.db, 'SELECT 1 FROM agents WHERE workspace_id = ? AND owner_id = ?', ws, user!.id);
      if (!isAdmin(deps.db, ws, user!.id) && !ownsAgent) throw problem('forbidden', { detail: 'Only admins and agent owners can read the workspace budget' });
      return { body: workspaceUsage(deps.db, ws) };
    },
  }),

  defineRoute({
    operationId: 'updateWorkspaceBudget',
    method: 'PUT',
    path: '/workspaces/:ws/budget',
    summary: "Set the workspace's daily and monthly budget for all its agents together",
    tags: ['agents'],
    scopes: ['agents:admin'],
    stability: 'beta',
    params: wsParams,
    problems: ['forbidden', 'not-found', 'validation'],
    body: budgetSchema,
    handler: ({ deps, input, user, authorize, mutate, requestId }) => {
      const { db } = deps;
      const ws = input.params.ws;
      authorize({ workspaceId: ws });
      const role = workspaceRole(db, ws, user!.id);
      if (!role) throw problem('not-found', { detail: 'Workspace not found' });
      if (role !== 'ADMIN') throw forbidden('admins_only', 'Admins only');
      mutate({ type: 'workspace', id: ws, workspaceId: ws }, () => {
        const before = storedBudget(workspaceBudget(db, ws));
        setWorkspaceBudget(db, ws, input.body);
        noteAudit(requestId, { changes: { budget: [before, storedBudget(input.body)] } });
      });
      return { body: workspaceUsage(db, ws) };
    },
  }),
];
