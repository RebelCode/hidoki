import { z } from 'zod';
import { cursorParam, decodeCursor, isLegacy, legacyForPlainSessions, limitParam, listSchema, page, parseQuery } from '../api/lists.ts';
import { noteAudit } from '../api/audit.ts';
import { defineRoute, type HandlerContext, type RouteEntry } from '../api/registry.ts';
import { all, now, run, type DB } from '../db/db.ts';
import type { GroupRow, Role, UserRow, WorkspaceRow } from '../db/rows.ts';
import { badRequest } from '../errors.ts';
import type { Deps } from '../http.ts';
import { channelFenced, type Credential } from '../auth/credentials.ts';
import type { RealtimeEvent } from '../realtime/hub.ts';
import {
  canSeeChannel, coworkerIds, credentialSeesEmails, emailHiddenFrom, emailShownIn, requireRole, visibleChannelIds, visibleUserIdsForChannel,
  visibleUserIdsForConversation, workspaceRole, workspaceUserIds,
} from '../permissions.ts';
import { groupJson, meJson, userJson, workspaceJson } from '../services/serialize.ts';
import { getUser } from '../services/users.ts';
import { butlerAvailable, summariesAvailable } from './butler.ts';

// The people side of the API in the registry: your profile, snooze and away, and the workspace's
// people and groups. Sessions that send no version header keep the shapes these routes had before.

type Ctx = HandlerContext<any, any, any>;

// Coworkers get the change; the ones the email is hidden from get it without the email.
export function publishUser(deps: Deps, userId: number) {
  const { db, events } = deps;
  const user = userJson(getUser(db, userId)!, true);
  const hidden = emailHiddenFrom(db, userId);
  const { email: _email, ...withoutEmail } = user;
  const coworkers = coworkerIds(db, userId);
  events.toUsers(coworkers.filter((id) => !hidden.has(id)), 'user.updated', null, user);
  events.toUsers(coworkers.filter((id) => hidden.has(id)), 'user.updated', null, withoutEmail);
  return meJson(getUser(db, userId)!);
}

// Your own status shows in every workspace you're in, so its audit row goes to each of them (only
// the bound one for a workspace-bound credential), where that workspace's admins see it.
export function auditInYourWorkspaces(db: DB, requestId: string, userId: number, credential: Credential | null) {
  const bound = credential?.workspaceId ?? null;
  const workspaceIds = bound != null ? [bound]
    : all<{ w: number }>(db, 'SELECT workspace_id AS w FROM workspace_users WHERE user_id = ? AND removed = 0 ORDER BY workspace_id', userId).map((r) => r.w);
  noteAudit(requestId, { workspaceIds });
}

// The live copy of a user change goes out per socket: one whose credential may not see colleagues'
// emails gets it without, as the people list gives it.
export function limitUserEvent(db: DB, userId: number, credential: Credential, event: RealtimeEvent): RealtimeEvent {
  const data = event.data as { id?: number; email?: string; user?: { id?: number; email?: string } } | null;
  const target = event.type === 'user.updated' ? data : event.type === 'workspace.users_updated' ? data?.user : null;
  if (!target || target.email === undefined || target.id === userId) return event;
  const viewer = getUser(db, userId);
  if (viewer && credentialSeesEmails(viewer, credential)) return event;
  const { email: _email, ...rest } = target;
  return { ...event, data: event.type === 'user.updated' ? rest : { ...data, user: rest } };
}

// A new member's arrival: members get it, guests only when they share a channel or conversation
// with the newcomer, and without the email when the guest rule hides it from them.
export function publishNewMember(deps: Deps, wsId: number, userId: number, role: Role) {
  const { db, events } = deps;
  const user = userJson(getUser(db, userId)!, true);
  const hidden = emailHiddenFrom(db, userId);
  const { email: _email, ...withoutEmail } = user;
  const recipients = workspaceUserIds(db, wsId)
    .filter((id) => id === userId || workspaceRole(db, wsId, id) !== 'GUEST' || sharedWith(db, wsId, id).includes(userId));
  events.toUsers(recipients.filter((id) => !hidden.has(id)), 'workspace.users_updated', wsId, { userId, role, user });
  events.toUsers(recipients.filter((id) => hidden.has(id)), 'workspace.users_updated', wsId, { userId, role, user: withoutEmail });
  return user;
}

