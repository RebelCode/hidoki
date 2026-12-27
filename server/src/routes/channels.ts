import { z } from 'zod';
import { noteAudit } from '../api/audit.ts';
import { cursorParam, decodeCursor, isLegacy, legacyForPlainSessions, limitParam, listSchema, page, parseQuery } from '../api/lists.ts';
import { defineRoute, type HandlerContext, type RouteEntry } from '../api/registry.ts';
import { all, jsonParse, nextId, now, one, run, type DB } from '../db/db.ts';
import type { ChannelRow } from '../db/rows.ts';
import { badRequest, conflict, forbidden } from '../errors.ts';
import { ok, type Deps } from '../http.ts';
import { pictureSettled } from '../importers/twist/mask-pictures.ts';
import { isAdmin, requireChannel, requireRole, visibleUserIdsForChannel, workspaceRole } from '../permissions.ts';
import { inviteNeedsApproval, invitePolicy } from '../services/approvals.ts';
import { localDay, userTimezone } from '../services/auto-read.ts';
import { markChannelThreadsRead, publishUnread } from '../services/notify.ts';
import { unindexWhere } from '../services/search-index.ts';
import { assertSymbol, symbolColumn, symbolSchema } from '../services/channel-symbols.ts';
import { linkLogoFile, releaseLogoFile } from '../services/logos.ts';
import { createGeneralThread } from '../services/system-messages.ts';
import { publishThread } from './threads.ts';
import { channelJson } from '../services/serialize.ts';
import { assertWorkspaceMembers, userIdsSchema } from './groups.ts';
import { channelTarget } from './threads.ts';

const channelFields = {
  name: z.string().trim().min(1).max(80),
  description: z.string().max(2000),
  public: z.boolean(),
  color: z.number().int().min(0).max(1000).nullable(),
  icon: z.number().int().min(0).max(1000).nullable(),
  // A built-in icon or one emoji drawn in place of the #. Null draws the # (or the lock).
  symbol: symbolSchema,
  defaultRecipients: userIdsSchema,
  defaultGroups: z.array(z.number().int().positive()).max(500),
  useDefaultRecipients: z.boolean(),
};

export const channelSchema = z.object({
  object: z.literal('channel'),
  id: z.number(),
  workspaceId: z.number(),
  name: z.string(),
  description: z.string(),
  creator: z.number().nullable(),
  public: z.boolean(),
  archived: z.boolean(),
  color: z.number().nullable(),
  icon: z.number().nullable(),
  symbol: symbolSchema,
  // The 192px copy of the admin-uploaded logo, drawn in place of the symbol. Null when there is none.
  logoUrl: z.string().nullable(),
  createdAt: z.number(),
  memberIds: z.array(z.number()),
  isMember: z.boolean(),
  favorited: z.boolean(),
  mutedUntil: z.number().nullable(),
  autoReadDaily: z.boolean(),
  alerts: z.boolean(),
  notify: z.enum(['all', 'mentions', 'none']).nullable(),
});

// Tells everyone who can see the channel now, or could before the change, about it.
export function publishChannel(deps: Deps, channelId: number, before: number[] = []) {
  const ch = one<ChannelRow>(deps.db, 'SELECT * FROM channels WHERE id = ?', channelId)!;
  for (const uid of new Set([...visibleUserIdsForChannel(deps.db, channelId), ...before])) {
    deps.events.toUsers([uid], 'channel.updated', ch.workspace_id, channelJson(deps.db, ch, uid));
  }
}

type Ctx = HandlerContext<any, any, any>;
const channelOut = (ctx: Ctx, channelId: number) => {
  const json = channelJson(ctx.deps.db, one<ChannelRow>(ctx.deps.db, 'SELECT * FROM channels WHERE id = ?', channelId)!, ctx.user!.id);
  return { channel: isLegacy(ctx) ? json : { object: 'channel' as const, ...json } };
};

let operations: RouteEntry[] | undefined;

// Joining, leaving and muting, the person-facing channel actions. Built on first use, like the
// other registry modules that import each other.
export function channelOperations(): RouteEntry[] {
  return (operations ??= legacyForPlainSessions(buildOperations()));
}

