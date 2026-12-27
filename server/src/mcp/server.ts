import {
  CLIENT_CAPABILITIES_META_KEY, DEFAULT_MAX_REQUEST_BODY_SIZE, McpServer, ProtocolError, ProtocolErrorCode, acceptedContent, createMcpHandler, inputRequired, readRequestBody,
} from '@modelcontextprotocol/server';
import type { Context, Hono } from 'hono';
import { problem, problemBody } from '../api/problems.ts';
import { registeredRoutes } from '../api/registry.ts';
import { CURRENT_VERSION, VERSION_HEADER } from '../api/versions.ts';
import { resolveCredential, type Credential } from '../auth/credentials.ts';
import { INTERNAL_AUTH, newRequestId } from '../auth/middleware.ts';
import { DEFAULT_SCOPES, issuer } from '../auth/oauth.ts';
import { BRAND } from '../brand.ts';
import type { DB } from '../db/db.ts';
import { clientIp, type Api, type Auth, type Deps } from '../http.ts';
// Refuses to start on an SDK release that serves neither target protocol (protocol.ts).
import './protocol.ts';
import { buildTools, type Caller as ToolCaller, type Dispatch, type Tool } from './tools.ts';

// The first-party remote MCP server (API-SPEC 3.11): POST /mcp, Streamable HTTP, stateless. A fresh
// McpServer answers each request; 2025-era clients get the SDK's stateless streamable transport and
// 2026-07-28 clients the per-request envelope. Tool calls re-enter the REST API in process with the
// caller's credential, so scopes, the session-only rules, approvals, idempotency and audit all run
// at the one registry boundary. This layer only authenticates the caller and checks the Origin.

export type Caller = { auth: Auth; env: unknown };
const CALLER = 'caller';

export function dispatcher(api: Api, caller: Caller): Dispatch {
  return async ({ method, path, query, body, headers, raw }) => {
    const qs = query && Object.keys(query).length ? `?${new URLSearchParams(query)}` : '';
    const h = new Headers({ ...headers, [VERSION_HEADER]: CURRENT_VERSION });
    if (body !== undefined) h.set('content-type', 'application/json');
    const env = { ...(caller.env && typeof caller.env === 'object' ? caller.env : {}), [INTERNAL_AUTH]: caller.auth };
    const res = await api.request(path + qs, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }, env);
    if (raw && res.ok) return { status: res.status, body: null, bytes: new Uint8Array(await res.arrayBuffer()), contentType: res.headers.get('content-type') ?? '' };
    const text = await res.text();
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {}
    return { status: res.status, body: json };
  };
}

