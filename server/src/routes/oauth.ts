import type { Context, Hono } from 'hono';
import { z } from 'zod';
import { syntheticOperation as synthetic } from '../api/boundary.ts';
import { noteAudit } from '../api/audit.ts';
import { problem } from '../api/problems.ts';
import { defineRoute } from '../api/registry.ts';
import {
  connectedApps, createGrantAndCode, errorRedirect, revokeGrant, type ConnectedApp, findClient, type GrantRow, OAuthError, planClientCredentials, planCodeExchange, planRefresh, planRevocation,
  redirectWith, registerClient, acceptableRedirect, issuer, setClientSecret, validateAuthorizeRequest, verifyClientSecret, workspaceClients, type AuthorizeRequest,
  type OAuthClient, type Plan, type TokenPair,
} from '../auth/oauth.ts';
import { FRESH_OPERATIONS } from '../auth/fresh.ts';
import { all, now, one, run, type DB } from '../db/db.ts';
import type { AgentRow, UserRow } from '../db/rows.ts';
import { clientKey, type Deps } from '../http.ts';
import { canSeeChannel, requireRole, workspaceRole } from '../permissions.ts';
import { RateLimiter } from '../ratelimit.ts';
import { canManageAgent, createAgentRecord, markInstalled, membersCanCreateAgents, saysItsAnAgent } from '../services/agents.ts';
import { stopRunsOf } from '../services/dispatch.ts';
import { markChannelThreadsRead } from '../services/notify.ts';
import { announce } from './agents.ts';
import { auditInYourWorkspaces } from './people.ts';

// The OAuth endpoints apps call (/oauth/authorize, /oauth/token, /oauth/revoke, answering in the
// OAuth error shape) and the registry operations behind the web consent view and app registration.

export const CONSENT_PATH = '/oauth/consent';
const LOGIN_PATH = '/login';

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'authorization, content-type, mcp-protocol-version',
  'access-control-max-age': '86400',
};
const NO_STORE = { 'cache-control': 'no-store', pragma: 'no-cache' };

const oauthJson = (c: Context, body: unknown, status = 200) =>
  c.body(JSON.stringify(body), status as 200, { 'content-type': 'application/json', ...NO_STORE, ...CORS });

const oauthError = (c: Context, e: OAuthError) => {
  const headers: Record<string, string> = {};
  if (e.status === 401) headers['www-authenticate'] = 'Basic realm="oauth"';
  for (const [k, v] of Object.entries(headers)) c.header(k, v);
  return oauthJson(c, { error: e.error, error_description: e.message }, e.status);
};

const TOKEN_OP = synthetic('oauthToken');
const REVOKE_OP = synthetic('oauthRevoke');

const limiters = new WeakMap<Deps, RateLimiter>();
const limiterFor = (deps: Deps) => {
  let l = limiters.get(deps);
  if (!l) limiters.set(deps, (l = new RateLimiter(120, 60 * 1000)));
  return l;
};