function buildOperations(): RouteEntry[] {
  const params = z.object({ id: z.coerce.number().int().positive() });
  const responses = { 200: z.object({ channel: channelSchema.extend({ object: z.literal('channel').optional() }) }) };
  const join = defineRoute({
    operationId: 'joinChannel',
    method: 'POST',
    path: '/channels/:id/join',
    summary: 'Join a channel',
    tags: ['channels'],
    mcp: true,
    scopes: ['channels:write'],
    params,
    responses,
    handler: (ctx) => {
      const { db } = ctx.deps;
      const user = ctx.user!;
      const channel = requireChannel(db, user.id, ctx.input.params.id);
      requireRole(db, channel.workspace_id, user.id, 'USER');
      ctx.mutate(channelTarget(channel), () => {
        const added = run(db, 'INSERT OR IGNORE INTO channel_members (channel_id, user_id, joined_at) VALUES (?, ?, ?)', channel.id, user.id, now()).changes;
        if (added) markChannelThreadsRead(db, channel.id, [user.id]);
      });
      publishChannel(ctx.deps, channel.id);
      return { body: channelOut(ctx, channel.id) };
    },
  });
  const leave = defineRoute({
    operationId: 'leaveChannel',
    method: 'POST',
    path: '/channels/:id/leave',
    summary: 'Leave a channel',
    tags: ['channels'],
    mcp: true,
    scopes: ['channels:write'],
    params,
    responses,
    handler: (ctx) => {
      const { db } = ctx.deps;
      const user = ctx.user!;
      const channel = requireChannel(db, user.id, ctx.input.params.id);
      const before = visibleUserIdsForChannel(db, channel.id);
      ctx.mutate(channelTarget(channel), () => {
        if (!channel.public && workspaceRole(db, channel.workspace_id, user.id) !== 'GUEST') {
          const others = one<{ n: number }>(db,
            `SELECT count(*) AS n FROM channel_members m
             JOIN workspace_users wu ON wu.workspace_id = ? AND wu.user_id = m.user_id AND wu.removed = 0 AND wu.role != 'GUEST'
             WHERE m.channel_id = ? AND m.user_id != ?`, channel.workspace_id, channel.id, user.id)!.n;
          const isMember = one(db, 'SELECT 1 FROM channel_members WHERE channel_id = ? AND user_id = ?', channel.id, user.id);
          if (isMember && others === 0) throw conflict('You are the last member of this private channel; delete it instead', 'last_member');
        }
        run(db, 'DELETE FROM channel_members WHERE channel_id = ? AND user_id = ?', channel.id, user.id);
      });
      publishChannel(ctx.deps, channel.id, before);
      return { body: channelOut(ctx, channel.id) };
    },
  });
  const mute = defineRoute({
    operationId: 'muteChannel',
    method: 'POST',
    path: '/channels/:id/mute',
    summary: 'Mute a channel until a time, or unmute it',
    tags: ['channels', 'state'],
    mcp: true,
    scopes: ['inbox:write', 'channels:read'],
    params,
    body: z.object({ until: z.number().int().nonnegative().nullable() }),
    responses,
    handler: (ctx) => {
      const { db } = ctx.deps;
      const user = ctx.user!;
      const channel = requireChannel(db, user.id, ctx.input.params.id);
      // Muting changes your membership row; it never creates one, so it can't stand in for joining.
      if (!one(db, 'SELECT 1 FROM channel_members WHERE channel_id = ? AND user_id = ?', channel.id, user.id)) {
        throw forbidden('Join the channel to mute it');
      }
      ctx.mutate(channelTarget(channel), () => {
        run(db, 'UPDATE channel_members SET muted_until = ? WHERE channel_id = ? AND user_id = ?', ctx.input.body.until || null, channel.id, user.id);
      });
      return { body: channelOut(ctx, channel.id) };
    },
  });
  const autoRead = defineRoute({
    operationId: 'setChannelAutoRead',
    method: 'POST',
    path: '/channels/:id/auto-read',
    summary: 'Turn on or off marking the channel read at the end of each day in your timezone',
    tags: ['channels', 'state'],
    mcp: true,
    scopes: ['inbox:write', 'channels:read'],
    params,
    body: z.object({ enabled: z.boolean() }),
    responses,
    handler: (ctx) => {
      const { db } = ctx.deps;
      const user = ctx.user!;
      const channel = requireChannel(db, user.id, ctx.input.params.id);
      if (!one(db, 'SELECT 1 FROM channel_members WHERE channel_id = ? AND user_id = ?', channel.id, user.id)) {
        throw forbidden('Join the channel to change this');
      }
      const { enabled } = ctx.input.body;
      // Starting today, so turning it on never clears what's unread right now.
      ctx.mutate(channelTarget(channel), () => {
        const was = one<{ auto_read_daily: number }>(db, 'SELECT auto_read_daily FROM channel_members WHERE channel_id = ? AND user_id = ?', channel.id, user.id)!.auto_read_daily === 1;
        const day = enabled ? (was ? undefined : localDay(userTimezone(db, user.id))) : null;
        if (day === undefined) return;
        run(db, 'UPDATE channel_members SET auto_read_daily = ?, auto_read_day = ? WHERE channel_id = ? AND user_id = ?', enabled ? 1 : 0, day, channel.id, user.id);
      });
      return { body: channelOut(ctx, channel.id) };
    },
  });
  const notify = defineRoute({
    operationId: 'setChannelNotify',
    method: 'POST',
    path: '/channels/:id/notify',
    summary: "Choose which posts in an alerts channel notify you: all, mentions (the default, also null) or none. Ignored while the channel isn't an alerts channel",
    tags: ['channels', 'state'],
    mcp: true,
    scopes: ['inbox:write', 'channels:read'],
    params,
    body: z.object({ level: z.enum(['all', 'mentions', 'none']).nullable() }),
    responses,
    handler: (ctx) => {
      const { db } = ctx.deps;
      const user = ctx.user!;
      const channel = requireChannel(db, user.id, ctx.input.params.id);
      if (!one(db, 'SELECT 1 FROM channel_members WHERE channel_id = ? AND user_id = ?', channel.id, user.id)) {
        throw forbidden('Join the channel to change this');
      }
      ctx.mutate(channelTarget(channel), () => {
        run(db, 'UPDATE channel_members SET notify = ? WHERE channel_id = ? AND user_id = ?', ctx.input.body.level, channel.id, user.id);
      });
      // The level is the caller's own, so only their other sessions need the new copy.
      const ch = one<ChannelRow>(db, 'SELECT * FROM channels WHERE id = ?', channel.id)!;
      ctx.deps.events.toUsers([user.id], 'channel.updated', ch.workspace_id, channelJson(db, ch, user.id));
      return { body: channelOut(ctx, channel.id) };
    },
  });
  return [join, leave, mute, autoRead, notify, ...manageOperations()];
}