// The people a guest shares a channel or a conversation with in the workspace, and the guest.
function sharedWith(db: DB, wsId: number, userId: number): number[] {
  const conversations = all<{ id: number }>(db,
    'SELECT c.id FROM conversations c JOIN conversation_users cu ON cu.conversation_id = c.id AND cu.user_id = ? WHERE c.workspace_id = ?', userId, wsId);
  return [...new Set([
    userId,
    ...visibleChannelIds(db, wsId, userId).flatMap((id) => visibleUserIdsForChannel(db, id)),
    ...conversations.flatMap((c) => visibleUserIdsForConversation(db, c.id)),
  ])];
}

const userSchema = z.looseObject({ object: z.literal('user').optional(), id: z.number(), name: z.string() });
const meBody = z.object({ user: userSchema });
const me = (ctx: Ctx, json: ReturnType<typeof meJson>) => ({ user: isLegacy(ctx) ? json : { object: 'user' as const, ...json } });
const wsParams = z.object({ ws: z.coerce.number().int().positive() });
const listQuery = z.object({ limit: limitParam, cursor: cursorParam });
const looseList = z.looseObject({ limit: z.string().optional(), cursor: z.string().optional() });

let operations: RouteEntry[] | undefined;

export default function peopleOperations(): RouteEntry[] {
  return (operations ??= legacyForPlainSessions(buildOperations()));
}

