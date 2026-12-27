import { z } from 'zod';
import { noteAudit } from '../api/audit.ts';
import { problem } from '../api/problems.ts';
import { hasScope } from '../auth/credentials.ts';
import { defineRoute, type HandlerContext } from '../api/registry.ts';
import { all, one, run, type DB } from '../db/db.ts';
import { channelFenced, type Credential } from '../auth/credentials.ts';
import { twistHookOf } from '../compat/hooks.ts';
import { canSeeChannel, canSeeConversation, isAdmin, requireRole, workspaceRole } from '../permissions.ts';
import { SsrfError } from '../services/ssrf.ts';
import {
  checkEndpointUrl,
  deleteEndpoint,
  enqueuePing,
  insertEndpoint,
  kickWebhooks,
  reachOf,
  redeliver,
  renewTwistHook,
  rotateEndpointSecret,
  scopesFor,
  subscribableType,
  type DeliveryRow,
  type EndpointRow,
  type HookFilter,
  type NewEndpoint,
} from '../services/webhook-delivery.ts';

// Webhook endpoints (API-SPEC 3.10). Phase 1: thin, signed, and owned by the identity whose view
// they carry (agents:admin). Phase 2: workspace endpoints that admins manage with webhooks:admin,
// limited to the channels and conversations granted them, thin or full; legacy outgoing webhooks
// moved onto the same delivery show up alongside them, and so do the subscriptions people make with
// the Twist-compatible hooks/subscribe, which stay their own too.

const scopes = ['agents:admin'] as const;
const adminScopes = ['webhooks:admin'] as const;

const hasAgents = (db: DB) => !!one(db, "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'agents'");
const isAgent = (db: DB, ws: number, userId: number) =>
  hasAgents(db) && !!one(db, 'SELECT 1 FROM agents WHERE user_id = ? AND workspace_id = ?', userId, ws);
const ownsAgent = (db: DB, ws: number, agentId: number, callerId: number) =>
  hasAgents(db) && !!one(db, 'SELECT 1 FROM agents WHERE user_id = ? AND workspace_id = ? AND owner_id = ?', agentId, ws, callerId);

// An endpoint carries its owner's view of the workspace. Its owner manages it, and so do an agent's
// owner and the workspace admins once that owner is an agent. Nobody else, an admin included, may
// set one up on a person's view.
function mayManage(db: DB, ws: number, callerId: number, ownerId: number): boolean {
  if (workspaceRole(db, ws, callerId) === null || workspaceRole(db, ws, ownerId) === null) return false;
  if (callerId === ownerId) return true;
  if (!isAgent(db, ws, ownerId)) return false;
  return isAdmin(db, ws, callerId) || ownsAgent(db, ws, ownerId, callerId);
}

// Every matching endpoint adds a delivery row inside the event's own transaction, so the count is bounded.
export const MAX_ENDPOINTS_PER_OWNER = 10;
export const MAX_TWIST_HOOKS_PER_OWNER = 20;
export const MAX_ENDPOINTS_PER_WORKSPACE = 100;

function assertRoom(db: DB, ws: number, ownerId: number | null, twist = false): void {
  const count = (sql: string, ...args: number[]) => one<{ n: number }>(db, sql, ...args)!.n;
  if (twist && count("SELECT count(*) AS n FROM webhook_endpoints WHERE workspace_id = ? AND owner_user_id = ? AND kind = 'twist'", ws, ownerId!) >= MAX_TWIST_HOOKS_PER_OWNER) {
    throw problem('conflict', { detail: `You can have ${MAX_TWIST_HOOKS_PER_OWNER} subscriptions in a workspace; unsubscribe from one first` });
  }
  if (!twist && ownerId !== null && count("SELECT count(*) AS n FROM webhook_endpoints WHERE workspace_id = ? AND owner_user_id = ? AND kind = 'owned'", ws, ownerId) >= MAX_ENDPOINTS_PER_OWNER) {
    throw problem('conflict', { detail: `An owner can have ${MAX_ENDPOINTS_PER_OWNER} webhook endpoints in a workspace; delete one first` });
  }
  if (count('SELECT count(*) AS n FROM webhook_endpoints WHERE workspace_id = ?', ws) >= MAX_ENDPOINTS_PER_WORKSPACE) {
    throw problem('conflict', { detail: `This workspace has ${MAX_ENDPOINTS_PER_WORKSPACE} webhook endpoints; delete one first` });
  }
}