function serverFor(tools: Tool[], api: Api, caller: Caller, db: DB): McpServer {
  const who: ToolCaller = { credential: caller.auth.credential, agent: (caller.auth.user as { kind?: string }).kind === 'agent' };
  const server = new McpServer({ name: BRAND.slug, title: BRAND.name, version: '1.0.0' }, { capabilities: { tools: { listChanged: false } } });
  server.server.setRequestHandler('tools/list', () => ({ tools: tools.filter((t) => t.allowed(who)).map((t) => t.definition) }) as any);
  server.server.setRequestHandler('tools/call', async (req, ctx) => {
    const tool = tools.find((t) => t.name === req.params.name);
    if (!tool || !tool.allowed(who)) throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Unknown tool: ${req.params.name}`);
    if (tool.confirm && elicitsForms(ctx.mcpReq.envelope)) {
      const args = (req.params.arguments ?? {}) as Record<string, unknown>;
      const asked = confirmation(tool.confirm(args, { db, userId: caller.auth.user.id, credential: caller.auth.credential }), ctx.mcpReq.inputResponses);
      if (asked) return asked as any;
    }
    return (await tool.run(req.params.arguments ?? {}, dispatcher(api, caller), who)) as any;
  });
  return server;
}

// A destructive tool asks the person first when their client can show a form (API-SPEC 3.11). It
// rides the 2026-07-28 multi-round-trip flow, since a stateless server can't wait on a reply.
// Elicitation is UX only: an accepted answer just lets the call reach the route, which still does
// all the authorization and approval, so a forged answer gains nothing.
const CONFIRM = 'confirm';
const CONFIRM_SCHEMA = { type: 'object' as const, properties: { confirm: { type: 'boolean' as const, title: 'Go ahead' } }, required: ['confirm'] };

function elicitsForms(envelope: Record<string, unknown> | undefined): boolean {
  const caps = envelope?.[CLIENT_CAPABILITIES_META_KEY] as { elicitation?: { form?: unknown; url?: unknown } } | undefined;
  const e = caps?.elicitation;
  // A bare elicitation capability means form mode (MCP 2025-11-25 and later).
  return !!e && typeof e === 'object' && (e.form !== undefined || e.url === undefined);
}

function confirmation(message: string, responses: Record<string, unknown> | undefined) {
  if (responses?.[CONFIRM] === undefined) {
    return inputRequired({ inputRequests: { [CONFIRM]: inputRequired.elicit({ message, requestedSchema: CONFIRM_SCHEMA }) } });
  }
  if (acceptedContent(responses, CONFIRM)?.confirm === true) return null;
  return { content: [{ type: 'text', text: 'Cancelled. Nothing was changed.' }], structuredContent: { status: 'cancelled' } };
}

const quote = (s: string) => s.replace(/["\\]/g, '');

export function mountMcp(app: Hono<any>, api: Api, deps: Deps): void {
  const tools = buildTools(registeredRoutes(api));
  const metadata = `${issuer(deps.config)}/.well-known/oauth-protected-resource/mcp`;
  const ownOrigin = new URL(deps.config.publicUrl).origin;
  const handler = createMcpHandler((ctx) => {
    const caller = ctx.authInfo?.extra?.[CALLER] as Caller | undefined;
    if (!caller) throw new Error('An unauthenticated request reached the MCP server');
    return serverFor(tools, api, caller, deps.db);
  }, { legacy: 'stateless' });

  const challenge = (c: Context, status: 401 | 403, params: Record<string, string>) => {
    const header = 'Bearer ' + Object.entries({ ...params, resource_metadata: metadata }).map(([k, v]) => `${k}="${quote(v)}"`).join(', ');
    const p = status === 401
      ? problem('unauthorized', { detail: params.error_description ?? 'Sign in to use this MCP server' })
      : problem('insufficient-scope', { detail: `This credential lacks ${params.scope}`, extra: { scope: params.scope } });
    return c.body(JSON.stringify(problemBody(p, c.get('requestId') ?? newRequestId())), status, {
      'content-type': 'application/problem+json', 'www-authenticate': header,
    });
  };
  const rpcError = (c: Context, status: 400 | 403 | 413, code: number, message: string) =>
    c.body(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code, message } }), status, { 'content-type': 'application/json' });

  app.on(['GET', 'POST', 'DELETE'], '/mcp', async (c) => {
    // DNS rebinding: a browser page on another origin can't drive this server.
    const origin = c.req.header('origin');
    if (origin && origin !== ownOrigin) return rpcError(c, 403, -32000, 'Origin not allowed');

    const bearer = c.req.header('authorization')?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
    const scope = DEFAULT_SCOPES.join(' ');
    if (!bearer) return challenge(c, 401, { scope });
    const r = resolveCredential(deps.db, bearer, 'mcp', { ip: clientIp(c, deps.config) });
    // Only credentials minted for the mcp audience: never an api-only token, a session or a legacy token.
    if (!r || r.status !== 'ok' || !r.credential.resources.includes('mcp')) {
      return challenge(c, 401, { error: 'invalid_token', error_description: "This token isn't valid for the MCP server", scope });
    }
    const credential: Credential = { ...r.credential, surface: 'mcp' };
    const caller: Caller = { auth: { user: r.user, via: 'api_token', tokenHash: credential.tokenHash, cookie: false, credential }, env: c.env };

    let parsedBody: unknown;
    if (c.req.method === 'POST') {
      const read = await readRequestBody(c.req.raw, DEFAULT_MAX_REQUEST_BODY_SIZE);
      if (read.tooLarge) return rpcError(c, 413, -32600, 'Request body too large');
      try {
        parsedBody = JSON.parse(read.text);
      } catch {
        return rpcError(c, 400, -32700, 'Parse error');
      }
      // Step-up: a known tool the token lacks scopes for gets the RFC 6750 challenge, so the client
      // can ask the person for more.
      const msg = parsedBody as { method?: unknown; params?: { name?: unknown } } | null;
      if (msg && msg.method === 'tools/call') {
        const tool = tools.find((t) => t.name === msg.params?.name);
        const who: ToolCaller = { credential, agent: (r.user as { kind?: string }).kind === 'agent' };
        const missing = tool && !tool.allowed(who) ? tool.missingScopes(who) : [];
        if (missing.length) return challenge(c, 403, { error: 'insufficient_scope', scope: missing.join(' ') });
      }
    }
    return handler.fetch(c.req.raw, {
      parsedBody,
      authInfo: { token: credential.tokenHash, clientId: String(credential.clientId ?? ''), scopes: [...credential.scopes], extra: { [CALLER]: caller } },
    });
  });
}