// Listing, creating and managing channels: the creator or an admin manages one, and any member
// may edit its name and details.
function manageOperations(): RouteEntry[] {
  const params = z.object({ id: z.coerce.number().int().positive() });
  const wsParams = z.object({ ws: z.coerce.number().int().positive() });
  const responses = { 200: z.object({ channel: channelSchema.extend({ object: z.literal('channel').optional() }) }) };
  const getRow = (db: DB, id: number) => one<ChannelRow>(db, 'SELECT * FROM channels WHERE id = ?', id)!;

  const checkGroups = (db: DB, wsId: number, ids: number[]) => {
    for (const id of ids) {
      if (!one(db, 'SELECT 1 FROM groups WHERE id = ? AND workspace_id = ?', id, wsId)) throw badRequest(`Unknown group ${id}`);
    }
  };

  // The channel, visible to the user and inside the credential's limits, with the right to change it.
  const load = (ctx: Ctx, id: number, need: 'manage' | 'edit' | 'see') => {
    const { db } = ctx.deps;
    const userId = ctx.user!.id;
    const channel = requireChannel(db, userId, id);
    ctx.authorize(channelTarget(channel));
    if (need === 'see') return channel;
    requireRole(db, channel.workspace_id, userId, 'USER');
    if (channel.creator === userId || isAdmin(db, channel.workspace_id, userId)) return channel;
    if (need === 'manage') throw forbidden('Only the channel creator or a workspace admin can do this');
    if (!one(db, 'SELECT 1 FROM channel_members WHERE channel_id = ? AND user_id = ?', id, userId)) throw forbidden('Join the channel to edit it');
    return channel;
  };

  const list = defineRoute({
    operationId: 'listChannels',
    method: 'GET',
    path: '/workspaces/:ws/channels',
    summary: 'List the channels you can see in a workspace',
    tags: ['channels'],
    mcp: true,
    scopes: ['channels:read'],
    params: wsParams,
    query: z.object({ archived: z.string().optional(), limit: z.string().optional(), cursor: z.string().optional() }),
    responses: { 200: listSchema(channelSchema) },
    handler: (ctx) => {
      const { db } = ctx.deps;
      const user = ctx.user!;
      const wsId = ctx.input.params.ws;
      requireRole(db, wsId, user.id);
      ctx.authorize({ type: 'workspace', id: wsId, workspaceId: wsId });
      const visible = (filter: string) => `SELECT c.* FROM channels c
         JOIN workspace_users wu ON wu.workspace_id = c.workspace_id AND wu.user_id = ? AND wu.removed = 0
         WHERE c.workspace_id = ? ${filter}
         AND ((c.public = 1 AND wu.role != 'GUEST') OR EXISTS (SELECT 1 FROM channel_members m WHERE m.channel_id = c.id AND m.user_id = wu.user_id))`;
      const archivedFilter = (archived: string) => (archived === 'all' ? '' : archived === '1' ? 'AND c.archived = 1' : 'AND c.archived = 0');
      const allow = ctx.credential?.channelIds ?? null;
      if (isLegacy(ctx)) {
        const rows = all<ChannelRow>(db, `${visible(archivedFilter(ctx.input.query.archived ?? '0'))} ORDER BY c.name COLLATE NOCASE`, user.id, wsId)
          .filter((ch) => !allow || allow.includes(ch.id));
        return { body: { channels: rows.map((ch) => channelJson(db, ch, user.id)) } };
      }
      const q = parseQuery(z.object({ archived: z.enum(['0', '1', 'all']).default('0'), limit: limitParam, cursor: cursorParam }), ctx.c.req.query());
      const filters = { ws: wsId, archived: q.archived };
      const after = decodeCursor(q.cursor, filters, ['string', 'number']);
      const rows = allow && !allow.length ? [] : all<ChannelRow>(db,
        `${visible(archivedFilter(q.archived))}
         ${allow ? `AND c.id IN (${allow.map(() => '?').join(', ')})` : ''}
         ${after ? 'AND (c.name COLLATE NOCASE > ? OR (c.name COLLATE NOCASE = ? AND c.id > ?))' : ''}
         ORDER BY c.name COLLATE NOCASE, c.id LIMIT ?`,
        user.id, wsId, ...(allow ?? []), ...(after ? [after[0], after[0], after[1]] : []), q.limit + 1);
      return { body: page(rows, q.limit, (r) => [r.name, r.id], filters, (r) => ({ object: 'channel' as const, ...channelJson(db, r, user.id), version: r.version })) };
    },
  });

  const create = defineRoute({
    operationId: 'createChannel',
    method: 'POST',
    path: '/workspaces/:ws/channels',
    summary: 'Create a channel',
    tags: ['channels'],
    mcp: true,
    scopes: ['channels:write'],
    idempotent: true,
    params: wsParams,
    body: z.object({
      ...channelFields,
      description: channelFields.description.default(''),
      public: channelFields.public.default(true),
      color: channelFields.color.optional(),
      icon: channelFields.icon.optional(),
      symbol: channelFields.symbol.optional(),
      userIds: userIdsSchema.default([]),
      defaultRecipients: channelFields.defaultRecipients.default([]),
      defaultGroups: channelFields.defaultGroups.default([]),
      useDefaultRecipients: channelFields.useDefaultRecipients.default(false),
      // Opt-in so API callers that script channels don't get a thread they didn't ask for.
      generalThread: z.boolean().default(false),
      // Admins only: posts from integrations, bots and agents stay out of the Inbox unless they mention someone.
      alerts: z.boolean().default(false),
    }),
    responses: { 201: responses[200] },
    handler: (ctx) => {
      const { deps } = ctx;
      const { db, events } = deps;
      const user = ctx.user!;
      const wsId = ctx.input.params.ws;
      const body = ctx.input.body;
      requireRole(db, wsId, user.id, 'USER');
      assertSymbol(body.symbol);
      // A credential fenced into some channels would step outside its fence by making a new one.
      if (ctx.credential?.channelIds) throw forbidden("A channel-limited credential can't create channels");
      if (body.alerts) requireRole(db, wsId, user.id, 'ADMIN');
      if (body.userIds.some((uid) => uid !== user.id) && invitePolicy(db, ctx.credential, wsId)) {
        throw inviteNeedsApproval('Agents add people here only with approval; create the channel without userIds, then add them with PUT /channels/{id}/members');
      }
      const { id, generalId } = ctx.mutate({ type: 'channel', workspaceId: wsId }, () => {
        const members = assertWorkspaceMembers(db, wsId, [user.id, ...body.userIds]);
        assertWorkspaceMembers(db, wsId, body.defaultRecipients);
        checkGroups(db, wsId, body.defaultGroups);
        const id = nextId(db, 'channels');
        const t = now();
        run(db,
          `INSERT INTO channels (id, workspace_id, name, description, creator, public, color, icon, symbol, created_at,
           default_recipients, default_groups, use_default_recipients, alerts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          id, wsId, body.name, body.description, user.id, body.public ? 1 : 0, body.color ?? null, body.icon ?? null, symbolColumn(body.symbol), t,
          JSON.stringify(body.defaultRecipients), JSON.stringify(body.defaultGroups), body.useDefaultRecipients ? 1 : 0, body.alerts ? 1 : 0);
        for (const uid of members) run(db, 'INSERT INTO channel_members (channel_id, user_id, joined_at) VALUES (?, ?, ?)', id, uid, t);
        noteAudit(ctx.requestId, { targetId: id });
        return { id, generalId: body.generalThread ? createGeneralThread(db, { id, workspace_id: wsId }, user.id, visibleUserIdsForChannel(db, id)) : null };
      });
      const ch = getRow(db, id);
      for (const uid of visibleUserIdsForChannel(db, id)) events.toUsers([uid], 'channel.created', wsId, channelJson(db, ch, uid));
      if (generalId) publishThread(deps, generalId, 'thread.created');
      return { status: 201, body: channelOut(ctx, id) };
    },
  });

  const get = defineRoute({
    operationId: 'getChannel',
    method: 'GET',
    path: '/channels/:id',
    summary: 'Read a channel',
    tags: ['channels'],
    mcp: true,
    scopes: ['channels:read'],
    versioned: 'channels',
    params,
    responses,
    handler: (ctx) => ({ body: channelOut(ctx, load(ctx, ctx.input.params.id, 'see').id) }),
  });

  const update = defineRoute({
    operationId: 'updateChannel',
    method: 'PATCH',
    path: '/channels/:id',
    summary: "Change a channel's name, description, look, visibility or default recipients. Only admins may set alerts",
    tags: ['channels'],
    mcp: true,
    scopes: ['channels:write'],
    versioned: 'channels',
    params,
    body: z.object({
      ...channelFields,
      alerts: z.boolean(),
      // An uploaded image's file id, or null to remove the logo. Workspace admins only. Create
      // doesn't take it: the logo is added once the channel exists.
      logoFileId: z.string().min(1).max(64).nullable(),
    }).partial(),
    responses,
    handler: (ctx) => {
      const { db } = ctx.deps;
      const body = ctx.input.body;
      assertSymbol(body.symbol);
      const channel = load(ctx, ctx.input.params.id, body.public === undefined ? 'edit' : 'manage');
      if (body.logoFileId !== undefined || body.alerts !== undefined) requireRole(db, channel.workspace_id, ctx.user!.id, 'ADMIN');
      const before = visibleUserIdsForChannel(db, channel.id);
      ctx.mutate(channelTarget(channel), () => {
        if (body.logoFileId && body.logoFileId !== channel.logo_file_id) linkLogoFile(db, channel.workspace_id, body.logoFileId, ctx.user!.id);
        if (body.defaultRecipients) assertWorkspaceMembers(db, channel.workspace_id, body.defaultRecipients);
        if (body.defaultGroups) checkGroups(db, channel.workspace_id, body.defaultGroups);
        run(db,
          `UPDATE channels SET name = coalesce(?, name), description = coalesce(?, description), public = coalesce(?, public),
           default_recipients = coalesce(?, default_recipients), default_groups = coalesce(?, default_groups),
           use_default_recipients = coalesce(?, use_default_recipients) WHERE id = ?`,
          body.name ?? null, body.description ?? null, body.public === undefined ? null : body.public ? 1 : 0,
          body.defaultRecipients ? JSON.stringify(body.defaultRecipients) : null,
          body.defaultGroups ? JSON.stringify(body.defaultGroups) : null,
          body.useDefaultRecipients === undefined ? null : body.useDefaultRecipients ? 1 : 0, channel.id);
        if (body.color !== undefined) run(db, 'UPDATE channels SET color = ? WHERE id = ?', body.color, channel.id);
        if (body.icon !== undefined) run(db, 'UPDATE channels SET icon = ? WHERE id = ?', body.icon, channel.id);
        if (body.symbol !== undefined) run(db, 'UPDATE channels SET symbol = ? WHERE id = ?', symbolColumn(body.symbol), channel.id);
        if (body.logoFileId !== undefined) {
          run(db, 'UPDATE channels SET logo_file_id = ? WHERE id = ?', body.logoFileId, channel.id);
          if (channel.logo_file_id !== body.logoFileId) releaseLogoFile(db, channel.workspace_id, channel.logo_file_id);
        }
        if (body.alerts !== undefined) run(db, 'UPDATE channels SET alerts = ? WHERE id = ?', body.alerts ? 1 : 0, channel.id);
        const had = new Set(before);
        markChannelThreadsRead(db, channel.id, visibleUserIdsForChannel(db, channel.id).filter((uid) => !had.has(uid)));
        noteAudit(ctx.requestId, { changes: {
          ...Object.fromEntries((['name', 'description', 'public', 'alerts'] as const)
            .filter((k) => body[k] !== undefined).map((k) => [k, [k === 'public' || k === 'alerts' ? !!channel[k] : channel[k], body[k]] as const])),
          ...(body.symbol !== undefined ? { symbol: [jsonParse(channel.symbol, null), body.symbol] as const } : {}),
          ...(body.logoFileId !== undefined ? { logoFileId: [channel.logo_file_id, body.logoFileId] as const } : {}),
        } });
      });
      publishChannel(ctx.deps, channel.id, before);
      return { body: channelOut(ctx, channel.id) };
    },
  });

  const archiving = ([['archive', 'archiveChannel', 'Archive a channel', 1], ['unarchive', 'unarchiveChannel', 'Unarchive a channel', 0]] as const)
    .map(([action, operationId, summary, value]) => defineRoute({
      operationId,
      method: 'POST',
      path: `/channels/:id/${action}`,
      summary,
      tags: ['channels'],
      mcp: true,
      scopes: ['channels:write'],
      params,
      responses,
      handler: (ctx) => {
        const channel = load(ctx, ctx.input.params.id, 'manage');
        ctx.mutate(channelTarget(channel), () => run(ctx.deps.db, 'UPDATE channels SET archived = ? WHERE id = ?', value, channel.id));
        publishChannel(ctx.deps, channel.id);
        return { body: channelOut(ctx, channel.id) };
      },
    }));

  const remove = defineRoute({
    operationId: 'deleteChannel',
    method: 'DELETE',
    path: '/channels/:id',
    summary: 'Delete a channel and everything in it',
    tags: ['channels'],
    scopes: ['channels:write'],
    versioned: 'channels',
    params,
    responses: { 200: z.object({ object: z.literal('channel'), id: z.number(), deleted: z.literal(true) }) },
    handler: (ctx) => {
      const { deps } = ctx;
      const { db, events } = deps;
      const channel = load(ctx, ctx.input.params.id, 'see');
      requireRole(db, channel.workspace_id, ctx.user!.id, 'ADMIN');
      if (one(db, "SELECT 1 FROM import_id_map WHERE source = 'twist' AND workspace_id = ? AND kind = 'channel' AND local_id = ?", channel.workspace_id, channel.id)) {
        throw conflict('This channel is linked to Twist; unlink it before deleting', 'linked_to_twist');
      }
      const audience = visibleUserIdsForChannel(db, channel.id);
      ctx.mutate(channelTarget(channel), () => {
        const threads = 'SELECT id FROM threads WHERE channel_id = ?';
        const comments = 'SELECT id FROM comments WHERE channel_id = ?';
        for (const [kind, ids] of [['thread', threads], ['comment', comments]] as const) {
          unindexWhere(db, `kind = ? AND ref_id IN (${ids})`, kind, channel.id);
          run(db, `DELETE FROM reactions WHERE target_type = ? AND target_id IN (${ids})`, kind, channel.id);
          run(db, `DELETE FROM mentions WHERE target_type = ? AND target_id IN (${ids})`, kind, channel.id);
          run(db, `DELETE FROM file_refs WHERE target_type = ? AND target_id IN (${ids})`, kind, channel.id);
        }
        const pictures = all<{ url: string }>(db, 'SELECT url FROM twist_mask_pictures WHERE workspace_id = ?', channel.workspace_id);
        run(db, 'UPDATE workspaces SET default_channel_id = NULL WHERE default_channel_id = ?', channel.id);
        run(db, 'DELETE FROM channels WHERE id = ?', channel.id);
        for (const { url } of pictures) pictureSettled(db, channel.workspace_id, url);
        releaseLogoFile(db, channel.workspace_id, channel.logo_file_id);
      });
      events.toUsers(audience, 'channel.deleted', channel.workspace_id, { id: channel.id });
      publishUnread(deps, channel.workspace_id, audience);
      return { body: isLegacy(ctx) ? ok : { object: 'channel' as const, id: channel.id, deleted: true as const } };
    },
  });

  const favorites = ([['favorite', 'favoriteChannel', 'Add a channel to your favorites', 1], ['unfavorite', 'unfavoriteChannel', 'Remove a channel from your favorites', 0]] as const)
    .map(([action, operationId, summary, value]) => defineRoute({
      operationId,
      method: 'POST',
      path: `/channels/:id/${action}`,
      summary,
      tags: ['channels', 'state'],
      mcp: true,
      scopes: ['inbox:write', 'channels:read'],
      params,
      responses,
      handler: (ctx) => {
        const channel = load(ctx, ctx.input.params.id, 'see');
        // Favoriting changes your membership row; it never creates one, so it can't stand in for joining.
        if (!one(ctx.deps.db, 'SELECT 1 FROM channel_members WHERE channel_id = ? AND user_id = ?', channel.id, ctx.user!.id)) {
          throw forbidden('Join the channel to favorite it');
        }
        ctx.mutate(channelTarget(channel), () => run(ctx.deps.db,
          'UPDATE channel_members SET favorited = ? WHERE channel_id = ? AND user_id = ?', value, channel.id, ctx.user!.id));
        return { body: channelOut(ctx, channel.id) };
      },
    }));

  const members = defineRoute({
    operationId: 'setChannelMembers',
    method: 'PUT',
    path: '/channels/:id/members',
    summary: "Replace a channel's member list",
    tags: ['channels'],
    mcp: true,
    scopes: ['channels:write'],
    params,
    body: z.object({ userIds: userIdsSchema }),
    responses,
    handler: (ctx) => {
      const { db } = ctx.deps;
      const channel = load(ctx, ctx.input.params.id, 'manage');
      const before = visibleUserIdsForChannel(db, channel.id);
      ctx.mutate(channelTarget(channel), () => {
        const ids = assertWorkspaceMembers(db, channel.workspace_id, ctx.input.body.userIds);
        if (!channel.public && ids.length === 0) throw forbidden('A private channel needs at least one member');
        const keep = new Set(ids);
        const previous = new Set<number>();
        for (const m of all<{ user_id: number }>(db, 'SELECT user_id FROM channel_members WHERE channel_id = ?', channel.id)) {
          previous.add(m.user_id);
          if (!keep.has(m.user_id)) run(db, 'DELETE FROM channel_members WHERE channel_id = ? AND user_id = ?', channel.id, m.user_id);
        }
        for (const uid of ids) run(db, 'INSERT OR IGNORE INTO channel_members (channel_id, user_id, joined_at) VALUES (?, ?, ?)', channel.id, uid, now());
        markChannelThreadsRead(db, channel.id, ids.filter((uid) => !previous.has(uid)));
      });
      publishChannel(ctx.deps, channel.id, before);
      return { body: channelOut(ctx, channel.id) };
    },
  });

  return [list, create, get, update, ...archiving, remove, ...favorites, members];
}
