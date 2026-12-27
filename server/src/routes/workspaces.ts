import { z } from 'zod';
import { noteAudit } from '../api/audit.ts';
import { refuseTokenGrantingAdmin } from '../auth/credentials.ts';
import { isLegacy, legacyForPlainSessions } from '../api/lists.ts';
import { defineRoute, type HandlerContext, type RouteEntry } from '../api/registry.ts';
import { all, one, run } from '../db/db.ts';
import type { Role, WorkspaceRow } from '../db/rows.ts';
import { aiEnabled, aiProviderOf } from '../butler/workspace-ai.ts';
import { badRequest, conflict, HttpError, notFound } from '../errors.ts';
import { ok, type Deps } from '../http.ts';
import { requireRole } from '../permissions.ts';
import { ACCENTS, accentOf } from '../services/accents.ts';
import { workspaceJson } from '../services/serialize.ts';
import { linkLogoFile, releaseLogoFile } from '../services/logos.ts';
import { markNewlyPublicThreadsRead } from '../services/notify.ts';
import { publishChannel } from './channels.ts';
import { createWorkspace, getWorkspace, recordDecision, refuseLastAdmin } from '../services/workspaces.ts';
import { agentJson, getAgent, releaseDepartingMember } from '../services/agents.ts';
import { postConversationSystemMessage, userName } from '../services/system-messages.ts';
import { pauseAuthorEverywhere } from '../services/recurring-threads.ts';

export const roleSchema = z.enum(['ADMIN', 'USER', 'GUEST']);

type Ctx = HandlerContext<any, any, any>;

const workspaceSchema = z.looseObject({
  object: z.literal('workspace').optional(), id: z.number(), name: z.string(), creator: z.number().nullable(), createdAt: z.number(),
  avatarUrl: z.string().nullable(), defaultChannelId: z.number().nullable(), preventInviting: z.boolean(), preventGuests: z.boolean(), preventIntegrations: z.boolean(), linkPreviews: z.boolean(), role: roleSchema.optional(),
  aiEnabled: z.boolean().describe("Whether AI is on for this workspace. Off, nothing is sent to the server's model and AI operations answer 403 with the code ai_off."),
  accent: z.enum(ACCENTS).describe('The workspace accent colour, a palette key. Clients that do not know a key use blue.'),
});
const wrapped = { 200: z.object({ workspace: workspaceSchema }) };
const okSchema = { 200: z.object({ ok: z.literal(true) }) };
const wsParams = z.object({ ws: z.coerce.number().int().positive() });
const memberParams = z.object({ ws: z.coerce.number().int().positive(), uid: z.coerce.number().int().positive() });

const workspaceOut = (ctx: Ctx, json: ReturnType<typeof workspaceJson>) => ({ workspace: isLegacy(ctx) ? json : { object: 'workspace' as const, ...json } });
const wsTarget = (id: number) => ({ type: 'workspace', id, workspaceId: id });

const ROLE_RANK: Record<Role, number> = { GUEST: 0, USER: 1, ADMIN: 2 };

let operations: RouteEntry[] | undefined;

// The open channels a person is in; a guest sees nothing else.
function channelsOf(db: Deps['db'], wsId: number, uid: number) {
  return all<{ id: number; name: string; public: number }>(db,
    `SELECT c.id, c.name, c.public FROM channels c JOIN channel_members m ON m.channel_id = c.id AND m.user_id = ?
     WHERE c.workspace_id = ? AND c.archived = 0 ORDER BY c.name COLLATE NOCASE`, uid, wsId)
    .map((c) => ({ id: c.id, name: c.name, public: !!c.public }));
}

export function workspaceOperations(): RouteEntry[] {
  return (operations ??= legacyForPlainSessions(buildOperations()));
}

