import { z } from 'zod';
import { noteAudit } from '../api/audit.ts';
import { problem } from '../api/problems.ts';
import { defineRoute, type HandlerContext, type RouteEntry } from '../api/registry.ts';
import { all, now, one, run } from '../db/db.ts';
import type { ChannelRow } from '../db/rows.ts';
import {
  AUTHOR_NAME, getPlugin, getSubscription, lookUp, markSeen, MAX_PER_WORKSPACE, nextCheck, slugFrom, subscriptionJson, type SubscriptionRow,
} from '../integrations/wporg.ts';
import type { FeedKind } from '../integrations/wporg-feed.ts';
import { mayInstall, requireChannel, requireRole } from '../permissions.ts';
import { announceIntegrationUser, createIntegrationUser, removeIntegrationUser } from '../services/integration-users.ts';
import { limit } from './integrationGuard.ts';

// WordPress.org plugins a workspace follows: whose new support topics and reviews go to which channel.
// Like incoming webhooks, admins see and change all of them, and a member who may install
// integrations their own.

type Ctx = HandlerContext<any, any, any>;

const PATH = '/workspaces/:ws/integrations/wordpress-org/plugins';
const wsParams = z.object({ ws: z.coerce.number().int().positive() });
const itemParams = wsParams.extend({ id: z.coerce.number().int().positive() });
const int = () => z.number().int();

const pluginSchema = z.object({
  object: z.literal('wordpress_org_plugin'), id: int(), workspaceId: int(), channelId: int(), slug: z.string(), name: z.string(), url: z.string(),
  topics: z.boolean(), reviews: z.boolean(), paused: z.boolean(),
  status: z.enum(['ok', 'retrying', 'failing', 'gone', 'on_hold', 'paused']),
  onHold: z.enum(['author_removed', 'not_allowed', 'not_member', 'archived', 'read_only']).nullable(),
  checkedAt: int().nullable(), failingSince: int().nullable(), createdBy: int().nullable(), createdAt: int(),
});

const wsTarget = (ws: number) => ({ type: 'workspace', id: ws, workspaceId: ws });

function requireInstall(ctx: Ctx, ws: number): void {
  requireRole(ctx.deps.db, ws, ctx.user!.id);
  if (!mayInstall(ctx.deps.db, ws, ctx.user!.id)) throw problem('forbidden', { detail: 'Admins only' });
  ctx.checkWrite(wsTarget(ws));
}

// Someone else's looks the same as a missing one to a member.
function loadSubscription(ctx: Ctx, ws: number, id: number): SubscriptionRow {
  const { db } = ctx.deps;
  const admin = requireRole(db, ws, ctx.user!.id) === 'ADMIN';
  const sub = getSubscription(db, id);
  if (!sub || sub.workspace_id !== ws || (!admin && sub.created_by !== ctx.user!.id)) throw problem('not-found');
  return sub;
}

function requireOpenChannel(ctx: Ctx, ws: number, id: number): ChannelRow {
  const channel = requireChannel(ctx.deps.db, ctx.user!.id, id);
  if (channel.workspace_id !== ws) throw problem('not-found');
  if (channel.archived) throw problem('conflict', { code: 'archived', detail: 'This channel is archived' });
  return channel;
}

function requireFree(ctx: Ctx, channelId: number, slug: string): void {
  if (one(ctx.deps.db, 'SELECT 1 FROM wporg_subscriptions WHERE channel_id = ? AND slug = ?', channelId, slug)) {
    throw problem('conflict', { code: 'wordpress_org_exists', detail: 'This plugin already posts to that channel' });
  }
}

function requireRoom(ctx: Ctx, ws: number): void {
  if (one<{ n: number }>(ctx.deps.db, 'SELECT count(*) AS n FROM wporg_subscriptions WHERE workspace_id = ?', ws)!.n >= MAX_PER_WORKSPACE) {
    throw problem('conflict', { code: 'too_many_wordpress_org', detail: `A workspace can follow up to ${MAX_PER_WORKSPACE} plugins` });
  }
}

