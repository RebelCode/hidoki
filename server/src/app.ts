import { createHash } from 'node:crypto';
import { Hono, type Context } from 'hono';
import { compress } from 'hono/compress';
import { auditScope, installAudit } from './api/audit.ts';
import { Boundary } from './api/boundary.ts';
import { ProblemError, problem, toProblem } from './api/problems.ts';
import { buildOpenApi } from './api/openapi.ts';
import { mountRoutes, noneMatch, registeredRoutes, type RouteEntry } from './api/registry.ts';
import { CURRENT_VERSION, renderProblem } from './api/versions.ts';
import { installFreshCheck } from './auth/fresh.ts';
import { authMiddleware, newRequestId, outsideRegistry, compatCredentials, requestIds } from './auth/middleware.ts';
import { billingGuard } from './billing/guard.ts';
import { bodyLimit } from './body-limit.ts';
import { createBilling } from './billing/service.ts';
import { createStripeClient, type StripeClient } from './billing/stripe.ts';
import type { Config } from './config.ts';
import type { DB } from './db/db.ts';
import { errorBody, HttpError } from './errors.ts';
import type { Deps, Env, RouteModule } from './http.ts';
import type { MiddlewareHandler } from 'hono';
import type { Mailer } from './mailer.ts';
import { securityHeaders } from './headers.ts';
import { idempotency } from './api/idempotency.ts';
import { plainSessionsStayLegacy } from './api/lists.ts';
import { LoginBackoff, LoginLimiter, RateLimiter, Semaphore, TokenBucket, rateLimits } from './ratelimit.ts';
import { createEvents } from './realtime/events.ts';
import type { Hub } from './realtime/hub.ts';
import { twistCompat } from './compat/twist.ts';
import agents from './routes/agents.ts';
import approvals from './routes/approvals.ts';
import audit from './routes/audit.ts';
import auth from './routes/auth.ts';
import billingRoutes from './routes/billing.ts';
import butler, { installButler } from './routes/butler.ts';
import notificationSettings from './routes/notification-settings.ts';
import inboxSettings from './routes/inbox-settings.ts';
import shortcuts from './routes/shortcuts.ts';
import { channelOperations } from './routes/channels.ts';
import emailInbound, { emailInOperations } from './routes/email-in.ts';
import comments, { limitCommentEvent } from './routes/comments.ts';
import conversations from './routes/conversations.ts';
import credentials from './routes/credentials.ts';
import { exportOperations } from './routes/export.ts';
import { fileOperations, uploadOperations } from './routes/files.ts';
import { groupOperations } from './routes/groups.ts';
import { mediaOperations } from './routes/media.ts';
import health from './routes/health.ts';
import { importOperations } from './routes/import.ts';
import jobRoutes from './routes/jobs.ts';
import eventRoutes from './routes/events.ts';
import inbox from './routes/inbox.ts';
import integrations from './routes/integrations.ts';
import githubEvents, { githubReceiver } from './routes/github-events.ts';
import wordpressOrg from './routes/wordpress-org.ts';
import privateSites from './routes/private-sites.ts';
import interactions from './routes/interactions.ts';
import { inviteOperations } from './routes/invites.ts';
import { deletionOperations } from './routes/deletion.ts';
import { meOperations } from './routes/me.ts';
import messages from './routes/messages.ts';
import oauth, { mountOAuth } from './routes/oauth.ts';
import people, { limitUserEvent } from './routes/people.ts';
import { pushOperations } from './routes/push.ts';
import reactions from './routes/reactions.ts';
import runs, { runDelegation } from './routes/runs.ts';
import safety from './routes/safety.ts';
import saved from './routes/saved.ts';
import recurring from './routes/recurring.ts';
import scheduled from './routes/scheduled.ts';
import polls from './routes/polls.ts';
import followUps from './routes/follow-ups.ts';
import transcript from './routes/transcript.ts';
import search from './routes/search.ts';
import sync, { syncOperations } from './routes/sync.ts';
import signin, { signInOperations } from './routes/signin.ts';
import signup from './routes/signup.ts';
import threads from './routes/threads.ts';
import webhookEndpoints from './routes/webhook-endpoints.ts';
import webhooks from './routes/webhooks.ts';
import { mountWellKnown } from './routes/well-known.ts';
import { workspaceOperations } from './routes/workspaces.ts';
import { mountDocs } from './docs-static.ts';
import { mountMcp } from './mcp/server.ts';
import { installAgentChecks } from './services/agents.ts';
import { installApprovals } from './services/approvals.ts';
import { installBudgets } from './services/budgets.ts';
import { installDispatch } from './services/dispatch.ts';
import { installJobs } from './services/jobs.ts';
import { installSavedItems } from './services/saved-items.ts';
import { installRecurringThreads } from './services/recurring-threads.ts';
import { installScheduledPosts } from './services/scheduled-posts.ts';
import { installPolls } from './services/polls.ts';
import { installFollowUps } from './services/follow-ups.ts';
import { installObjectProjectors } from './services/event-projections.ts';
import { eventLogFor } from './services/event-log.ts';
import { registerOutgoingWebhooks } from './services/outgoing-webhooks.ts';
import { installWebhookPayloads } from './services/webhook-payloads.ts';
import { useSecretKeys } from './services/stored-secrets.ts';
import { serveWeb } from './static.ts';