function buildOperations(): RouteEntry[] {
  const list = defineRoute({
    operationId: 'listWorkspaces',
    method: 'GET',
    path: '/workspaces',
    summary: "List the workspaces you're in",
    tags: ['workspaces'],
    mcp: true,
    scopes: ['workspace:read'],
    responses: { 200: z.object({ object: z.literal('list'), data: z.array(workspaceSchema), nextCursor: z.null() }) },
    handler: (ctx) => {
      const only = ctx.credential?.workspaceId ?? null;
      const rows = all<WorkspaceRow & { role: Role }>(ctx.deps.db,
        `SELECT w.*, wu.role FROM workspaces w JOIN workspace_users wu ON wu.workspace_id = w.id
         WHERE wu.user_id = ? AND wu.removed = 0 ORDER BY w.id`, ctx.user!.id).filter((w) => only === null || w.id === only);
      const json = rows.map((w) => workspaceJson(w, w.role, ctx.deps.billing));
      if (isLegacy(ctx)) return { body: { workspaces: json } };
      return { body: { object: 'list' as const, data: json.map((w) => ({ object: 'workspace' as const, ...w })), nextCursor: null } };
    },
  });

  // Creating a workspace is an account action, so it needs a signed-in session.
  const create = defineRoute({
    operationId: 'createWorkspace',
    method: 'POST',
    path: '/workspaces',
    summary: 'Create a workspace with you as its admin',
    tags: ['workspaces'],
    sessionOnly: true,
    body: z.object({ name: z.string().trim().min(1).max(100) }),
    responses: { 201: wrapped[200] },
    handler: (ctx) => {
      const { db } = ctx.deps;
      const id = ctx.mutate({ type: 'workspace' }, () => {
        const id = createWorkspace(db, ctx.input.body.name, ctx.user!.id, ctx.deps.billing?.trialEndsAtFor(ctx.user!.id), ctx.deps.config.defaultAccent);
        noteAudit(ctx.requestId, { targetId: id, workspaceId: id });
        return id;
      });
      return { status: 201, body: workspaceOut(ctx, workspaceJson(getWorkspace(db, id)!, 'ADMIN', ctx.deps.billing)) };
    },
  });

  const get = defineRoute({
    operationId: 'getWorkspace',
    method: 'GET',
    path: '/workspaces/:ws',
    summary: 'Read a workspace',
    tags: ['workspaces'],
    mcp: true,
    scopes: ['workspace:read'],
    params: wsParams,
    responses: wrapped,
    handler: (ctx) => {
      const wsId = ctx.input.params.ws;
      const role = requireRole(ctx.deps.db, wsId, ctx.user!.id);
      ctx.authorize(wsTarget(wsId));
      return { body: workspaceOut(ctx, workspaceJson(getWorkspace(ctx.deps.db, wsId)!, role, ctx.deps.billing)) };
    },
  });

  const update = defineRoute({
    operationId: 'updateWorkspace',
    method: 'PATCH',
    path: '/workspaces/:ws',
    summary: "Change a workspace's name, default channel, avatar, accent colour, link previews, AI or security settings",
    tags: ['workspaces'],
    scopes: ['members:admin'],
    params: wsParams,
    body: z.object({
      name: z.string().trim().min(1).max(100).optional(),
      defaultChannelId: z.number().int().positive().optional(),
      avatarFileId: z.string().min(1).max(64).nullable().optional(),
      preventInviting: z.boolean().optional(),
      preventGuests: z.boolean().optional(),
      preventIntegrations: z.boolean().optional(),
      accent: z.enum(ACCENTS).optional(),
      linkPreviews: z.boolean().optional(),
      aiEnabled: z.boolean().optional().describe('Turn AI on or off for the workspace. Turning it on answers 409 with the code ai_not_set_up when the server has no model.'),
    }),
    responses: wrapped,
    handler: (ctx) => {
      const { db, events } = ctx.deps;
      const user = ctx.user!;
      const wsId = ctx.input.params.ws;
      const body = ctx.input.body;
      requireRole(db, wsId, user.id, 'ADMIN');
      if (body.defaultChannelId && !one(db, 'SELECT 1 FROM channels WHERE id = ? AND workspace_id = ? AND public = 1', body.defaultChannelId, wsId)) {
        throw badRequest('Default channel must be a public channel in this workspace');
      }
      const before = getWorkspace(db, wsId)!;
      // An admin turns AI on for the provider they were shown, never for one the server might get later.
      if (body.aiEnabled && !before.ai_enabled && !aiProviderOf(ctx.deps.config)) throw conflict("AI isn't set up on this server", 'ai_not_set_up');
      ctx.mutate(wsTarget(wsId), () => {
        if (body.avatarFileId && body.avatarFileId !== before.avatar_file_id) linkLogoFile(db, wsId, body.avatarFileId, user.id);
        run(db, 'UPDATE workspaces SET name = coalesce(?, name), default_channel_id = coalesce(?, default_channel_id) WHERE id = ?',
          body.name ?? null, body.defaultChannelId ?? null, wsId);
        if (body.avatarFileId !== undefined) {
          run(db, 'UPDATE workspaces SET avatar_file_id = ? WHERE id = ?', body.avatarFileId, wsId);
          // The old logo stops being a file of this workspace once it's replaced or removed, unless a
          // channel still shows it.
          if (before.avatar_file_id !== body.avatarFileId) releaseLogoFile(db, wsId, before.avatar_file_id);
        }
        const flags = [['preventInviting', 'prevent_invites'], ['preventGuests', 'prevent_guests'], ['preventIntegrations', 'prevent_integrations'], ['linkPreviews', 'link_previews'], ['aiEnabled', 'ai_enabled']] as const;
        const changes: Record<string, [boolean, boolean]> = {};
        for (const [key, column] of flags) {
          const next = body[key];
          if (next === undefined) continue;
          run(db, `UPDATE workspaces SET ${column} = ? WHERE id = ?`, next ? 1 : 0, wsId);
          changes[key] = [!!before[column], next];
        }
        if (Object.keys(changes).length) noteAudit(ctx.requestId, { changes });
        // Changed values are stored hashed, so which way the AI switch went, and to whom, is said in the detail.
        if (body.aiEnabled !== undefined) noteAudit(ctx.requestId, { detail: { aiEnabled: body.aiEnabled, ...(body.aiEnabled ? { provider: aiProviderOf(ctx.deps.config) } : {}) } });
        if (body.name !== undefined) noteAudit(ctx.requestId, { changes: { name: [before.name, body.name] } });
        if (body.accent !== undefined) {
          run(db, 'UPDATE workspaces SET accent = ? WHERE id = ?', body.accent, wsId);
          noteAudit(ctx.requestId, { changes: { accent: [accentOf(before.accent), body.accent] } });
        }
      });
      const ws = workspaceJson(getWorkspace(db, wsId)!, undefined, ctx.deps.billing);
      events.toWorkspace(wsId, 'workspace.updated', ws);
      return { body: workspaceOut(ctx, { ...ws, role: 'ADMIN' }) };
    },
  });

  // What an admin sees before turning AI on: where the server's model requests would go.
  const getAi = defineRoute({
    operationId: 'getWorkspaceAi',
    method: 'GET',
    path: '/workspaces/:ws/ai',
    summary: 'Read whether AI is on for a workspace, and which provider and model it uses',
    tags: ['workspaces'],
    scopes: ['members:admin'],
    params: wsParams,
    responses: { 200: z.object({
      object: z.literal('workspace_ai'),
      enabled: z.boolean(),
      provider: z.object({ kind: z.enum(['anthropic', 'openai-compatible']), host: z.string(), model: z.string() }).nullable()
        .describe('Where AI requests go. Null when the server has no model.'),
    }) },
    handler: (ctx) => {
      const { db, config } = ctx.deps;
      const wsId = ctx.input.params.ws;
      requireRole(db, wsId, ctx.user!.id, 'ADMIN');
      ctx.authorize(wsTarget(wsId));
      return { body: { object: 'workspace_ai' as const, enabled: aiEnabled(db, wsId), provider: aiProviderOf(config) } };
    },
  });

  const setRole = defineRoute({
    operationId: 'updateWorkspaceUserRole',
    method: 'PATCH',
    path: '/workspaces/:ws/users/:uid',
    summary: "Change a member's role",
    tags: ['workspaces', 'people'],
    scopes: ['members:admin'],
    params: memberParams,
    body: z.object({ role: roleSchema }),
    responses: okSchema,
    handler: (ctx) => {
      const { db, events } = ctx.deps;
      const { ws: wsId, uid } = ctx.input.params;
      const role = ctx.input.body.role;
      requireRole(db, wsId, ctx.user!.id, 'ADMIN');
      refuseTokenGrantingAdmin(ctx.credential, role);
      ctx.mutate({ type: 'user', id: uid, workspaceId: wsId }, () => {
        const current = one<{ role: Role }>(db, 'SELECT role FROM workspace_users WHERE workspace_id = ? AND user_id = ? AND removed = 0', wsId, uid);
        if (!current) throw notFound('User not found');
        const { billing } = ctx.deps;
        if (billing && ROLE_RANK[role] >= ROLE_RANK[current.role]) billing.assertWritable(wsId);
        // An agent's role is its visibility, guest or member; it never administers the workspace.
        if (role === 'ADMIN' && one(db, "SELECT 1 FROM users WHERE id = ? AND kind = 'agent'", uid)) {
          throw new HttpError(403, 'agent_not_admin', "An agent can't be a workspace admin");
        }
        if (role !== 'ADMIN') refuseLastAdmin(db, wsId, uid);
        if (role === 'GUEST' && current.role !== 'GUEST' && channelsOf(db, wsId, uid).length === 0) {
          throw conflict('Guests must be a part of at least one channel. Add this member to a channel before downgrading.', 'guest_needs_channel');
        }
        run(db, 'UPDATE workspace_users SET role = ?, role_here = 1 WHERE workspace_id = ? AND user_id = ?', role, wsId, uid);
        if (role !== current.role) recordDecision(db, wsId, [uid], role);
        if (current.role === 'GUEST' && role !== 'GUEST') markNewlyPublicThreadsRead(db, wsId, uid);
        noteAudit(ctx.requestId, { changes: { role: [current.role, role] } });
      });
      events.toWorkspace(wsId, 'workspace.users_updated', { userId: uid, role });
      return { body: ok };
    },
  });

  const removeMember = defineRoute({
    operationId: 'removeWorkspaceUser',
    method: 'DELETE',
    path: '/workspaces/:ws/users/:uid',
    summary: 'Remove someone from a workspace, or leave it yourself when signed in',
    tags: ['workspaces', 'people'],
    scopes: ['members:admin'],
    params: memberParams,
    responses: okSchema,
    handler: (ctx) => {
      const { deps } = ctx;
      const { db, events } = deps;
      const { ws: wsId, uid } = ctx.input.params;
      // Only a signed-in person can walk out on their own; an agent key, personal token or app never removes itself.
      const selfLeave = uid === ctx.user!.id && ctx.user!.kind === 'human' && ctx.credential?.kind === 'session';
      if (!selfLeave) requireRole(db, wsId, ctx.user!.id, 'ADMIN');
      const { recipients, released } = ctx.mutate({ type: 'user', id: uid, workspaceId: wsId }, () => {
        const current = one<{ role: Role }>(db, 'SELECT role FROM workspace_users WHERE workspace_id = ? AND user_id = ? AND removed = 0', wsId, uid);
        if (!current) throw notFound('User not found');
        refuseLastAdmin(db, wsId, uid);
        const ids = all<{ user_id: number }>(db, 'SELECT user_id FROM workspace_users WHERE workspace_id = ? AND removed = 0', wsId).map((r) => r.user_id);
        run(db, 'UPDATE workspace_users SET removed = 1, removed_here = 1, returned_here = 0 WHERE workspace_id = ? AND user_id = ?', wsId, uid);
        recordDecision(db, wsId, [uid], selfLeave ? 'left' : 'removed');
        const released = releaseDepartingMember(db, wsId, uid);
        run(db, 'DELETE FROM channel_members WHERE user_id = ? AND channel_id IN (SELECT id FROM channels WHERE workspace_id = ?)', uid, wsId);
        run(db, 'DELETE FROM group_members WHERE user_id = ? AND group_id IN (SELECT id FROM groups WHERE workspace_id = ?)', uid, wsId);
        return { recipients: ids, released };
      });
      events.toUsers(recipients, 'workspace.users_updated', wsId, { userId: uid, removed: true });
      for (const agentId of released.paused) {
        const agent = getAgent(db, agentId);
        if (agent) events.toWorkspace(wsId, 'agent.updated', { agent: agentJson(agent) });
      }
      // Their recurring threads stop posting as them at once; the channels' admins are told.
      pauseAuthorEverywhere(deps, wsId, uid);
      deps.hub.revokeUser(uid);
      for (const hash of released.hashes) deps.hub.revoke(hash);
      // Twist tells the other side of a one-to-one conversation that this person has gone.
      const oneToOne = all<{ conversation_id: number; other: number }>(db,
        `SELECT cu.conversation_id, o.user_id AS other FROM conversation_users cu
         JOIN conversations c ON c.id = cu.conversation_id AND c.workspace_id = ?
         JOIN conversation_users o ON o.conversation_id = cu.conversation_id AND o.user_id != cu.user_id
         WHERE cu.user_id = ? AND (SELECT count(*) FROM conversation_users n WHERE n.conversation_id = cu.conversation_id) = 2`, wsId, uid);
      for (const { conversation_id, other } of oneToOne) {
        postConversationSystemMessage(deps, conversation_id, 'USER_NOT_FOUND', { id: other, name: userName(db, other) }, { userId: uid, userName: userName(db, uid) });
      }
      return { body: ok };
    },
  });

  const userChannelSchema = z.object({ channels: z.array(z.object({ id: z.number(), name: z.string(), public: z.boolean() })) });
  // A guest only ever sees the channels they were added to, so an admin sees that list.
  const listUserChannels = defineRoute({
    operationId: 'listWorkspaceUserChannels',
    method: 'GET',
    path: '/workspaces/:ws/users/:uid/channels',
    summary: 'List the channels a workspace member is in',
    tags: ['workspaces', 'people'],
    scopes: ['members:admin'],
    params: memberParams,
    responses: { 200: userChannelSchema },
    handler: (ctx) => {
      const { db } = ctx.deps;
      const { ws: wsId, uid } = ctx.input.params;
      requireRole(db, wsId, ctx.user!.id, 'ADMIN');
      if (!one(db, 'SELECT 1 FROM workspace_users WHERE workspace_id = ? AND user_id = ? AND removed = 0', wsId, uid)) throw notFound('User not found');
      ctx.authorize(wsTarget(wsId));
      return { body: { channels: channelsOf(db, wsId, uid) } };
    },
  });

  const removeUserChannels = defineRoute({
    operationId: 'removeGuestFromChannels',
    method: 'DELETE',
    path: '/workspaces/:ws/users/:uid/channels',
    summary: 'Remove a guest from every channel they are in',
    tags: ['workspaces', 'people'],
    scopes: ['members:admin'],
    params: memberParams,
    responses: { 200: userChannelSchema },
    handler: (ctx) => {
      const { deps } = ctx;
      const { db } = deps;
      const { ws: wsId, uid } = ctx.input.params;
      requireRole(db, wsId, ctx.user!.id, 'ADMIN');
      const removed = ctx.mutate({ type: 'user', id: uid, workspaceId: wsId }, () => {
        const current = one<{ role: Role }>(db, 'SELECT role FROM workspace_users WHERE workspace_id = ? AND user_id = ? AND removed = 0', wsId, uid);
        if (!current) throw notFound('User not found');
        if (current.role !== 'GUEST') throw conflict('Only a guest can be removed from every channel at once', 'not_a_guest');
        const ids = channelsOf(db, wsId, uid).map((c) => c.id);
        run(db, 'DELETE FROM channel_members WHERE user_id = ? AND channel_id IN (SELECT id FROM channels WHERE workspace_id = ?)', uid, wsId);
        noteAudit(ctx.requestId, { targetId: uid, workspaceId: wsId });
        return ids;
      });
      for (const id of removed) publishChannel(deps, id, [uid]);
      return { body: { channels: channelsOf(db, wsId, uid) } };
    },
  });

  return [list, create, get, update, getAi, setRole, removeMember, listUserChannels, removeUserChannels];
}
