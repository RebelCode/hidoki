import { createHash } from 'node:crypto';
import type { Context } from 'hono';
import { z } from 'zod';
import { noteAudit } from '../api/audit.ts';
import { problem } from '../api/problems.ts';
import { defineRoute, type HandlerContext, type RouteEntry } from '../api/registry.ts';
import { hashToken, newToken } from '../auth/crypto.ts';
import { GITHUB_BODY_LIMIT } from '../body-limit.ts';
import { all, now, one, run } from '../db/db.ts';
import type { ChannelRow } from '../db/rows.ts';
import { badRequest, HttpError, notFound } from '../errors.ts';
import { clientKey, type RouteModule } from '../http.ts';
import { EVENT_GROUPS, repoFrom } from '../integrations/github-activity.ts';
import {
  AUTHOR_NAME, dealtWith, eventsOf, getSubscription, MAX_PER_WORKSPACE, receive, saveSecret, signedBy, subscriptionByToken, subscriptionJson, type SubscriptionRow,
} from '../integrations/github-events.ts';
import { issuesBeingFiled } from '../integrations/service.ts';
import { mayInstall, requireChannel, requireRole } from '../permissions.ts';
import { addressPrefix, BodyRoom, RateLimiter, TokenBucket } from '../ratelimit.ts';
import { announceIntegrationUser, createIntegrationUser, removeIntegrationUser } from '../services/integration-users.ts';
import { limit } from './integrationGuard.ts';

// GitHub repositories whose activity goes to a channel, and the address their webhooks post it to. As
// with incoming webhooks, admins see and change all of them, and a member who may install integrations
// their own.

type Ctx = HandlerContext<any, any, any>;

const PATH = '/workspaces/:ws/integrations/github-events/repos';
const wsParams = z.object({ ws: z.coerce.number().int().positive() });
const itemParams = wsParams.extend({ id: z.coerce.number().int().positive() });
const int = () => z.number().int();
const eventsSchema = () => z.array(z.enum(EVENT_GROUPS)).min(1).max(EVENT_GROUPS.length);

const repoSchema = z.object({
  object: z.literal('github_event_repo'), id: int(), workspaceId: int(), channelId: int(), repo: z.string(), url: z.string(),
  events: z.array(z.enum(EVENT_GROUPS)), paused: z.boolean(),
  status: z.enum(['waiting', 'ok', 'on_hold', 'paused']),
  onHold: z.enum(['author_removed', 'not_allowed', 'not_member', 'archived', 'read_only', 'secret_holder_left']).nullable(),
  lastDeliveryAt: int().nullable(), createdBy: int().nullable(), createdAt: int(),
});

const wsTarget = (ws: number) => ({ type: 'workspace', id: ws, workspaceId: ws });
const stored = (events: readonly string[]) => JSON.stringify(EVENT_GROUPS.filter((g) => events.includes(g)));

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

function requireFree(ctx: Ctx, channelId: number, repo: string): void {
  if (one(ctx.deps.db, 'SELECT 1 FROM github_subscriptions WHERE channel_id = ? AND repo = ? COLLATE NOCASE', channelId, repo)) {
    throw problem('conflict', { code: 'github_events_exists', detail: 'This repository already posts to that channel' });
  }
}

const listRepos = defineRoute({
  operationId: 'listGithubEventRepos',
  method: 'GET',
  path: PATH,
  summary: 'The GitHub repositories whose activity goes to a channel, and when each was last heard from. Admins see all of them, a member their own',
  tags: ['integrations'],
  scopes: ['apps:admin'],
  peopleOnly: true,
  params: wsParams,
  responses: { 200: z.object({ object: z.literal('list'), data: z.array(repoSchema), nextCursor: z.null() }) },
  handler: (ctx) => {
    const { db } = ctx.deps;
    const ws = ctx.input.params.ws;
    const admin = requireRole(db, ws, ctx.user!.id) === 'ADMIN';
    ctx.authorize(wsTarget(ws));
    const rows = all<SubscriptionRow>(db, `SELECT * FROM github_subscriptions WHERE workspace_id = ? ${admin ? '' : 'AND created_by = ?'} ORDER BY id`,
      ws, ...(admin ? [] : [ctx.user!.id]));
    return { body: { object: 'list', data: rows.map((row) => subscriptionJson(ctx.deps, row)), nextCursor: null } };
  },
});