// Operations in the route registry; everything in `routes` still answers in its legacy shape and
// refuses scoped credentials until its package moves it across.
export const operations: RouteEntry[] = [...health, ...credentials, ...audit, ...eventRoutes, ...conversations, ...messages, ...search, ...inbox,
  ...webhookEndpoints, ...threads(), ...comments(), ...reactions(), ...transcript(), ...oauth, ...agents, ...runs, ...approvals, ...interactions,
  ...channelOperations(), ...people(), ...fileOperations, ...uploadOperations, ...mediaOperations, ...workspaceOperations(), ...groupOperations(), ...inviteOperations(), ...pushOperations(), ...meOperations(), ...deletionOperations(), ...signInOperations(), ...exportOperations, ...importOperations, ...jobRoutes,
  ...syncOperations(), ...butler, ...shortcuts, ...notificationSettings, ...inboxSettings, ...emailInOperations(), ...integrations, ...wordpressOrg, ...githubEvents, ...privateSites, ...safety,
  ...scheduled(), ...saved(), ...polls(), ...recurring(), ...followUps()];

export const routes: RouteModule[] = [auth, signin, webhooks, githubReceiver, signup, sync, emailInbound, billingRoutes];

function onError(err: Error, c: Context<Env>) {
  const inRegistry = !!c.get('operation');
  if (err instanceof ProblemError || (inRegistry && err instanceof HttpError)) {
    return renderProblem(c, toProblem(err as HttpError), c.get('apiVersion') ?? CURRENT_VERSION, c.get('requestId') ?? newRequestId());
  }
  if (err instanceof HttpError) return c.json(errorBody(err.code, err.message), err.status as 400);
  console.error(err);
  if (inRegistry) return renderProblem(c, problem('internal'), c.get('apiVersion') ?? CURRENT_VERSION, c.get('requestId') ?? newRequestId());
  return c.json(errorBody('internal', 'Internal server error'), 500);
}

// Lists and threads are mostly repeated JSON keys, so gzip makes them several times smaller on the
// wire. Reads only: a write's answer can carry a secret it just minted beside text the caller sent,
// which is what a compression side channel needs. A read with an ETag goes out as the route wrote it,
// since that tag names those exact bytes and If-Match compares it.
// Hono's compress only skips small bodies when Content-Length is set, and JSON routes don't set it,
// so the size is read from a clone. Streams (event feeds) are never JSON and are left alone.
const MIN_GZIP_BYTES = 1024;
async function worthGzipping(res: Response): Promise<boolean> {
  if (!res.body || !(res.headers.get('content-type') ?? '').includes('json')) return true;
  const length = res.headers.get('content-length');
  if (length !== null) return Number(length) >= MIN_GZIP_BYTES;
  return (await res.clone().arrayBuffer()).byteLength >= MIN_GZIP_BYTES;
}

function gzipReads(): MiddlewareHandler<Env> {
  const gzip = compress({ encoding: 'gzip' });
  return async (c, next) => {
    if (c.req.method !== 'GET') return next();
    await next();
    if (c.res.headers.has('etag') || !(await worthGzipping(c.res))) return;
    await gzip(c, async () => {});
  };
}