const listPlugins = defineRoute({
  operationId: 'listWordpressOrgPlugins',
  method: 'GET',
  path: PATH,
  summary: 'The WordPress.org plugins whose support topics and reviews go to a channel, and how their last check went. Admins see all of them, a member their own',
  tags: ['integrations'],
  scopes: ['apps:admin'],
  peopleOnly: true,
  params: wsParams,
  responses: { 200: z.object({ object: z.literal('list'), data: z.array(pluginSchema), nextCursor: z.null() }) },
  handler: (ctx) => {
    const { db } = ctx.deps;
    const ws = ctx.input.params.ws;
    const admin = requireRole(db, ws, ctx.user!.id) === 'ADMIN';
    ctx.authorize(wsTarget(ws));
    const rows = all<SubscriptionRow>(db, `SELECT * FROM wporg_subscriptions WHERE workspace_id = ? ${admin ? '' : 'AND created_by = ?'} ORDER BY id`,
      ws, ...(admin ? [] : [ctx.user!.id]));
    return { body: { object: 'list', data: rows.map((row) => subscriptionJson(ctx.deps, row)), nextCursor: null } };
  },
});

const addPlugin = defineRoute({
  operationId: 'addWordpressOrgPlugin',
  method: 'POST',
  path: PATH,
  summary: "Post a WordPress.org plugin's new support topics, reviews or both to a channel. The plugin is looked up on WordPress.org first, and only what comes after that is posted",
  tags: ['integrations'],
  scopes: ['apps:admin'],
  peopleOnly: true,
  params: wsParams,
  body: z.object({
    plugin: z.string().trim().min(1).max(500), channelId: z.number().int().positive(), topics: z.boolean().default(true), reviews: z.boolean().default(true),
  }).refine((b) => b.topics || b.reviews, { message: 'Pick support topics, reviews or both', path: ['topics'] }),
  responses: { 201: pluginSchema },
  problems: ['bad-request', 'forbidden', 'not-found', 'conflict', 'busy', 'rate-limited'],
  handler: async (ctx) => {
    const { deps } = ctx;
    const { db } = deps;
    const { ws } = ctx.input.params;
    const { plugin, channelId, topics, reviews } = ctx.input.body;
    requireInstall(ctx, ws);
    requireOpenChannel(ctx, ws, channelId);
    const slug = slugFrom(plugin);
    if (!slug) {
      throw problem('bad-request', {
        code: 'wordpress_org_address', detail: 'Enter the plugin’s address on WordPress.org, or its slug: the last part of that address, such as contact-form-7',
      });
    }
    requireRoom(ctx, ws);
    requireFree(ctx, channelId, slug);
    limit(ctx, 'wordpress-org');
    const kinds: FeedKind[] = [...(topics ? ['topics' as const] : []), ...(reviews ? ['reviews' as const] : [])];
    const found = await lookUp(db, slug, kinds);
    if (found === 'gone') throw problem('not-found', { code: 'wordpress_org_not_found', detail: `WordPress.org has no plugin called ${slug}` });
    if (found === 'unreachable') throw problem('busy', { code: 'wordpress_org_unavailable', detail: 'WordPress.org isn’t answering right now. Try again in a few minutes' });

    requireInstall(ctx, ws);
    requireOpenChannel(ctx, ws, channelId);
    const sub = ctx.mutate(wsTarget(ws), () => {
      requireRoom(ctx, ws);
      requireFree(ctx, channelId, slug);
      const at = now();
      run(db, 'INSERT INTO wporg_plugins (slug, name, next_at, checked_at) VALUES (?, ?, ?, ?) ON CONFLICT(slug) DO NOTHING', slug, found.plugin, nextCheck(at), at);
      const author = createIntegrationUser(db, ws, AUTHOR_NAME);
      const id = Number(run(db,
        `INSERT INTO wporg_subscriptions (workspace_id, channel_id, slug, topics, reviews, user_id, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, ws, channelId, slug, topics ? 1 : 0, reviews ? 1 : 0, author, ctx.user!.id, at, at).lastInsertRowid);
      for (const kind of kinds) markSeen(db, id, kind, found.feeds[kind]!);
      noteAudit(ctx.requestId, { targetType: 'wordpress_org_plugin', targetId: id });
      announceIntegrationUser(deps, ws, author);
      return getSubscription(db, id)!;
    });
    return { status: 201, body: subscriptionJson(deps, sub) };
  },
});

const updatePlugin = defineRoute({
  operationId: 'updateWordpressOrgPlugin',
  method: 'PATCH',
  path: `${PATH}/:id`,
  summary: 'Pause or resume a WordPress.org plugin, move it to another channel, or choose what it posts. It posts for whoever changed it last',
  tags: ['integrations'],
  scopes: ['apps:admin'],
  peopleOnly: true,
  params: itemParams,
  body: z.object({ channelId: z.number().int().positive(), topics: z.boolean(), reviews: z.boolean(), paused: z.boolean() }).partial(),
  responses: { 200: pluginSchema },
  problems: ['bad-request', 'forbidden', 'not-found', 'conflict', 'rate-limited'],
  handler: (ctx) => {
    const { deps } = ctx;
    const { db } = deps;
    const { ws, id } = ctx.input.params;
    const b = ctx.input.body;
    requireInstall(ctx, ws);
    const cur = loadSubscription(ctx, ws, id);
    limit(ctx, 'wordpress-org');
    const channelId = b.channelId ?? cur.channel_id;
    const topics = b.topics ?? cur.topics === 1;
    const reviews = b.reviews ?? cur.reviews === 1;
    const paused = b.paused ?? cur.paused === 1;
    if (!topics && !reviews) throw problem('bad-request', { code: 'nothing_picked', detail: 'Pick support topics, reviews or both' });
    if (!paused || b.channelId !== undefined) requireOpenChannel(ctx, ws, channelId);
    if (channelId !== cur.channel_id) requireFree(ctx, channelId, cur.slug);
    // What it wasn't following until now starts from what's new at the next check.
    const since = (on: boolean, was: number, mark: number | null) => (on && was === 1 && !paused && !cur.paused ? mark : null);
    const topicsSince = since(topics, cur.topics, cur.topics_since);
    const reviewsSince = since(reviews, cur.reviews, cur.reviews_since);
    const sub = ctx.mutate(wsTarget(ws), () => {
      const at = now();
      run(db, `UPDATE wporg_subscriptions SET channel_id = ?, topics = ?, reviews = ?, topics_since = ?, reviews_since = ?, paused = ?, created_by = ?, updated_at = ? WHERE id = ?`,
        channelId, topics ? 1 : 0, reviews ? 1 : 0, topicsSince, reviewsSince, paused ? 1 : 0, paused ? cur.created_by : ctx.user!.id, at, id);
      if (!paused && ((topics && topicsSince == null) || (reviews && reviewsSince == null))) {
        run(db, 'UPDATE wporg_plugins SET next_at = min(next_at, ?) WHERE slug = ? AND failures = 0', at, cur.slug);
      }
      noteAudit(ctx.requestId, {
        targetType: 'wordpress_org_plugin', targetId: id, changes: { channelId: [cur.channel_id, channelId], paused: [cur.paused === 1, paused] },
      });
      return getSubscription(db, id)!;
    });
    return { body: subscriptionJson(deps, sub) };
  },
});

const removePlugin = defineRoute({
  operationId: 'removeWordpressOrgPlugin',
  method: 'DELETE',
  path: `${PATH}/:id`,
  summary: 'Stop posting a WordPress.org plugin to its channel. Threads it already posted stay',
  tags: ['integrations'],
  scopes: ['apps:admin'],
  peopleOnly: true,
  params: itemParams,
  responses: { 200: z.object({ ok: z.literal(true) }) },
  problems: ['forbidden', 'not-found'],
  handler: (ctx) => {
    const { db } = ctx.deps;
    const { ws, id } = ctx.input.params;
    const sub = loadSubscription(ctx, ws, id);
    ctx.mutate(wsTarget(ws), () => {
      run(db, 'DELETE FROM wporg_subscriptions WHERE id = ?', sub.id);
      removeIntegrationUser(db, ws, sub.user_id);
      noteAudit(ctx.requestId, { targetType: 'wordpress_org_plugin', targetId: sub.id });
    });
    return { body: { ok: true as const } };
  },
});

const routes: RouteEntry[] = [listPlugins, addPlugin, updatePlugin, removePlugin];
export default routes;