const typeList = (raw: string) => JSON.parse(raw) as string[];

const toEndpoint = (e: EndpointRow) => ({
  object: 'webhook_endpoint' as const,
  id: e.id,
  workspaceId: e.workspace_id,
  ownerId: e.owner_user_id,
  url: e.url,
  types: typeList(e.types),
  description: e.description,
  status: e.status,
  disabledReason: e.disabled_reason,
  apiVersion: e.api_version,
  scopes: e.scopes.split(' ').filter(Boolean),
  channelIds: e.channel_ids === null ? null : (JSON.parse(e.channel_ids) as number[]),
  kind: e.kind,
  conversationIds: e.conversation_ids === null ? null : (JSON.parse(e.conversation_ids) as number[]),
  payload: e.payload,
  filter: e.filter === null ? null : (JSON.parse(e.filter) as HookFilter),
  previousSecretExpiresAt: e.previous_secret && e.previous_secret_expires_at ? e.previous_secret_expires_at : null,
  createdAt: e.created_at,
  updatedAt: e.updated_at,
});

const toDelivery = (d: DeliveryRow) => ({
  object: 'webhook_delivery' as const,
  id: d.id,
  endpointId: d.endpoint_id,
  eventId: d.event_id,
  eventType: d.event_type,
  status: d.status,
  attempt: d.attempt,
  nextAttemptAt: d.status === 'pending' ? d.next_attempt_at : null,
  lastStatus: d.last_status,
  lastError: d.last_error,
  createdAt: d.created_at,
  updatedAt: d.updated_at,
});

const endpointSchema = z.object({
  object: z.literal('webhook_endpoint'), id: z.number().int(), workspaceId: z.number().int(), ownerId: z.number().int(), url: z.string(),
  types: z.array(z.string()), description: z.string(), status: z.enum(['enabled', 'disabled']), disabledReason: z.string().nullable(),
  apiVersion: z.string(), scopes: z.array(z.string()), channelIds: z.array(z.number().int()).nullable(),
  kind: z.enum(['owned', 'workspace', 'legacy', 'twist']), conversationIds: z.array(z.number().int()).nullable(), payload: z.enum(['thin', 'full']),
  filter: z.object({ channelId: z.number().int().nullable(), threadId: z.number().int().nullable(), conversationId: z.number().int().nullable() }).nullable(),
  previousSecretExpiresAt: z.number().int().nullable(), createdAt: z.number().int(), updatedAt: z.number().int(),
});
// The secret is in the first answer only: a replay under the same Idempotency-Key has it null and secretShownOnce.
const withSecret = endpointSchema.extend({ secret: z.string().nullable(), secretShownOnce: z.literal(true).optional() });
const deliverySchema = z.object({
  object: z.literal('webhook_delivery'), id: z.number().int(), endpointId: z.number().int(), eventId: z.string(), eventType: z.string(),
  status: z.enum(['pending', 'delivered', 'failed', 'dropped']), attempt: z.number().int(), nextAttemptAt: z.number().int().nullable(),
  lastStatus: z.number().int().nullable(), lastError: z.string().nullable(), createdAt: z.number().int(), updatedAt: z.number().int(),
});

const wsParams = z.object({ ws: z.coerce.number().int().positive() });
const idParams = z.object({ id: z.coerce.number().int().positive() });

const encodeCursor = (id: number) => `d_${Buffer.from(String(id)).toString('base64url')}`;
const decodeCursor = (s: string): number | null => {
  const m = /^d_([A-Za-z0-9_-]{1,16})$/.exec(s);
  const n = m ? Number(Buffer.from(m[1]!, 'base64url').toString()) : NaN;
  return Number.isSafeInteger(n) && n > 0 ? n : null;
};

type Ctx = Pick<HandlerContext<any, any, any>, 'deps' | 'user' | 'authorize' | 'credential'>;

// Missing and not yours look the same, so an endpoint's existence doesn't leak.
function managed(ctx: Ctx, id: number): EndpointRow {
  const ep = one<EndpointRow>(ctx.deps.db, 'SELECT * FROM webhook_endpoints WHERE id = ?', id);
  if (!ep || (ep.kind !== 'owned' && ep.kind !== 'twist')) throw problem('not-found');
  ctx.authorize({ workspaceId: ep.workspace_id });
  if (!mayManage(ctx.deps.db, ep.workspace_id, ctx.user!.id, ep.owner_user_id)) throw problem('not-found');
  return ep;
}