// Form-encoded per OAuth; JSON is accepted too. A parameter sent twice is a malformed request.
async function readParams(c: Context): Promise<Map<string, string>> {
  const text = await c.req.text();
  const type = c.req.header('content-type') ?? '';
  const out = new Map<string, string>();
  if (type.includes('application/json')) {
    let body: unknown;
    try {
      body = text ? JSON.parse(text) : {};
    } catch {
      throw new OAuthError('invalid_request', 'The request body must be form-encoded (or valid JSON)');
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new OAuthError('invalid_request', 'The request body must be an object');
    for (const [k, v] of Object.entries(body)) if (typeof v === 'string') out.set(k, v);
    return out;
  }
  const params = new URLSearchParams(text);
  for (const k of new Set(params.keys())) {
    if (params.getAll(k).length > 1) throw new OAuthError('invalid_request', `${k} may appear once`);
    out.set(k, params.get(k)!);
  }
  return out;
}

// The client_id comes in the body or in Basic auth. A registered app holding a secret may send it
// (client_secret_basic or client_secret_post); a secret that doesn't match, or that a public client
// sends, fails. authenticated says whether a secret checked out.
function clientFrom(db: DB, c: Context, params: Map<string, string>): { client: OAuthClient; authenticated: boolean } {
  let id = params.get('client_id') ?? null;
  let secret = params.get('client_secret') ?? null;
  const basic = c.req.header('authorization')?.match(/^Basic\s+(.+)$/i)?.[1];
  if (basic) {
    const decoded = Buffer.from(basic, 'base64').toString('utf8');
    const colon = decoded.indexOf(':');
    const fromHeader = decodeURIComponent(colon < 0 ? decoded : decoded.slice(0, colon));
    const headerSecret = colon < 0 ? '' : decodeURIComponent(decoded.slice(colon + 1));
    if (id && id !== fromHeader) throw new OAuthError('invalid_request', 'client_id differs between the header and the body');
    if (headerSecret && secret !== null) throw new OAuthError('invalid_request', 'Send the client secret once, in the header or the body');
    id = fromHeader;
    if (headerSecret) secret = headerSecret;
  }
  if (!id) throw new OAuthError('invalid_client', 'client_id is required', 401);
  const client = findClient(db, id);
  if (!client) throw new OAuthError('invalid_client', 'Unknown client_id', 401);
  if (secret === null || secret === '') return { client, authenticated: false };
  if (!client.hasSecret) throw new OAuthError('invalid_client', "This app has no client secret; it's a public client, so send none", 401);
  if (!verifyClientSecret(db, client, secret)) throw new OAuthError('invalid_client', 'Client authentication failed', 401);
  return { client, authenticated: true };
}

const userRow = (db: DB, id: number) => one<UserRow>(db, 'SELECT * FROM users WHERE id = ? AND removed = 0', id) ?? null;

function required(params: Map<string, string>, ...names: string[]): string[] {
  const missing = names.filter((n) => !params.get(n));
  if (missing.length) throw new OAuthError('invalid_request', `Missing ${missing.join(', ')}`);
  return names.map((n) => params.get(n)!);
}

// A grant for all the person's workspaces has its audit rows in each of them.
const auditGrant = (db: DB, requestId: string, grant: GrantRow) => {
  if (grant.workspace_id === null) auditInYourWorkspaces(db, requestId, grant.user_id, null);
};

// Runs a plan's writes, its audit row and the event-log hooks in one transaction. An error plan
// writes nothing; a revoke plan commits its revocation, then answers with its error.
function execute(deps: Deps, c: Context, client: OAuthClient, plan: Plan): TokenPair {
  if (plan.kind === 'error') throw plan.error;
  const requestId = c.get('requestId') as string;
  const ctx = {
    operation: TOKEN_OP, credential: null, user: userRow(deps.db, plan.grant.actor), requestId,
    target: { type: 'oauth_grant', id: plan.grant.id, workspaceId: plan.grant.workspace_id },
    delegation: { clientId: client.id, grantId: plan.grant.id },
  };
  if (plan.kind === 'revoke') {
    const ended = deps.boundary.mutate(ctx, () => {
      noteAudit(requestId, { status: 'reuse_revoked' });
      auditGrant(deps.db, requestId, plan.grant);
      return plan.commit();
    });
    for (const hash of ended) deps.hub.revoke(hash);
    throw plan.error;
  }
  return deps.boundary.mutate(ctx, () => {
    auditGrant(deps.db, requestId, plan.grant);
    return plan.commit();
  });
}

const tokenBody = (p: TokenPair) => ({
  access_token: p.accessToken, token_type: 'Bearer', expires_in: p.expiresIn, ...(p.refreshToken ? { refresh_token: p.refreshToken } : {}), scope: p.scopes.join(' '),
});

export function mountOAuth(app: Hono<any>, deps: Deps): void {
  const { db, config } = deps;

  app.options('/oauth/token', (c) => c.body(null, 204, CORS));
  app.options('/oauth/revoke', (c) => c.body(null, 204, CORS));

  app.get('/oauth/authorize', async (c) => {
    // A metadata-document client_id makes the server fetch a URL, so this is limited per address too.
    if (!limiterFor(deps).hit('authorize', clientKey(c, config))) return oauthJson(c, { error: 'slow_down', error_description: 'Too many requests, try again shortly' }, 429);
    const params = new URL(c.req.url).searchParams;
    const v = await validateAuthorizeRequest(db, config, params);
    if (!v.ok) {
      if (v.failure.redirectUri === null) return oauthJson(c, { error: v.failure.error.error, error_description: v.failure.error.message }, 400);
      // Anyone can publish a client document, so its redirect URI isn't trusted until someone consents
      // (RFC 9700 4.11.2): the visitor goes to sign in, which a signed-in browser skips to the app.
      if (v.failure.clientKind === 'metadata') return c.redirect(LOGIN_PATH, 302);
      return c.redirect(errorRedirect(config, v.failure), 302);
    }
    // The signed-in web app shows the consent screen and posts the decision back through the API.
    return c.redirect(CONSENT_PATH + new URL(c.req.url).search, 302);
  });

  app.post('/oauth/token', async (c) => {
    try {
      if (!limiterFor(deps).hit('token', clientKey(c, config))) throw new OAuthError('slow_down', 'Too many token requests, try again shortly', 429);
      const params = await readParams(c);
      const grantType = params.get('grant_type');
      if (!grantType) throw new OAuthError('invalid_request', 'Missing grant_type');
      if (grantType !== 'authorization_code' && grantType !== 'refresh_token' && grantType !== 'client_credentials') {
        throw new OAuthError('unsupported_grant_type', 'Supported grant types are authorization_code, refresh_token and client_credentials');
      }
      if (grantType === 'client_credentials') {
        const { client, authenticated } = clientFrom(db, c, params);
        if (!authenticated) throw new OAuthError('invalid_client', 'client_credentials needs the client secret, in Basic auth or as client_secret', 401);
        const plan = planClientCredentials(db, config, client, { scope: params.get('scope') ?? null, resource: params.get('resource') ?? null });
        return oauthJson(c, tokenBody(execute(deps, c, client, plan)));
      }
      if (grantType === 'authorization_code') {
        const [code, verifier, redirectUri] = required(params, 'code', 'code_verifier', 'redirect_uri');
        const { client } = clientFrom(db, c, params);
        const plan = planCodeExchange(db, config, client, { code: code!, verifier: verifier!, redirectUri: redirectUri!, resource: params.get('resource') ?? null });
        return oauthJson(c, tokenBody(execute(deps, c, client, plan)));
      }
      const [refreshToken] = required(params, 'refresh_token');
      const { client } = clientFrom(db, c, params);
      const plan = planRefresh(db, config, client, { refreshToken: refreshToken!, scope: params.get('scope') ?? null, resource: params.get('resource') ?? null });
      return oauthJson(c, tokenBody(execute(deps, c, client, plan)));
    } catch (err) {
      if (err instanceof OAuthError) return oauthError(c, err);
      throw err;
    }
  });

  app.post('/oauth/revoke', async (c) => {
    try {
      if (!limiterFor(deps).hit('revoke', clientKey(c, config))) throw new OAuthError('slow_down', 'Too many requests, try again shortly', 429);
      const params = await readParams(c);
      const [token] = required(params, 'token');
      const { client } = clientFrom(db, c, params);
      const plan = planRevocation(db, client, token!);
      if (plan) {
        const requestId = c.get('requestId') as string;
        const ended = deps.boundary.mutate({
          operation: REVOKE_OP, credential: null, user: userRow(db, plan.grant.actor), requestId,
          target: { type: 'oauth_grant', id: plan.grant.id, workspaceId: plan.grant.workspace_id },
          delegation: { clientId: client.id, grantId: plan.grant.id },
        }, () => {
          auditGrant(db, requestId, plan.grant);
          return plan.commit();
        });
        for (const hash of ended) deps.hub.revoke(hash);
      }
      return oauthJson(c, {});
    } catch (err) {
      if (err instanceof OAuthError) return oauthError(c, err);
      throw err;
    }
  });
}

// ---- Registry operations: the consent screen and app registration

const invalid = (pointer: string, detail: string, code: string) =>
  problem('validation', { detail: '1 field failed validation', errors: [{ pointer, detail, code }] });

async function authorizeRequestFrom(deps: Deps, raw: string): Promise<AuthorizeRequest> {
  const v = await validateAuthorizeRequest(deps.db, deps.config, new URLSearchParams(raw));
  if (!v.ok) throw problem('validation', { code: v.failure.error.error, detail: v.failure.error.message, errors: [{ pointer: '/request', detail: v.failure.error.message, code: v.failure.error.error }] });
  return v.request;
}

function clientJson(client: OAuthClient) {
  let host: string | null = null;
  try {
    host = new URL(client.kind === 'metadata' ? client.clientId : client.redirectUris[0]!).host;
  } catch {}
  return {
    clientId: client.clientId,
    name: client.name,
    uri: client.clientUri,
    logoUri: client.logoUri,
    // Registered by a workspace admin from a signed-in session (createOAuthApp is session-only),
    // rather than identified only by its metadata URL.
    verified: client.kind === 'registered',
    host,
  };
}

// Whether the person may add agents there, which an install as an agent needs (as createAgent does).
const canAddAgents = (db: DB, workspaceId: number, userId: number) => {
  const role = workspaceRole(db, workspaceId, userId);
  return role === 'ADMIN' || (role === 'USER' && membersCanCreateAgents(db, workspaceId));
};

// The agent an earlier install of this app made in the workspace, while it's still a member there.
const installedAgent = (db: DB, workspaceId: number, clientId: number) => one<AgentRow>(db,
  `SELECT a.* FROM agents a JOIN users u ON u.id = a.user_id AND u.removed = 0
   JOIN workspace_users wu ON wu.workspace_id = a.workspace_id AND wu.user_id = a.user_id AND wu.removed = 0
   WHERE a.workspace_id = ? AND a.client_id = ?`, workspaceId, clientId);

// joined marks the channels an app installed earlier is already in. Only someone who may install it
// again hears of them, and only of channels they can see, whose member lists they can read anyway.
function consentWorkspaces(db: DB, userId: number, req: AuthorizeRequest) {
  const only = req.client.workspaceId;
  const workspaces = all<{ id: number; name: string }>(db,
    `SELECT w.id, w.name FROM workspaces w JOIN workspace_users wu ON wu.workspace_id = w.id AND wu.user_id = ? AND wu.removed = 0
     WHERE (? IS NULL OR w.id = ?) ORDER BY w.id`, userId, only, only);
  return workspaces.map((w) => {
    const canInstallAgent = canAddAgents(db, w.id, userId);
    const installed = req.actor === 'app' && canInstallAgent ? installedAgent(db, w.id, req.client.id) : undefined;
    const joined = new Set(installed && canManageAgent(db, installed, userId)
      ? all<{ channel_id: number }>(db, 'SELECT channel_id FROM channel_members WHERE user_id = ?', installed.user_id).map((m) => m.channel_id) : []);
    return {
      id: w.id,
      name: w.name,
      canInstallAgent,
      channels: all<{ id: number; name: string }>(db, 'SELECT id, name FROM channels WHERE workspace_id = ? AND archived = 0 ORDER BY name COLLATE NOCASE', w.id)
        .filter((ch) => canSeeChannel(db, userId, ch.id))
        .map((ch) => ({ ...ch, joined: joined.has(ch.id) })),
    };
  });
}

// An app acting as the person may span their workspaces. One a workspace registered stays in it, and an
// agent belongs to the workspace it's installed in.
const canSpanWorkspaces = (req: AuthorizeRequest) => req.actor === 'user' && req.client.workspaceId === null;

const appJson = (a: OAuthClient & { createdAt: number }) => ({
  object: 'oauth_app' as const, id: a.id, clientId: a.clientId, name: a.name, workspaceId: a.workspaceId, redirectUris: a.redirectUris,
  uri: a.clientUri, logoUri: a.logoUri, hasSecret: a.hasSecret, createdAt: a.createdAt,
});

function connectedAppJson(g: ConnectedApp) {
  let host: string | null = null;
  try {
    host = g.app_kind === 'metadata' ? new URL(g.app_client_id).host : null;
  } catch {}
  return {
    object: 'connected_app' as const,
    id: g.id,
    app: { clientId: g.app_client_id, name: g.app_name, uri: g.app_uri, verified: g.app_kind === 'registered', host },
    // Null when the app may act in every workspace the person is in.
    workspace: g.workspace_id === null ? null : { id: g.workspace_id, name: g.workspace_name },
    // Set when the app was installed as an agent rather than acting as the person.
    agent: g.actor !== g.user_id ? { id: g.actor, name: g.agent_name, ai: !g.agent_app } : null,
    scopes: g.scopes.split(' ').filter(Boolean),
    channelIds: g.channel_ids === null ? null : (JSON.parse(g.channel_ids) as number[]),
    resource: g.resource,
    createdAt: g.created_at,
    lastUsedAt: g.last_used_at,
  };
}

const forbidden = (code: string, detail: string) => problem('forbidden', { code, detail });

type InstallInput = {
  req: AuthorizeRequest; user: UserRow; workspaceId: number; scopes: string[]; channelIds: number[];
  mutate: <T>(target: { type: string; id?: number; workspaceId?: number }, fn: () => T) => T; requestId: string;
};

// Installs the app as an agent the person owns, which joins the channels they picked and is a
// guest otherwise. Installing again reuses that agent (its owner or an admin may), ends the
// earlier install's grant and tokens, and adds any newly picked channels. It never leaves one.
function installAsAgent(deps: Deps, o: InstallInput): { code: string; ended: string[] } {
  const { db } = deps;
  const { req, user, workspaceId } = o;
  if (!canAddAgents(db, workspaceId, user.id)) {
    throw workspaceRole(db, workspaceId, user.id) === 'GUEST'
      ? forbidden('guests_cannot_create_agents', "Guests can't add agents")
      : forbidden('admins_only', 'Only admins can add agents in this workspace');
  }
  const existing = installedAgent(db, workspaceId, req.client.id);
  if (existing && !canManageAgent(db, existing, user.id)) {
    throw forbidden('already_installed', `${req.client.name} is already installed here; its owner or an admin can install it again`);
  }
  return o.mutate({ type: 'oauth_grant', workspaceId }, () => {
    const ended: string[] = [];
    let agentId: number;
    if (existing) {
      agentId = existing.user_id;
      for (const g of all<{ id: number }>(db, 'SELECT id FROM oauth_grants WHERE client_id = ? AND actor = ? AND revoked_at IS NULL', req.client.id, agentId)) {
        ended.push(...revokeGrant(db, g.id));
      }
      const t = now();
      for (const channelId of o.channelIds) {
        run(db, 'INSERT OR IGNORE INTO channel_members (channel_id, user_id, joined_at) VALUES (?, ?, ?)', channelId, agentId, t);
        markChannelThreadsRead(db, channelId, [agentId]);
      }
    } else {
      // An agent from an install whose user has since gone keeps its posts but gives up the slot.
      run(db, 'UPDATE agents SET client_id = NULL WHERE workspace_id = ? AND client_id = ?', workspaceId, req.client.id);
      agentId = createAgentRecord(db, {
        workspaceId, ownerId: user.id, createdBy: user.id, name: req.client.name, homepageUrl: req.client.clientUri, channelIds: o.channelIds,
      });
      run(db, 'UPDATE agents SET client_id = ? WHERE user_id = ?', req.client.id, agentId);
    }
    if (!markInstalled(db, agentId, req)) stopRunsOf(db, agentId, user.id);
    const issued = createGrantAndCode(db, { request: req, userId: user.id, actor: agentId, workspaceId, scopes: o.scopes, channelIds: null });
    noteAudit(o.requestId, { targetId: issued.grantId });
    announce(deps, agentId, existing ? 'agent.updated' : 'agent.created');
    return { code: issued.code, ended };
  });
}

const wsParams = z.object({ ws: z.coerce.number().int().positive() });
const httpsUrl = z.string().url().max(2000).refine((u) => u.startsWith('https://'), 'Must be an https URL');

export default [
  defineRoute({
    operationId: 'getOAuthAuthorization',
    method: 'GET',
    path: '/oauth/authorization',
    summary: 'Describe a pending OAuth authorization request for the consent screen',
    tags: ['oauth'],
    sessionOnly: true,
    stability: 'beta',
    problems: ['validation'],
    handler: async ({ c, deps, user }) => {
      const req = await authorizeRequestFrom(deps, new URL(c.req.url).search.slice(1));
      return {
        body: {
          object: 'oauth_authorization',
          client: clientJson(req.client),
          scopes: req.scopes,
          resource: req.resource,
          actor: req.actor,
          ai: saysItsAnAgent(req.scopes, [req.resource]),
          redirectUri: req.redirectUri,
          allWorkspaces: canSpanWorkspaces(req),
          workspaces: consentWorkspaces(deps.db, user!.id, req),
        },
      };
    },
  }),

  defineRoute({
    operationId: 'decideOAuthAuthorization',
    method: 'POST',
    path: '/oauth/authorization',
    summary: "Approve or deny an app's request to act as the signed-in person or to be installed as an agent; returns where to send the browser",
    tags: ['oauth'],
    sessionOnly: true,
    stability: 'beta',
    problems: ['forbidden', 'validation'],
    body: z.object({
      request: z.string().min(1).max(8192),
      approve: z.boolean(),
      // null is every workspace the person is in, now or later.
      workspaceId: z.number().int().positive().nullable().optional(),
      channelIds: z.array(z.number().int().positive()).min(1).max(200).nullable().optional(),
      scopes: z.array(z.string().max(100)).min(1).max(100).optional(),
    }),
    handler: async ({ deps, input, user, mutate, requestId }) => {
      const { db, config } = deps;
      const b = input.body;
      const req = await authorizeRequestFrom(deps, b.request);
      if (!b.approve) {
        mutate({ type: 'oauth_client', id: req.client.id }, () => noteAudit(requestId, { status: 'denied' }));
        return { body: { redirectTo: errorRedirect(config, { error: new OAuthError('access_denied', 'The person declined the request'), redirectUri: req.redirectUri, state: req.state }) } };
      }
      const workspaceId = b.workspaceId;
      if (workspaceId === undefined) throw invalid('/workspaceId', 'Pick the workspace the app may act in', 'required');
      if (workspaceId === null) {
        if (!canSpanWorkspaces(req)) throw invalid('/workspaceId', 'This app can only be added to one workspace', 'one_workspace');
        if (b.channelIds) throw invalid('/channelIds', 'Pick one workspace to limit the app to some of its channels', 'needs_workspace');
      } else if (!workspaceRole(db, workspaceId, user!.id)) {
        throw invalid('/workspaceId', "You aren't a member of that workspace", 'not_a_member');
      }
      if (req.client.workspaceId !== null && req.client.workspaceId !== workspaceId) {
        throw invalid('/workspaceId', 'This app is registered for a different workspace', 'other_workspace');
      }
      const channelIds = b.channelIds ? [...new Set(b.channelIds)] : null;
      for (const [i, id] of (channelIds ?? []).entries()) {
        const ws = one<{ workspace_id: number }>(db, 'SELECT workspace_id FROM channels WHERE id = ?', id)?.workspace_id;
        if (ws !== workspaceId || !canSeeChannel(db, user!.id, id)) throw invalid(`/channelIds/${i}`, "That channel isn't in this workspace or you can't see it", 'not_visible');
      }
      const scopes = b.scopes ? [...new Set(b.scopes)] : req.scopes;
      const extra = scopes.filter((s) => !req.scopes.includes(s));
      if (extra.length) throw invalid('/scopes', `The app didn't ask for ${extra.join(', ')}`, 'not_requested');
      if (req.actor === 'app' && workspaceId !== null) {
        const { code, ended } = installAsAgent(deps, { req, user: user!, workspaceId, scopes, channelIds: channelIds ?? [], mutate, requestId });
        for (const hash of ended) deps.hub.revoke(hash);
        return { body: { redirectTo: redirectWith(req.redirectUri, { code, state: req.state, iss: issuer(config) }) } };
      }
      const { code } = mutate({ type: 'oauth_grant', workspaceId: workspaceId ?? undefined }, () => {
        const issued = createGrantAndCode(db, { request: req, userId: user!.id, workspaceId, scopes, channelIds });
        noteAudit(requestId, { targetId: issued.grantId });
        // Each workspace's admins see that an app was given access to it.
        if (workspaceId === null) auditInYourWorkspaces(db, requestId, user!.id, null);
        return issued;
      });
      return { body: { redirectTo: redirectWith(req.redirectUri, { code, state: req.state, iss: issuer(config) }) } };
    },
  }),

  defineRoute({
    operationId: 'listConnectedApps',
    method: 'GET',
    path: '/me/apps',
    summary: 'List the apps the signed-in person has allowed to act as them',
    tags: ['oauth'],
    sessionOnly: true,
    stability: 'beta',
    handler: ({ deps, user }) => ({ body: { object: 'list', data: connectedApps(deps.db, user!.id).map(connectedAppJson), nextCursor: null } }),
  }),

  defineRoute({
    operationId: 'revokeConnectedApp',
    method: 'DELETE',
    path: '/me/apps/:id',
    summary: 'Disconnect an app: its grant and every token from it stop working at once',
    tags: ['oauth'],
    sessionOnly: true,
    stability: 'beta',
    params: z.object({ id: z.coerce.number().int().positive() }),
    problems: ['not-found'],
    handler: ({ deps, input, user, mutate, requestId }) => {
      const grant = one<{ id: number; workspace_id: number | null }>(deps.db,
        'SELECT id, workspace_id FROM oauth_grants WHERE id = ? AND user_id = ? AND revoked_at IS NULL', input.params.id, user!.id);
      if (!grant) throw problem('not-found', { detail: 'Connected app not found' });
      const ended = mutate({ type: 'oauth_grant', id: grant.id, workspaceId: grant.workspace_id }, () => {
        if (grant.workspace_id === null) auditInYourWorkspaces(deps.db, requestId, user!.id, null);
        return revokeGrant(deps.db, grant.id);
      });
      for (const hash of ended) deps.hub.revoke(hash);
      return { body: { ok: true } };
    },
  }),

  defineRoute({
    operationId: 'listOAuthApps',
    method: 'GET',
    path: '/workspaces/:ws/apps',
    summary: 'List the OAuth apps registered in a workspace',
    tags: ['oauth'],
    scopes: ['apps:admin'],
    stability: 'beta',
    params: wsParams,
    handler: ({ deps, input, user, authorize }) => {
      authorize({ workspaceId: input.params.ws });
      requireRole(deps.db, input.params.ws, user!.id, 'ADMIN');
      return { body: { object: 'list', data: workspaceClients(deps.db, input.params.ws).map(appJson), nextCursor: null } };
    },
  }),

  defineRoute({
    operationId: 'createOAuthApp',
    method: 'POST',
    path: '/workspaces/:ws/apps',
    summary: 'Register an OAuth app (a public client using PKCE) for a workspace',
    tags: ['oauth'],
    // An admin's own session only, so the consent screen's verified badge (clientJson) always means
    // a person registered the app, never a token.
    sessionOnly: true,
    scopes: ['apps:admin'],
    stability: 'beta',
    params: wsParams,
    problems: ['forbidden', 'validation'],
    body: z.object({
      name: z.string().trim().min(1).max(100),
      redirectUris: z.array(z.string().max(2000)).min(1).max(10),
      uri: httpsUrl.nullable().optional(),
      logoUri: httpsUrl.nullable().optional(),
    }),
    handler: ({ deps, input, user, mutate, requestId }) => {
      const ws = input.params.ws;
      requireRole(deps.db, ws, user!.id, 'ADMIN');
      const b = input.body;
      for (const [i, u] of b.redirectUris.entries()) {
        if (!acceptableRedirect(u)) throw invalid(`/redirectUris/${i}`, 'Use https, http on a loopback address, or a private-use scheme, with no fragment', 'invalid_redirect');
      }
      const app = mutate({ type: 'oauth_client', workspaceId: ws }, () => {
        const created = registerClient(deps.db, { workspaceId: ws, name: b.name, redirectUris: [...new Set(b.redirectUris)], clientUri: b.uri, logoUri: b.logoUri, createdBy: user!.id });
        noteAudit(requestId, { targetId: created.id });
        return created;
      });
      const row = workspaceClients(deps.db, ws).find((a) => a.id === app.id)!;
      return { status: 201, body: { app: appJson(row) } };
    },
  }),

  defineRoute({
    operationId: 'createOAuthAppSecret',
    method: 'POST',
    path: '/workspaces/:ws/apps/:id/secret',
    summary: 'Issue a client secret for an app, replacing any earlier one; the app can then use the client credentials grant as the agent it was installed as',
    tags: ['oauth'],
    sessionOnly: true,
    scopes: ['apps:admin'],
    stability: 'beta',
    params: z.object({ ws: z.coerce.number().int().positive(), id: z.coerce.number().int().positive() }),
    problems: ['forbidden', 'not-found'],
    handler: ({ deps, input, user, mutate, requestId }) => {
      const { ws, id } = input.params;
      requireRole(deps.db, ws, user!.id, 'ADMIN');
      if (!workspaceClients(deps.db, ws).some((a) => a.id === id)) throw problem('not-found', { detail: 'App not found' });
      const clientSecret = mutate({ type: 'oauth_client', id, workspaceId: ws }, () => {
        noteAudit(requestId, { targetId: id });
        return setClientSecret(deps.db, id);
      });
      const row = workspaceClients(deps.db, ws).find((a) => a.id === id)!;
      return { status: 201, body: { app: appJson(row), clientSecret } };
    },
  }),
];

// A client secret is a credential, so it takes a recently confirmed password like other keys.
FRESH_OPERATIONS.add('createOAuthAppSecret');