function buildOperations(): RouteEntry[] {
  const getMe = defineRoute({
    operationId: 'getMe',
    method: 'GET',
    path: '/auth/me',
    summary: 'Get your profile and the workspaces you belong to',
    tags: ['me'],
    mcp: true,
    scopes: ['users:read'],
    responses: { 200: z.object({ user: userSchema, workspaces: z.array(z.looseObject({ id: z.number(), name: z.string() })), capabilities: z.object({ butler: z.boolean(), summaries: z.boolean() }) }) },
    handler: (ctx) => {
      const user = ctx.user!;
      const bound = ctx.credential?.workspaceId ?? null;
      const rows = all<WorkspaceRow & { role: Role }>(ctx.deps.db,
        `SELECT w.*, wu.role FROM workspaces w JOIN workspace_users wu ON wu.workspace_id = w.id
         WHERE wu.user_id = ? AND wu.removed = 0 ${bound === null ? '' : 'AND w.id = ?'} ORDER BY w.id`, user.id, ...(bound === null ? [] : [bound]));
      const workspaces = rows.map((w) => workspaceJson(w, w.role, ctx.deps.billing));
      return { body: { ...me(ctx, meJson(user)), workspaces: isLegacy(ctx) ? workspaces : workspaces.map((w) => ({ object: 'workspace', ...w })),
        capabilities: { butler: butlerAvailable(ctx.deps, ctx.c.get('auth')), summaries: summariesAvailable(ctx.deps) } } };
    },
  });

  const setSnooze = defineRoute({
    operationId: 'snooze',
    peopleOnly: true,
    method: 'PUT',
    path: '/me/snooze',
    summary: 'Snooze notifications until a time',
    tags: ['me', 'state'],
    mcp: true,
    scopes: ['inbox:write'],
    body: z.object({ until: z.number().int().describe('Unix seconds, in the future') }),
    responses: { 200: meBody },
    handler: (ctx) => {
      const user = ctx.user!;
      if (ctx.input.body.until <= now()) throw badRequest('Snooze until a time in the future', 'validation_error');
      auditInYourWorkspaces(ctx.deps.db, ctx.requestId, user.id, ctx.credential);
      ctx.mutate({ type: 'user', id: user.id }, () => run(ctx.deps.db, 'UPDATE users SET snooze_until = ? WHERE id = ?', ctx.input.body.until, user.id));
      return { body: me(ctx, meJson(getUser(ctx.deps.db, user.id)!)) };
    },
  });

  const clearSnooze = defineRoute({
    operationId: 'clearSnooze',
    peopleOnly: true,
    method: 'DELETE',
    path: '/me/snooze',
    summary: 'Turn snooze off',
    tags: ['me', 'state'],
    mcp: true,
    scopes: ['inbox:write'],
    responses: { 200: meBody },
    handler: (ctx) => {
      const user = ctx.user!;
      auditInYourWorkspaces(ctx.deps.db, ctx.requestId, user.id, ctx.credential);
      ctx.mutate({ type: 'user', id: user.id }, () => run(ctx.deps.db, 'UPDATE users SET snooze_until = NULL WHERE id = ?', user.id));
      return { body: me(ctx, meJson(getUser(ctx.deps.db, user.id)!)) };
    },
  });

  const setAway = defineRoute({
    operationId: 'setAway',
    peopleOnly: true,
    method: 'PUT',
    path: '/me/away',
    summary: 'Set an away status (vacation, parental leave, sick leave or other) for a span of time',
    tags: ['me'],
    mcp: true,
    scopes: ['inbox:write'],
    body: z.object({
      type: z.enum(['vacation', 'parental', 'sickleave', 'other']),
      from: z.number().int().nullable().optional().describe('Unix seconds'),
      to: z.number().int().nullable().optional().describe('Unix seconds'),
    }),
    responses: { 200: meBody },
    handler: (ctx) => {
      const user = ctx.user!;
      const b = ctx.input.body;
      auditInYourWorkspaces(ctx.deps.db, ctx.requestId, user.id, ctx.credential);
      ctx.mutate({ type: 'user', id: user.id }, () =>
        run(ctx.deps.db, 'UPDATE users SET away_type = ?, away_from = ?, away_to = ? WHERE id = ?', b.type, b.from ?? null, b.to ?? null, user.id));
      return { body: me(ctx, publishUser(ctx.deps, user.id)) };
    },
  });

  const clearAway = defineRoute({
    operationId: 'clearAway',
    peopleOnly: true,
    method: 'DELETE',
    path: '/me/away',
    summary: 'Clear your away status',
    tags: ['me'],
    mcp: true,
    scopes: ['inbox:write'],
    responses: { 200: meBody },
    handler: (ctx) => {
      const user = ctx.user!;
      auditInYourWorkspaces(ctx.deps.db, ctx.requestId, user.id, ctx.credential);
      ctx.mutate({ type: 'user', id: user.id }, () =>
        run(ctx.deps.db, 'UPDATE users SET away_type = NULL, away_from = NULL, away_to = NULL WHERE id = ?', user.id));
      return { body: me(ctx, publishUser(ctx.deps, user.id)) };
    },
  });

  const listUsers = defineRoute({
    operationId: 'listUsers',
    method: 'GET',
    path: '/workspaces/:ws/users',
    summary: 'List the people in a workspace, by name',
    tags: ['users'],
    mcp: true,
    scopes: ['users:read'],
    params: wsParams,
    query: looseList,
    responses: { 200: z.union([listSchema(userSchema), z.object({ users: z.array(userSchema) })]) },
    handler: (ctx) => {
      const { db } = ctx.deps;
      const user = ctx.user!;
      const wsId = ctx.input.params.ws;
      ctx.authorize({ workspaceId: wsId });
      const viewerRole = requireRole(db, wsId, user.id);
      const q = isLegacy(ctx) ? null : parseQuery(listQuery, ctx.c.req.query());
      const after = q && decodeCursor(q.cursor, {}, ['string', 'number']);
      // A channel-limited credential sees only the people its channels show, and no emails but your own.
      // Only channels you can still see count: the list was fixed when the credential was minted.
      // A guest (an agent with guest visibility too) sees the people it shares a channel or a conversation with.
      const fence = ctx.credential && channelFenced(ctx.credential)
        ? [...new Set([user.id, ...ctx.credential.channelIds!.filter((id) => canSeeChannel(db, user.id, id)).flatMap((id) => visibleUserIdsForChannel(db, id))])]
        : viewerRole === 'GUEST' ? sharedWith(db, wsId, user.id) : null;
      const rows = all<UserRow & { role: Role; joined_at: number; ws_removed: number; twist_status: string | null }>(db,
        `SELECT u.*, wu.role, wu.joined_at, wu.removed AS ws_removed, wu.twist_status FROM workspace_users wu JOIN users u ON u.id = wu.user_id
         WHERE wu.workspace_id = ? ${fence ? 'AND u.id IN (SELECT value FROM json_each(?))' : ''}
         ${after ? 'AND (u.name COLLATE NOCASE > ? OR (u.name COLLATE NOCASE = ? AND u.id > ?))' : ''}
         ORDER BY u.name COLLATE NOCASE, u.id ${q ? 'LIMIT ?' : ''}`,
        wsId, ...(fence ? [JSON.stringify(fence)] : []), ...(after ? [after[0], after[0], after[1]] : []), ...(q ? [q.limit + 1] : []));
      const json = (r: (typeof rows)[number]) => {
        const shown = r.id === user.id || (!fence && credentialSeesEmails(user, ctx.credential) && emailShownIn(viewerRole, r));
        const removed = !!(r.removed || r.ws_removed);
        // An admin sees which imported people nobody can claim until an import confirms them.
        const unconfirmed = viewerRole === 'ADMIN' && r.pending && !removed && !r.bot && r.twist_status === null;
        return { ...userJson(r, shown), role: r.role, joinedAt: r.joined_at, removed, ...(unconfirmed ? { importUnconfirmed: true } : {}) };
      };
      if (!q) return { body: { users: rows.map(json) } };
      return { body: page(rows, q.limit, (r) => [r.name, r.id], {}, (r) => ({ object: 'user' as const, ...json(r) })) };
    },
  });

  const listGroups = defineRoute({
    operationId: 'listGroups',
    method: 'GET',
    path: '/workspaces/:ws/groups',
    summary: "List a workspace's groups, by name",
    tags: ['users'],
    mcp: true,
    scopes: ['users:read'],
    params: wsParams,
    query: looseList,
    responses: { 200: z.union([listSchema(z.looseObject({ id: z.number(), name: z.string() })), z.object({ groups: z.array(z.looseObject({ id: z.number() })) })]) },
    handler: (ctx) => {
      const { db } = ctx.deps;
      const wsId = ctx.input.params.ws;
      ctx.authorize({ workspaceId: wsId });
      const role = requireRole(db, wsId, ctx.user!.id);
      const q = isLegacy(ctx) ? null : parseQuery(listQuery, ctx.c.req.query());
      const after = q && decodeCursor(q.cursor, {}, ['string', 'number']);
      // Groups list their members across the workspace, so a channel-limited credential gets none,
      // as with conversations, and a guest only those whose members it can all see.
      const fenced = !!ctx.credential && channelFenced(ctx.credential);
      const seen = role === 'GUEST' ? sharedWith(db, wsId, ctx.user!.id) : null;
      const rows = fenced ? [] : all<GroupRow>(db,
        `SELECT * FROM groups WHERE workspace_id = ?
         ${seen ? 'AND NOT EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = groups.id AND gm.user_id NOT IN (SELECT value FROM json_each(?)))' : ''}
         ${after ? 'AND (name COLLATE NOCASE > ? OR (name COLLATE NOCASE = ? AND id > ?))' : ''}
         ORDER BY name COLLATE NOCASE, id ${q ? 'LIMIT ?' : ''}`,
        wsId, ...(seen ? [JSON.stringify(seen)] : []), ...(after ? [after[0], after[0], after[1]] : []), ...(q ? [q.limit + 1] : []));
      if (!q) return { body: { groups: rows.map((g) => groupJson(db, g)) } };
      return { body: page(rows, q.limit, (g) => [g.name, g.id], {}, (g) => ({ object: 'group' as const, ...groupJson(db, g) })) };
    },
  });

  return [getMe, setSnooze, clearSnooze, setAway, clearAway, listUsers, listGroups];
}