const reload = (db: DB, id: number) => one<EndpointRow>(db, 'SELECT * FROM webhook_endpoints WHERE id = ?', id)!;

const queryDeliveries = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().max(32).refine((s) => decodeCursor(s) !== null, 'Not a cursor from this list').optional(),
});

// The per-endpoint operations, once for endpoints you own or manage (agents:admin) and once for
// the workspace's own endpoints (webhooks:admin). Only who may reach an endpoint differs.
type Family = {
  prefix: string;
  scopes: readonly string[];
  find: (ctx: Ctx, id: number) => EndpointRow;
  ids: { get: string; del: string; deliveries: string; test: string; rotate: string };
};

const perEndpoint = (f: Family) => [
  defineRoute({
    operationId: f.ids.get,
    method: 'GET',
    path: `${f.prefix}/:id`,
    summary: 'Read a webhook endpoint',
    tags: ['webhooks'],
    scopes: f.scopes,
    params: idParams,
    responses: { 200: endpointSchema },
    problems: ['insufficient-scope', 'not-found'],
    stability: 'beta',
    handler: (ctx) => ({ body: toEndpoint(f.find(ctx, ctx.input.params.id)) }),
  }),
  defineRoute({
    operationId: f.ids.del,
    method: 'DELETE',
    path: `${f.prefix}/:id`,
    summary: 'Delete a webhook endpoint and its delivery log',
    tags: ['webhooks'],
    scopes: f.scopes,
    params: idParams,
    responses: { 200: z.object({ object: z.literal('webhook_endpoint'), id: z.number().int(), deleted: z.literal(true) }) },
    problems: ['insufficient-scope', 'not-found'],
    stability: 'beta',
    handler: (ctx) => {
      const ep = f.find(ctx, ctx.input.params.id);
      ctx.mutate({ type: 'webhook_endpoint', id: ep.id, workspaceId: ep.workspace_id }, () => deleteEndpoint(ctx.deps.db, ep.id));
      return { body: { object: 'webhook_endpoint', id: ep.id, deleted: true } };
    },
  }),
  defineRoute({
    operationId: f.ids.deliveries,
    method: 'GET',
    path: `${f.prefix}/:id/deliveries`,
    summary: "List an endpoint's deliveries, newest first",
    tags: ['webhooks'],
    scopes: f.scopes,
    params: idParams,
    query: queryDeliveries,
    responses: { 200: z.object({ object: z.literal('list'), data: z.array(deliverySchema), nextCursor: z.string().nullable() }) },
    problems: ['validation', 'insufficient-scope', 'not-found'],
    stability: 'beta',
    handler: (ctx) => {
      const ep = f.find(ctx, ctx.input.params.id);
      const { limit, cursor } = ctx.input.query;
      const before = cursor ? decodeCursor(cursor)! : Number.MAX_SAFE_INTEGER;
      const rows = all<DeliveryRow>(ctx.deps.db,
        'SELECT * FROM webhook_deliveries WHERE endpoint_id = ? AND id < ? ORDER BY id DESC LIMIT ?', ep.id, before, limit + 1);
      const page = rows.slice(0, limit);
      const nextCursor = rows.length > limit ? encodeCursor(page[page.length - 1]!.id) : null;
      return { body: { object: 'list', data: page.map(toDelivery), nextCursor } };
    },
  }),
  defineRoute({
    operationId: f.ids.test,
    method: 'POST',
    path: `${f.prefix}/:id/test`,
    summary: 'Queue a signed webhook.test delivery to the endpoint',
    tags: ['webhooks'],
    scopes: f.scopes,
    params: idParams,
    responses: { 202: deliverySchema },
    problems: ['insufficient-scope', 'not-found', 'conflict'],
    stability: 'beta',
    handler: (ctx) => {
      const { db } = ctx.deps;
      const ep = f.find(ctx, ctx.input.params.id);
      if (ep.status !== 'enabled') throw problem('conflict', { detail: 'This endpoint is disabled' });
      if (ep.kind === 'twist') throw problem('conflict', { detail: 'Twist has no test event, so a Twist subscription gets none' });
      const ping = ctx.mutate({ type: 'webhook_endpoint', id: ep.id, workspaceId: ep.workspace_id }, () => enqueuePing(db, ep));
      kickWebhooks(db);
      return { status: 202, body: toDelivery(one<DeliveryRow>(db, 'SELECT * FROM webhook_deliveries WHERE id = ?', ping.deliveryId)!) };
    },
  }),
  defineRoute({
    operationId: f.ids.rotate,
    method: 'POST',
    path: `${f.prefix}/:id/rotate-secret`,
    summary: 'Replace the signing secret; the old one also signs for 24 hours',
    tags: ['webhooks'],
    scopes: f.scopes,
    params: idParams,
    responses: { 200: withSecret },
    problems: ['insufficient-scope', 'not-found'],
    stability: 'beta',
    handler: (ctx) => {
      const { db, config } = ctx.deps;
      const ep = f.find(ctx, ctx.input.params.id);
      const secret = ctx.mutate({ type: 'webhook_endpoint', id: ep.id, workspaceId: ep.workspace_id }, () => rotateEndpointSecret(db, config, ep.id));
      return { body: { ...toEndpoint(reload(db, ep.id)), secret } };
    },
  }),
];