const addRepo = defineRoute({
  operationId: 'addGithubEventRepo',
  method: 'POST',
  path: PATH,
  summary: "Post a GitHub repository's activity to a channel. The answer has the payload URL and the secret for the repository's webhook, both shown once",
  tags: ['integrations'],
  scopes: ['apps:admin'],
  peopleOnly: true,
  params: wsParams,
  body: z.object({
    repo: z.string().trim().min(1).max(500), channelId: z.number().int().positive(),
    events: eventsSchema().default(EVENT_GROUPS.filter((g) => g !== 'comments')),
  }),
  // A replay under the same Idempotency-Key has both null and secretShownOnce.
  responses: { 201: repoSchema.extend({ payloadUrl: z.string().nullable(), secret: z.string().nullable(), secretShownOnce: z.literal(true).optional() }) },
  problems: ['bad-request', 'forbidden', 'not-found', 'conflict', 'rate-limited'],
  handler: (ctx) => {
    const { deps } = ctx;
    const { db } = deps;
    const { ws } = ctx.input.params;
    const { channelId, events } = ctx.input.body;
    requireInstall(ctx, ws);
    requireOpenChannel(ctx, ws, channelId);
    const repo = repoFrom(ctx.input.body.repo);
    if (!repo) throw problem('bad-request', { code: 'github_repo_name', detail: 'Enter the repository as owner/name, or paste its address on GitHub' });
    if (one<{ n: number }>(db, 'SELECT count(*) AS n FROM github_subscriptions WHERE workspace_id = ?', ws)!.n >= MAX_PER_WORKSPACE) {
      throw problem('conflict', { code: 'too_many_github_events', detail: `A workspace can follow up to ${MAX_PER_WORKSPACE} repositories` });
    }
    requireFree(ctx, channelId, repo);
    limit(ctx, 'github-events');
    const [token, secret] = [newToken(), newToken()];
    const sub = ctx.mutate(wsTarget(ws), () => {
      const at = now();
      const author = createIntegrationUser(db, ws, AUTHOR_NAME);
      const id = Number(run(db,
        `INSERT INTO github_subscriptions (workspace_id, channel_id, repo, events, token_hash, secret, user_id, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, '', ?, ?, ?, ?)`, ws, channelId, repo, stored(events), hashToken(token), author, ctx.user!.id, at, at).lastInsertRowid);
      saveSecret(db, id, secret, ctx.user!.id);
      noteAudit(ctx.requestId, { targetType: 'github_event_repo', targetId: id });
      announceIntegrationUser(deps, ws, author);
      return getSubscription(db, id)!;
    });
    return { status: 201, body: { ...subscriptionJson(deps, sub), payloadUrl: `${deps.config.publicUrl}/api/v1/hooks/github/${token}`, secret } };
  },
});

const updateRepo = defineRoute({
  operationId: 'updateGithubEventRepo',
  method: 'PATCH',
  path: `${PATH}/:id`,
  summary: "Pause or resume a GitHub repository's posts, move them to another channel, or choose what is posted. It posts for whoever changed it last",
  tags: ['integrations'],
  scopes: ['apps:admin'],
  peopleOnly: true,
  params: itemParams,
  body: z.object({ channelId: z.number().int().positive(), events: eventsSchema(), paused: z.boolean() }).partial(),
  responses: { 200: repoSchema },
  problems: ['forbidden', 'not-found', 'conflict', 'rate-limited'],
  handler: (ctx) => {
    const { deps } = ctx;
    const { db } = deps;
    const { ws, id } = ctx.input.params;
    const b = ctx.input.body;
    requireInstall(ctx, ws);
    const cur = loadSubscription(ctx, ws, id);
    limit(ctx, 'github-events');
    const channelId = b.channelId ?? cur.channel_id;
    const paused = b.paused ?? cur.paused === 1;
    const events = b.events ? stored(b.events) : cur.events;
    if (!paused || b.channelId !== undefined) requireOpenChannel(ctx, ws, channelId);
    if (channelId !== cur.channel_id) requireFree(ctx, channelId, cur.repo);
    const sub = ctx.mutate(wsTarget(ws), () => {
      run(db, 'UPDATE github_subscriptions SET channel_id = ?, events = ?, paused = ?, created_by = ?, updated_at = ? WHERE id = ?',
        channelId, events, paused ? 1 : 0, paused ? cur.created_by : ctx.user!.id, now(), id);
      noteAudit(ctx.requestId, {
        targetType: 'github_event_repo', targetId: id,
        changes: { channelId: [cur.channel_id, channelId], events: [eventsOf(cur), JSON.parse(events)], paused: [cur.paused === 1, paused] },
      });
      return getSubscription(db, id)!;
    });
    return { body: subscriptionJson(deps, sub) };
  },
});

const replaceSecret = defineRoute({
  operationId: 'replaceGithubEventSecret',
  method: 'POST',
  path: `${PATH}/:id/secret`,
  summary: "Make a new secret for a GitHub repository's webhook, shown once. The old one stops working at once, and the payload URL stays the same. From then on it posts for whoever made it",
  tags: ['integrations'],
  scopes: ['apps:admin'],
  peopleOnly: true,
  params: itemParams,
  responses: { 200: repoSchema.extend({ secret: z.string().nullable(), secretShownOnce: z.literal(true).optional() }) },
  problems: ['forbidden', 'not-found', 'rate-limited'],
  handler: (ctx) => {
    const { deps } = ctx;
    const { db } = deps;
    const { ws, id } = ctx.input.params;
    requireInstall(ctx, ws);
    // Whoever is shown the secret vouches for the posts too, so they have to see the channel.
    requireChannel(db, ctx.user!.id, loadSubscription(ctx, ws, id).channel_id);
    limit(ctx, 'github-events');
    const secret = newToken();
    const sub = ctx.mutate(wsTarget(ws), () => {
      saveSecret(db, id, secret, ctx.user!.id);
      run(db, 'UPDATE github_subscriptions SET created_by = ?, updated_at = ? WHERE id = ?', ctx.user!.id, now(), id);
      noteAudit(ctx.requestId, { targetType: 'github_event_repo', targetId: id });
      return getSubscription(db, id)!;
    });
    return { body: { ...subscriptionJson(deps, sub), secret } };
  },
});