export function createApp(opts: { db: DB; config: Config; hub: Hub; mailer: Mailer; operations?: RouteEntry[]; stripe?: StripeClient }) {
  const billingConfig = opts.config.billing;
  const deps: Deps = {
    db: opts.db,
    config: opts.config,
    hub: opts.hub,
    mailer: opts.mailer,
    billing: billingConfig ? createBilling(opts.db, billingConfig, opts.stripe ?? createStripeClient(billingConfig.secretKey)) : null,
    events: createEvents(opts.db, opts.hub),
    limiter: new RateLimiter(10, 15 * 60 * 1000),
    login: {
      pair: new LoginLimiter(10, 15 * 60 * 1000),
      ip: new LoginLimiter(10, 15 * 60 * 1000),
      backoff: new LoginBackoff(opts.db),
    },
    buckets: { post: new TokenBucket(120, 2), search: new TokenBucket(30, 0.5), upload: new TokenBucket(40, 0.5) },
    uploadSlots: new Semaphore(4, 16),
    boundary: new Boundary(opts.db),
  };
  opts.hub.redact = (userId, credential, event) =>
    limitCommentEvent(opts.db, userId, credential, limitUserEvent(opts.db, userId, credential, event));
  installFreshCheck(deps.boundary);
  installAgentChecks(deps.boundary);
  eventLogFor(opts.db).attach(deps.boundary);
  useSecretKeys(opts.db, opts.config);
  installAudit(deps);
  registerOutgoingWebhooks(deps);
  installWebhookPayloads(opts.db, opts.config);
  installDispatch(deps);
  installJobs(deps);
  installScheduledPosts(opts.db);
  installSavedItems(opts.db);
  installPolls(opts.db);
  installRecurringThreads(opts.db);
  installFollowUps(opts.db);
  installObjectProjectors(opts.db);
  installBudgets(deps);
  const api = new Hono<Env>();
  api.onError(onError);
  const limits = rateLimits(deps, api);
  api.use('*', requestIds());
  api.use('*', auditScope(deps));
  api.use('*', limits.report);
  api.use('*', authMiddleware(deps));
  if (deps.billing) api.use('*', billingGuard(deps, deps.billing));
  api.use('*', runDelegation());
  api.use('*', plainSessionsStayLegacy(api));
  api.use('*', limits.enforce);
  api.use('*', idempotency(deps, api));
  const throttle = (bucket: keyof Deps['buckets']): MiddlewareHandler<Env> => async (c, next) => {
    const auth = c.get('auth');
    if (auth && !deps.buckets[bucket].take(String(auth.user.id))) throw new HttpError(429, 'rate_limited', 'Too many requests, slow down');
    await next();
  };
  api.on(['POST', 'PUT'], ['/files', '/me/avatar'], throttle('upload'));
  mountRoutes(api, deps, [...operations, ...(opts.operations ?? [])]);
  installApprovals(deps, api);
  installButler(deps, api);
  // Public and large, so it's built once, on the first request (every route is mounted by then).
  let openApi: { body: string; etag: string } | undefined;
  api.get('/openapi.json', (c) => {
    if (!openApi) {
      const body = JSON.stringify(buildOpenApi(registeredRoutes(api)));
      openApi = { body, etag: `"${createHash('sha256').update(body).digest('base64url').slice(0, 27)}"` };
    }
    c.header('etag', openApi.etag);
    if (noneMatch(c, openApi.etag)) return c.body(null, 304);
    return c.body(openApi.body, 200, { 'content-type': 'application/json' });
  });
  const legacy = outsideRegistry(api);
  for (const register of routes) register(legacy, deps);
  api.all('*', (c) => c.json(errorBody('not_found', 'Not found'), 404));

  const app = new Hono<Env>();
  app.onError(onError);
  app.use('*', requestIds());
  app.use('*', securityHeaders(opts.config.publicUrl));
  app.use('*', bodyLimit(opts.config));
  app.use('*', auditScope(deps));
  app.use('/api/v1/*', gzipReads());
  app.route('/api/v1', api);
  mountOAuth(app, deps);
  mountWellKnown(app, deps);
  mountDocs(app);
  mountMcp(app, api, deps);
  if (opts.config.twistCompat) {
    const compat = twistCompat(api, deps);
    for (const prefix of ['/api/v3/*', '/api/v4/*']) app.use(prefix, compatCredentials(deps));
    app.route('/api/v3', compat);
    app.route('/api/v4', compat);
  }
  serveWeb(app, opts.config.webDistDir);
  app.notFound((c) => c.json(errorBody('not_found', 'Not found'), 404));
  return { app, api, deps };
}