// A channel-limited credential reaches only endpoints that carry nothing from outside its channels:
// a workspace endpoint granted those channels alone, no conversations, and never a legacy one, which
// carries all its admin sees.
function withinFence(credential: Credential | null, ep: EndpointRow): boolean {
  const fence = credential?.channelIds;
  if (!fence) return true;
  if (ep.kind !== 'workspace' || (ep.conversation_ids !== null && (JSON.parse(ep.conversation_ids) as number[]).length > 0)) return false;
  return (JSON.parse(ep.channel_ids ?? '[]') as number[]).every((id) => fence.includes(id));
}

// A workspace or legacy endpoint belongs to the workspace: its admins manage it, and to anyone
// else (or a credential fenced away from what it carries) it doesn't exist.
function adminManaged(ctx: Ctx, id: number): EndpointRow {
  const ep = one<EndpointRow>(ctx.deps.db, 'SELECT * FROM webhook_endpoints WHERE id = ?', id);
  if (!ep || ep.kind === 'owned') throw problem('not-found');
  ctx.authorize({ workspaceId: ep.workspace_id });
  if (!isAdmin(ctx.deps.db, ep.workspace_id, ctx.user!.id) || !withinFence(ctx.credential ?? null, ep)) throw problem('not-found');
  return ep;
}

const MAX_GRANTED_CHANNELS = 500;
const MAX_GRANTED_CONVERSATIONS = 100;

// A Twist subscription narrowed to a channel, thread or conversation takes one the person can see, and
// that their credential reaches.
function authorizeFilter(ctx: Ctx, ws: number, types: readonly string[], f: HookFilter): void {
  const { db } = ctx.deps;
  const userId = ctx.user!.id;
  const channelIds = f.channelId === null ? [] : [f.channelId];
  if (f.threadId !== null) {
    const thread = one<{ channel_id: number }>(db, 'SELECT channel_id FROM threads WHERE id = ? AND deleted = 0', f.threadId);
    if (!thread) throw problem('not-found');
    channelIds.push(thread.channel_id);
  }
  for (const channelId of channelIds) {
    if (!canSeeChannel(db, userId, channelId)) throw problem('not-found');
    ctx.authorize({ workspaceId: ws, channelId });
  }
  if (f.conversationId !== null && !canSeeConversation(db, userId, f.conversationId)) throw problem('not-found');
  if (channelFenced(ctx.credential!) && types.some((type) => type.startsWith('message.'))) {
    throw problem('forbidden', { detail: 'This credential is limited to channels, so it gets no direct messages' });
  }
}

type FieldError = { pointer: string; detail: string; code: string };