const removeRepo = defineRoute({
  operationId: 'removeGithubEventRepo',
  method: 'DELETE',
  path: `${PATH}/:id`,
  summary: "Stop posting a GitHub repository's activity to its channel. Threads it already posted stay",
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
      run(db, 'DELETE FROM github_subscriptions WHERE id = ?', sub.id);
      removeIntegrationUser(db, ws, sub.user_id);
      noteAudit(ctx.requestId, { targetType: 'github_event_repo', targetId: sub.id });
    });
    return { body: { ok: true as const } };
  },
});

const routes: RouteEntry[] = [listRepos, addRepo, updateRepo, replaceSecret, removeRepo];
export default routes;

// Signed deliveries, a minute.
const PER_REPOSITORY = 300;
const PER_WORKSPACE = 1000;
// Requests from one address to one repository's URL, signed or not. GitHub delivers from few addresses,
// so it's twice what a repository may post.
const PER_SENDER = 600;
// 32 bodies of the largest size. The least one counts for keeps the number of small ones down.
const BODIES_BYTES = 32 * GITHUB_BODY_LIMIT;
const BODY_LEAST = 64 * 1024;
const FORM = /^application\/x-www-form-urlencoded\b/i;

// What GitHub posts to. It shows the answer beside the delivery in the webhook's settings, so the
// answer says what became of it. The body's size is capped in body-limit.ts.
export const githubReceiver: RouteModule = (api, deps) => {
  const { db } = deps;
  const perSender = new TokenBucket(PER_SENDER, PER_SENDER / 60);
  const perRepository = new RateLimiter(PER_REPOSITORY, 60_000);
  const perWorkspace = new RateLimiter(PER_WORKSPACE, 60_000);
  const bodies = new BodyRoom(BODIES_BYTES);
  const tooMany = () => new HttpError(429, 'rate_limited', 'Too many requests');

  const readBody = async (c: Context, sender: string): Promise<Uint8Array> => {
    const { body } = c.req.raw;
    if (!body) return new Uint8Array();
    const declared = c.req.header('transfer-encoding') ? undefined : c.req.header('content-length');
    const size = declared === undefined ? GITHUB_BODY_LIMIT : Math.max(Number(declared), BODY_LEAST);
    const stop = new AbortController();
    const leave = bodies.enter(addressPrefix(sender), size, () => stop.abort(tooMany()));
    try {
      return new Uint8Array(await new Response(body.pipeThrough(new TransformStream(), { signal: stop.signal })).arrayBuffer());
    } finally {
      leave();
    }
  };

  api.post('/hooks/github/:token', async (c) => {
    const token = c.req.param('token');
    const found = subscriptionByToken(db, token);
    if (!found) throw notFound('Webhook not found');
    const sender = clientKey(c, deps.config);
    if (!perSender.take(`${found.id} ${sender}`)) throw tooMany();
    const event = c.req.header('x-github-event') ?? '';
    // One GitHub reports was being filed before this request came, and no body is held while it waits.
    if (event === 'issues') await issuesBeingFiled(deps, found.workspace_id);
    const raw = await readBody(c, sender);

    // It may have been changed, paused or removed in the meantime, so everything is read from here on.
    const sub = subscriptionByToken(db, token);
    if (!sub) throw notFound('Webhook not found');
    if (!signedBy(db, sub, raw, c.req.header('x-hub-signature-256'))) {
      throw new HttpError(401, 'bad_signature', 'The signature doesn’t match. Check the secret in the webhook’s settings on GitHub');
    }
    // A copy of a delivery needs no room, so sending one over and over leaves the limits to new ones.
    const digest = createHash('sha256').update(raw).digest('hex');
    if (dealtWith(db, sub, digest)) return c.json({ ok: true, result: 'duplicate' });
    if (!perRepository.hit('repository', String(sub.id)) || !perWorkspace.hit('workspace', String(sub.workspace_id))) throw tooMany();
    const id = c.req.header('x-github-delivery') ?? '';
    if (!event || !/^[\w-]{1,100}$/.test(id)) throw badRequest('This isn’t a delivery from a GitHub webhook', 'not_a_delivery');
    const text = new TextDecoder().decode(raw);
    let payload: unknown;
    try {
      payload = JSON.parse(FORM.test(c.req.header('content-type') ?? '') ? new URLSearchParams(text).get('payload') ?? '' : text);
    } catch {
      throw badRequest('Request body must be valid JSON', 'invalid_json');
    }
    const result = receive(deps, sub, { id, digest, event, payload });
    if (result === 'wrong_repository') throw new HttpError(422, 'wrong_repository', 'This webhook is for another repository');
    return c.json({ ok: true, result });
  });
};
