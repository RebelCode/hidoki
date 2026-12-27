import { z } from 'zod';
import { noteAudit } from '../api/audit.ts';
import { isLegacy, legacyForPlainSessions } from '../api/lists.ts';
import { defineRoute, type HandlerContext, type RouteEntry } from '../api/registry.ts';
import { nextId, now, one, run, type DB } from '../db/db.ts';
import type { GroupRow } from '../db/rows.ts';
import { badRequest, notFound } from '../errors.ts';
import { ok } from '../http.ts';
import { requireRole } from '../permissions.ts';
import { groupJson } from '../services/serialize.ts';

export const userIdsSchema = z.array(z.number().int().positive()).max(5000);

export function assertWorkspaceMembers(db: DB, workspaceId: number, userIds: number[]): number[] {
  const unique = [...new Set(userIds)];
  for (const id of unique) {
    if (!one(db, 'SELECT 1 FROM workspace_users WHERE workspace_id = ? AND user_id = ? AND removed = 0', workspaceId, id)) {
      throw badRequest(`User ${id} is not in this workspace`, 'invalid_user');
    }
  }
  return unique;
}

type Ctx = HandlerContext<any, any, any>;

const groupSchema = z.object({
  object: z.literal('group').optional(), id: z.number(), workspaceId: z.number(), name: z.string(), description: z.string(),
  createdAt: z.number(), userIds: z.array(z.number()),
});
const responses = { 200: z.object({ group: groupSchema }) };
const params = z.object({ id: z.coerce.number().int().positive() });

const setMembers = (db: DB, groupId: number, userIds: number[]) => {
  run(db, 'DELETE FROM group_members WHERE group_id = ?', groupId);
  for (const uid of userIds) run(db, 'INSERT INTO group_members (group_id, user_id) VALUES (?, ?)', groupId, uid);
};

const groupTarget = (g: GroupRow) => ({ type: 'group', id: g.id, workspaceId: g.workspace_id });

// Groups are managed by workspace admins.
function loadGroup(ctx: Ctx, groupId: number): GroupRow {
  const g = one<GroupRow>(ctx.deps.db, 'SELECT * FROM groups WHERE id = ?', groupId);
  if (!g) throw notFound('Group not found');
  requireRole(ctx.deps.db, g.workspace_id, ctx.user!.id, 'ADMIN');
  ctx.authorize(groupTarget(g));
  return g;
}

// Publishes the group to the workspace and answers with it.
function respond(ctx: Ctx, groupId: number, type: 'group.created' | 'group.updated') {
  const g = one<GroupRow>(ctx.deps.db, 'SELECT * FROM groups WHERE id = ?', groupId)!;
  const json = groupJson(ctx.deps.db, g);
  ctx.deps.events.toWorkspace(g.workspace_id, type, json);
  return { group: isLegacy(ctx) ? json : { object: 'group' as const, ...json } };
}

let operations: RouteEntry[] | undefined;

export function groupOperations(): RouteEntry[] {
  return (operations ??= legacyForPlainSessions(buildOperations()));
}

function buildOperations(): RouteEntry[] {
  const create = defineRoute({
    operationId: 'createGroup',
    method: 'POST',
    path: '/workspaces/:ws/groups',
    summary: 'Create a group of people',
    tags: ['groups'],
    scopes: ['members:admin'],
    idempotent: true,
    params: z.object({ ws: z.coerce.number().int().positive() }),
    body: z.object({
      name: z.string().trim().min(1).max(100),
      description: z.string().max(1000).default(''),
      userIds: userIdsSchema.default([]),
    }),
    responses: { 201: responses[200] },
    handler: (ctx) => {
      const { db } = ctx.deps;
      const wsId = ctx.input.params.ws;
      const body = ctx.input.body;
      requireRole(db, wsId, ctx.user!.id, 'ADMIN');
      const id = ctx.mutate({ type: 'group', workspaceId: wsId }, () => {
        const ids = assertWorkspaceMembers(db, wsId, body.userIds);
        const id = nextId(db, 'groups');
        run(db, 'INSERT INTO groups (id, workspace_id, name, description, created_at) VALUES (?, ?, ?, ?, ?)', id, wsId, body.name, body.description, now());
        setMembers(db, id, ids);
        noteAudit(ctx.requestId, { targetId: id });
        return id;
      });
      return { status: 201, body: respond(ctx, id, 'group.created') };
    },
  });

  const update = defineRoute({
    operationId: 'updateGroup',
    method: 'PATCH',
    path: '/groups/:id',
    summary: "Change a group's name or description",
    tags: ['groups'],
    scopes: ['members:admin'],
    versioned: 'groups',
    params,
    body: z.object({
      name: z.string().trim().min(1).max(100).optional(),
      description: z.string().max(1000).optional(),
    }),
    responses,
    handler: (ctx) => {
      const g = loadGroup(ctx, ctx.input.params.id);
      const body = ctx.input.body;
      ctx.mutate(groupTarget(g), () => run(ctx.deps.db, 'UPDATE groups SET name = coalesce(?, name), description = coalesce(?, description) WHERE id = ?',
        body.name ?? null, body.description ?? null, g.id));
      return { body: respond(ctx, g.id, 'group.updated') };
    },
  });

  const remove = defineRoute({
    operationId: 'deleteGroup',
    method: 'DELETE',
    path: '/groups/:id',
    summary: 'Delete a group',
    tags: ['groups'],
    scopes: ['members:admin'],
    versioned: 'groups',
    params,
    responses: { 200: z.object({ object: z.literal('group'), id: z.number(), deleted: z.literal(true) }) },
    handler: (ctx) => {
      const g = loadGroup(ctx, ctx.input.params.id);
      ctx.mutate(groupTarget(g), () => run(ctx.deps.db, 'DELETE FROM groups WHERE id = ?', g.id));
      ctx.deps.events.toWorkspace(g.workspace_id, 'group.deleted', { id: g.id });
      return { body: isLegacy(ctx) ? ok : { object: 'group' as const, id: g.id, deleted: true as const } };
    },
  });

  const members = defineRoute({
    operationId: 'setGroupMembers',
    method: 'PUT',
    path: '/groups/:id/members',
    summary: "Replace a group's member list",
    tags: ['groups'],
    scopes: ['members:admin'],
    params,
    body: z.object({ userIds: userIdsSchema }),
    responses,
    handler: (ctx) => {
      const g = loadGroup(ctx, ctx.input.params.id);
      ctx.mutate(groupTarget(g), () => setMembers(ctx.deps.db, g.id, assertWorkspaceMembers(ctx.deps.db, g.workspace_id, ctx.input.body.userIds)));
      return { body: respond(ctx, g.id, 'group.updated') };
    },
  });

  return [create, update, remove, members];
}