// Grants never reach past the admin making them, or the credential they use: each channel must be
// one they can see, each conversation one they're in, and a channel-limited credential can grant
// only its own channels and no conversations.
function grantErrors(db: DB, ws: number, userId: number, credential: Credential, channelIds: number[], conversationIds: number[]): FieldError[] {
  const errors: FieldError[] = [];
  channelIds.forEach((id, i) => {
    const ch = one<{ workspace_id: number }>(db, 'SELECT workspace_id FROM channels WHERE id = ?', id);
    const fenced = credential.channelIds !== null && !credential.channelIds.includes(id);
    if (!ch || ch.workspace_id !== ws || !canSeeChannel(db, userId, id) || fenced) {
      errors.push({ pointer: `/channelIds/${i}`, detail: "There's no channel with this id that you can grant", code: 'not_found' });
    }
  });
  conversationIds.forEach((id, i) => {
    const cv = one<{ workspace_id: number }>(db, 'SELECT workspace_id FROM conversations WHERE id = ?', id);
    if (credential.channelIds !== null) {
      errors.push({ pointer: `/conversationIds/${i}`, detail: 'This credential is limited to channels', code: 'forbidden' });
    } else if (!cv || cv.workspace_id !== ws || !canSeeConversation(db, userId, id)) {
      errors.push({ pointer: `/conversationIds/${i}`, detail: "There's no conversation with this id that you're in", code: 'not_found' });
    }
  });
  return errors;
}

function missingScopes(credential: Credential, types: readonly string[]) {
  const missing = scopesFor(types).filter((s) => !hasScope(credential, s));
  if (!missing.length) return;
  throw problem('insufficient-scope', {
    detail: `This credential lacks ${missing.join(', ')}, which these event types need`,
    headers: { 'www-authenticate': `Bearer error="insufficient_scope", scope="${missing.join(' ')}"` },
    extra: { scope: missing.join(' ') },
  });
}

async function checkUrlField(db: DB, config: Parameters<typeof checkEndpointUrl>[1], url: string): Promise<void> {
  try {
    await checkEndpointUrl(db, config, url);
  } catch (err) {
    if (!(err instanceof SsrfError)) throw err;
    throw problem('validation', {
      detail: '1 field failed validation',
      errors: [{ pointer: '/url', detail: err.message, code: 'invalid_url' }],
      legacy: { status: 400, code: 'validation_error', message: `url: ${err.message}` },
    });
  }
}

export default [
  defineRoute({
    operationId: 'createWebhookEndpoint',
    method: 'POST',
    path: '/workspaces/:ws/webhook-endpoints',
    summary: 'Create a thin, signed webhook endpoint; the secret is shown once',
    tags: ['webhooks'],
    scopes,
    params: wsParams,
    body: z.object({
      url: z.string().min(1).max(2048),
      types: z.array(z.string().refine(subscribableType, 'Not an event type an endpoint can receive')).min(1).max(50),
      description: z.string().max(500).optional(),
      ownerId: z.number().int().positive().optional(),
    }),
    responses: { 201: withSecret },
    problems: ['validation', 'insufficient-scope', 'forbidden', 'not-found', 'conflict'],
    stability: 'beta',
    handler: async (ctx) => {
      const { db, config } = ctx.deps;
      const ws = ctx.input.params.ws;
      const body = ctx.input.body;
      ctx.authorize({ workspaceId: ws });
      requireRole(db, ws, ctx.user!.id);
      // The endpoint never reaches further than the credential creating it: it needs the read scope
      // for every type it subscribes to, and it keeps this credential's channel list.
      const missing = scopesFor(body.types).filter((s) => !hasScope(ctx.credential!, s));
      if (missing.length) {
        throw problem('insufficient-scope', {
          detail: `This credential lacks ${missing.join(', ')}, which these event types need`,
          headers: { 'www-authenticate': `Bearer error="insufficient_scope", scope="${missing.join(' ')}"` },
          extra: { scope: missing.join(' ') },
        });
      }
      const filter = twistHookOf(ctx.c);
      if (filter) authorizeFilter(ctx, ws, body.types, filter);
      const ownerId = body.ownerId ?? ctx.user!.id;
      if (!mayManage(db, ws, ctx.user!.id, ownerId)) {
        throw problem('forbidden', { detail: 'An endpoint can be created for yourself or for an agent you manage' });
      }
      try {
        await checkEndpointUrl(db, config, body.url);
      } catch (err) {
        if (!(err instanceof SsrfError)) throw err;
        throw problem('validation', {
          detail: '1 field failed validation',
          errors: [{ pointer: '/url', detail: err.message, code: 'invalid_url' }],
          legacy: { status: 400, code: 'validation_error', message: `url: ${err.message}` },
        });
      }
      const created = ctx.mutate({ type: 'webhook_endpoint', workspaceId: ws }, () => {
        const endpoint: NewEndpoint = {
          workspaceId: ws, ownerUserId: ownerId, url: body.url, types: body.types, description: body.description,
          createdBy: ctx.user!.id, apiVersion: ctx.credential?.apiVersion ?? undefined, reach: reachOf(ctx.credential!),
          credentialId: ctx.credential?.id ?? null, ...(filter ? { kind: 'twist', filter } : {}),
        };
        const renewed = filter ? renewTwistHook(db, endpoint) : null;
        if (renewed === null) assertRoom(db, ws, ownerId, !!filter);
        const r = renewed === null ? insertEndpoint(db, config, endpoint) : { id: renewed, secret: null };
        noteAudit(ctx.requestId, { targetType: 'webhook_endpoint', targetId: r.id });
        return r;
      });
      return { status: 201, body: { ...toEndpoint(reload(db, created.id)), secret: created.secret } };
    },
  }),
  defineRoute({
    operationId: 'listWebhookEndpoints',
    method: 'GET',
    path: '/workspaces/:ws/webhook-endpoints',
    summary: 'List the webhook endpoints you manage',
    tags: ['webhooks'],
    scopes,
    params: wsParams,
    responses: { 200: z.object({ object: z.literal('list'), data: z.array(endpointSchema), nextCursor: z.null() }) },
    problems: ['insufficient-scope', 'not-found'],
    stability: 'beta',
    handler: (ctx) => {
      const { db } = ctx.deps;
      const ws = ctx.input.params.ws;
      ctx.authorize({ workspaceId: ws });
      requireRole(db, ws, ctx.user!.id);
      const data = all<EndpointRow>(db, "SELECT * FROM webhook_endpoints WHERE workspace_id = ? AND kind IN ('owned', 'twist') ORDER BY id", ws)
        .filter((e) => mayManage(db, ws, ctx.user!.id, e.owner_user_id))
        .map(toEndpoint);
      return { body: { object: 'list', data, nextCursor: null } };
    },
  }),
  ...perEndpoint({
    prefix: '/webhook-endpoints', scopes, find: managed,
    ids: { get: 'getWebhookEndpoint', del: 'deleteWebhookEndpoint', deliveries: 'listWebhookDeliveries', test: 'testWebhookEndpoint', rotate: 'rotateWebhookSecret' },
  }),
  defineRoute({
    operationId: 'createWorkspaceWebhookEndpoint',
    method: 'POST',
    path: '/workspaces/:ws/admin/webhook-endpoints',
    summary: "Create a workspace webhook endpoint for the channels and conversations granted it; the secret is shown once",
    tags: ['webhooks'],
    scopes: adminScopes,
    params: wsParams,
    body: z.object({
      url: z.string().min(1).max(2048),
      types: z.array(z.string().refine(subscribableType, 'Not an event type an endpoint can receive')).min(1).max(50),
      description: z.string().max(500).optional(),
      channelIds: z.array(z.number().int().positive()).max(MAX_GRANTED_CHANNELS).default([]),
      conversationIds: z.array(z.number().int().positive()).max(MAX_GRANTED_CONVERSATIONS).default([]),
      payload: z.enum(['thin', 'full']).default('thin'),
    }),
    responses: { 201: withSecret },
    problems: ['validation', 'insufficient-scope', 'forbidden', 'not-found', 'conflict'],
    stability: 'beta',
    handler: async (ctx) => {
      const { db, config } = ctx.deps;
      const ws = ctx.input.params.ws;
      const body = ctx.input.body;
      ctx.authorize({ workspaceId: ws });
      requireRole(db, ws, ctx.user!.id, 'ADMIN');
      missingScopes(ctx.credential!, body.types);
      const errors = grantErrors(db, ws, ctx.user!.id, ctx.credential!, body.channelIds, body.conversationIds);
      if (errors.length) {
        throw problem('validation', {
          detail: `${errors.length} ${errors.length === 1 ? 'field' : 'fields'} failed validation`,
          errors,
          legacy: { status: 400, code: 'validation_error', message: `${errors[0]!.pointer.slice(1)}: ${errors[0]!.detail}` },
        });
      }
      await checkUrlField(db, config, body.url);
      const created = ctx.mutate({ type: 'webhook_endpoint', workspaceId: ws }, () => {
        assertRoom(db, ws, null);
        const r = insertEndpoint(db, config, {
          workspaceId: ws, ownerUserId: ctx.user!.id, url: body.url, types: body.types, description: body.description,
          createdBy: ctx.user!.id, apiVersion: ctx.credential?.apiVersion ?? undefined, reach: reachOf(ctx.credential!),
          credentialId: ctx.credential?.id ?? null, kind: 'workspace', payload: body.payload,
          grants: { channelIds: body.channelIds, conversationIds: body.conversationIds },
        });
        noteAudit(ctx.requestId, { targetType: 'webhook_endpoint', targetId: r.id });
        return r;
      });
      return { status: 201, body: { ...toEndpoint(reload(db, created.id)), secret: created.secret } };
    },
  }),
  defineRoute({
    operationId: 'listWorkspaceWebhookEndpoints',
    method: 'GET',
    path: '/workspaces/:ws/admin/webhook-endpoints',
    summary: "List the workspace's webhook endpoints, legacy outgoing webhooks included",
    tags: ['webhooks'],
    scopes: adminScopes,
    params: wsParams,
    responses: { 200: z.object({ object: z.literal('list'), data: z.array(endpointSchema), nextCursor: z.null() }) },
    problems: ['insufficient-scope', 'forbidden', 'not-found'],
    stability: 'beta',
    handler: (ctx) => {
      const { db } = ctx.deps;
      const ws = ctx.input.params.ws;
      ctx.authorize({ workspaceId: ws });
      requireRole(db, ws, ctx.user!.id, 'ADMIN');
      const data = all<EndpointRow>(db, "SELECT * FROM webhook_endpoints WHERE workspace_id = ? AND kind != 'owned' ORDER BY id", ws)
        .filter((e) => withinFence(ctx.credential ?? null, e))
        .map(toEndpoint);
      return { body: { object: 'list', data, nextCursor: null } };
    },
  }),
  ...perEndpoint({
    prefix: '/admin/webhook-endpoints', scopes: adminScopes, find: adminManaged,
    ids: {
      get: 'getWorkspaceWebhookEndpoint', del: 'deleteWorkspaceWebhookEndpoint', deliveries: 'listWorkspaceWebhookDeliveries',
      test: 'testWorkspaceWebhookEndpoint', rotate: 'rotateWorkspaceWebhookSecret',
    },
  }),
  defineRoute({
    operationId: 'redeliverWebhookDelivery',
    method: 'POST',
    path: '/deliveries/:id/redeliver',
    summary: 'Send a finished delivery again, once, under the same webhook-id; a pending one is left as it is',
    tags: ['webhooks'],
    // agents:admin for an endpoint you manage, webhooks:admin for a workspace one; which applies is
    // known once the delivery is found, so a credential holding neither is refused first.
    params: idParams,
    responses: { 202: deliverySchema },
    problems: ['insufficient-scope', 'not-found', 'conflict'],
    stability: 'beta',
    handler: (ctx) => {
      const { db } = ctx.deps;
      const credential = ctx.credential!;
      const need = (scope: string) => {
        if (hasScope(credential, scope)) return;
        throw problem('insufficient-scope', {
          detail: `This credential lacks ${scope}`,
          headers: { 'www-authenticate': `Bearer error="insufficient_scope", scope="${scope}"` },
          extra: { scope },
        });
      };
      if (!hasScope(credential, 'agents:admin')) need('webhooks:admin');
      const d = one<DeliveryRow>(db, 'SELECT * FROM webhook_deliveries WHERE id = ?', ctx.input.params.id);
      const of = d && one<Pick<EndpointRow, 'kind' | 'owner_user_id'>>(db, 'SELECT kind, owner_user_id FROM webhook_endpoints WHERE id = ?', d.endpoint_id);
      if (!d || !of) throw problem('not-found');
      const personal = of.kind === 'owned' || (of.kind === 'twist' && of.owner_user_id === ctx.user!.id);
      need(personal ? 'agents:admin' : 'webhooks:admin');
      const ep = personal ? managed(ctx, d.endpoint_id) : adminManaged(ctx, d.endpoint_id);
      if (ep.status !== 'enabled') throw problem('conflict', { detail: 'This endpoint is disabled' });
      if (d.payload === null && !one(db, 'SELECT 1 FROM events WHERE id = ?', d.event_id)) {
        throw problem('conflict', { detail: "This event is past the event log's retention and can't be sent again" });
      }
      const row = ctx.mutate({ type: 'webhook_delivery', id: d.id, workspaceId: ep.workspace_id }, () => redeliver(db, d.id)!);
      kickWebhooks(db);
      return { status: 202, body: toDelivery(row) };
    },
  }),
];
