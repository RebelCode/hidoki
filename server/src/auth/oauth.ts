import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import https from 'node:https';
import { CURRENT_VERSION } from '../api/versions.ts';
import type { Config } from '../config.ts';
import { all, jsonParse, now, one, run, type DB } from '../db/db.ts';
import { checkOutboundUrl, pinnedLookup, resolvePinned, systemLookup, type Lookup } from '../services/ssrf.ts';
import { stopEndpointsOfCredentials } from '../services/webhook-delivery.ts';
import { issueCredential, SCOPES, TOKEN_PREFIX, type Resource } from './credentials.ts';
import { hashToken, newToken } from './crypto.ts';

// OAuth 2.1 authorization server for act-as-me apps (API-SPEC 3.2, P11): authorization code with
// PKCE S256 for every client, refresh with rotation, and RFC 7009 revocation. Clients are Client ID
// Metadata Documents (an https client_id whose JSON is fetched through the pinned SSRF guard) or
// apps a workspace admin registered. An app may be installed as an agent (actor=app) instead of
// acting as the person, and a registered app holding a secret can then use the client credentials
// grant to get tokens as that agent.

export const CODE_TTL = 60;
export const ACCESS_TTL = 60 * 60;
export const REFRESH_TTL = 30 * 24 * 60 * 60;
export const METADATA_TTL = 24 * 60 * 60;
const USED_CODE_KEEP = 24 * 60 * 60;
const MAX_DOCUMENT_BYTES = 16 * 1024;
const FETCH_TIMEOUT_MS = 5000;

// Asked for when a request names no scope: reading and posting as the person, nothing administrative.
export const DEFAULT_SCOPES = ['workspace:read', 'users:read', 'channels:read', 'threads:read', 'messages:read', 'search:read',
  'inbox:read', 'threads:write', 'messages:write', 'reactions:write'] as const;

// Phase 1 never lets an app act as a person with administrative reach: the workspace-admin scopes
// (and audit:read, which only admins hold) stay with sessions, personal tokens and agent keys.
export const OAUTH_REFUSED_SCOPES: ReadonlySet<string> = new Set(SCOPES.filter((s) => s.endsWith(':admin') || s === 'audit:read'));
const GRANTABLE = new Set<string>(SCOPES.filter((s) => !OAUTH_REFUSED_SCOPES.has(s)));

export class OAuthError extends Error {
  error: string;
  status: number;

  constructor(error: string, description: string, status = 400) {
    super(description);
    this.error = error;
    this.status = status;
  }
}

const fail = (error: string, description: string, status = 400) => new OAuthError(error, description, status);

export type OAuthClient = {
  id: number;
  clientId: string;
  kind: 'metadata' | 'registered';
  workspaceId: number | null;
  name: string;
  clientUri: string | null;
  logoUri: string | null;
  redirectUris: string[];
  hasSecret: boolean;
};

type ClientRow = {
  id: number; client_id: string; kind: 'metadata' | 'registered'; workspace_id: number | null; name: string; client_uri: string | null;
  logo_uri: string | null; redirect_uris: string; fetched_at: number | null; disabled_at: number | null; secret_hash: string | null;
};

// A null workspace_id is a grant for every workspace the person is in, now or later.
export type GrantRow = {
  id: number; client_id: number; workspace_id: number | null; user_id: number; actor: number; scopes: string; channel_ids: string | null;
  resource: Resource; created_at: number; revoked_at: number | null;
};

const toClient = (r: ClientRow): OAuthClient => ({
  id: r.id, clientId: r.client_id, kind: r.kind, workspaceId: r.workspace_id, name: r.name, clientUri: r.client_uri, logoUri: r.logo_uri,
  redirectUris: jsonParse<string[]>(r.redirect_uris, []), hasSecret: r.secret_hash !== null,
});

export const words = (s: string) => s.split(' ').filter(Boolean);
const sha256 = (s: string) => createHash('sha256').update(s).digest('base64url');

// ---- Client ID Metadata Documents

export type DocumentFetcher = (url: URL) => Promise<unknown>;
type Options = { fetchDocument?: DocumentFetcher; lookup?: Lookup };
const options = new WeakMap<DB, Options>();

// Tests swap the fetcher or the DNS lookup per database; production uses the pinned https fetch.
export function configureOAuth(db: DB, opts: Options): void {
  options.set(db, opts);
}

// Resolves once, refuses private and reserved addresses, then connects to exactly that address, so
// a second DNS answer can't steer the request inward. Redirects aren't followed.
async function fetchPinned(url: URL, lookup: Lookup): Promise<unknown> {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const pin = await resolvePinned(url, lookup);
  return new Promise((resolve, reject) => {
    const req = https.get({
      hostname: host,
      port: url.port || undefined,
      path: url.pathname + url.search,
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      lookup: pinnedLookup(pin),
    }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`HTTP ${res.statusCode}`));
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_DOCUMENT_BYTES) req.destroy(new Error('Document too large'));
        else chunks.push(chunk);
      });
      res.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch (err) {
          reject(err);
        }
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    // A 101 nobody asked for closes the request with neither a response nor an error.
    req.on('close', () => reject(new Error('The connection closed without an answer')));
  });
}

const looksLikeUrl = (s: string) => /^[a-z][a-z0-9+.-]*:\/\//i.test(s);
const LOOPBACK = new Set(['127.0.0.1', '[::1]', 'localhost']);

// https anywhere; http only on loopback; a private-use scheme (com.example.app:/cb) for native apps.
export function acceptableRedirect(raw: string): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.hash || u.username || u.password) return false;
  if (u.protocol === 'https:') return true;
  if (u.protocol === 'http:') return LOOPBACK.has(u.hostname);
  return /^[a-z][a-z0-9+-]*(\.[a-z0-9+-]+)+:$/i.test(u.protocol);
}

const optionalHttps = (v: unknown): string | null => {
  if (typeof v !== 'string' || v.length > 2000) return null;
  try {
    return new URL(v).protocol === 'https:' ? v : null;
  } catch {
    return null;
  }
};

function parseDocument(clientId: string, url: URL, doc: unknown): Omit<OAuthClient, 'id'> {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw fail('invalid_client', "The client metadata document isn't a JSON object", 400);
  const d = doc as Record<string, unknown>;
  if (d.client_id !== clientId) throw fail('invalid_client', "The client metadata document names a different client_id", 400);
  const uris = d.redirect_uris;
  if (!Array.isArray(uris) || !uris.length || uris.length > 20 || !uris.every((u) => typeof u === 'string' && acceptableRedirect(u))) {
    throw fail('invalid_client', 'The client metadata document needs redirect_uris, each https, loopback http or a private-use scheme', 400);
  }
  const auth = d.token_endpoint_auth_method;
  if (auth !== undefined && auth !== 'none') throw fail('invalid_client', 'Only public clients (token_endpoint_auth_method "none") are supported', 400);
  const name = typeof d.client_name === 'string' && d.client_name.trim() ? d.client_name.trim().slice(0, 100) : url.hostname;
  return { clientId, kind: 'metadata', workspaceId: null, name, clientUri: optionalHttps(d.client_uri), logoUri: optionalHttps(d.logo_uri), redirectUris: uris as string[], hasSecret: false };
}

async function loadMetadataClient(db: DB, clientId: string): Promise<OAuthClient> {
  const cached = one<ClientRow>(db, "SELECT * FROM oauth_clients WHERE client_id = ? AND kind = 'metadata'", clientId);
  if (cached?.disabled_at != null) throw fail('invalid_client', 'This client is disabled', 400);
  if (cached && (cached.fetched_at ?? 0) > now() - METADATA_TTL) return toClient(cached);
  let url: URL;
  try {
    url = checkOutboundUrl(clientId, { allowHttp: false });
  } catch (err) {
    throw fail('invalid_client', `The client_id URL is refused: ${(err as Error).message.replace(/^Webhook /, '')}`, 400);
  }
  if (url.pathname === '/' || url.hash || url.href !== clientId) throw fail('invalid_client', 'A client_id URL needs a path and no fragment', 400);
  const opts = options.get(db) ?? {};
  let doc: unknown;
  try {
    doc = await (opts.fetchDocument ?? ((u: URL) => fetchPinned(u, opts.lookup ?? systemLookup)))(url);
  } catch (err) {
    throw fail('invalid_client', `The client metadata document couldn't be fetched: ${(err as Error).message}`, 400);
  }
  const c = parseDocument(clientId, url, doc);
  const t = now();
  run(db,
    `INSERT INTO oauth_clients (client_id, kind, name, client_uri, logo_uri, redirect_uris, created_at, fetched_at)
     VALUES (?, 'metadata', ?, ?, ?, ?, ?, ?)
     ON CONFLICT (client_id) DO UPDATE SET name = excluded.name, client_uri = excluded.client_uri, logo_uri = excluded.logo_uri,
       redirect_uris = excluded.redirect_uris, fetched_at = excluded.fetched_at`,
    clientId, c.name, c.clientUri, c.logoUri, JSON.stringify(c.redirectUris), t, t);
  return toClient(one<ClientRow>(db, 'SELECT * FROM oauth_clients WHERE client_id = ?', clientId)!);
}

// The client behind a client_id at the authorization step: a metadata document (fetched or
// cached) for an https URL, otherwise an app a workspace admin registered.
export async function loadClient(db: DB, clientId: string): Promise<OAuthClient> {
  if (looksLikeUrl(clientId)) return loadMetadataClient(db, clientId);
  const row = one<ClientRow>(db, "SELECT * FROM oauth_clients WHERE client_id = ? AND kind = 'registered' AND disabled_at IS NULL", clientId);
  if (!row) throw fail('invalid_client', 'Unknown client_id', 400);
  return toClient(row);
}

// At the token and revocation endpoints the client already went through authorize, so it's on file.
export function findClient(db: DB, clientId: string): OAuthClient | null {
  const row = one<ClientRow>(db, 'SELECT * FROM oauth_clients WHERE client_id = ? AND disabled_at IS NULL', clientId);
  return row ? toClient(row) : null;
}

export function registerClient(db: DB, o: { workspaceId: number; name: string; redirectUris: string[]; clientUri?: string | null; logoUri?: string | null; createdBy: number }): OAuthClient {
  const clientId = `cli_${randomBytes(18).toString('base64url')}`;
  run(db,
    `INSERT INTO oauth_clients (client_id, kind, workspace_id, name, client_uri, logo_uri, redirect_uris, created_by, created_at)
     VALUES (?, 'registered', ?, ?, ?, ?, ?, ?, ?)`,
    clientId, o.workspaceId, o.name, o.clientUri ?? null, o.logoUri ?? null, JSON.stringify(o.redirectUris), o.createdBy, now());
  return toClient(one<ClientRow>(db, 'SELECT * FROM oauth_clients WHERE client_id = ?', clientId)!);
}

// Replaces a registered app's client secret and returns the new one, the only time it's readable.
export function setClientSecret(db: DB, clientId: number): string {
  const secret = `${TOKEN_PREFIX}_ocs_${newToken()}`;
  run(db, "UPDATE oauth_clients SET secret_hash = ?, secret_created_at = ? WHERE id = ? AND kind = 'registered'", hashToken(secret), now(), clientId);
  return secret;
}

export function verifyClientSecret(db: DB, client: OAuthClient, secret: string): boolean {
  const stored = one<{ secret_hash: string | null }>(db, 'SELECT secret_hash FROM oauth_clients WHERE id = ?', client.id)?.secret_hash;
  if (!stored) return false;
  const a = Buffer.from(stored);
  const b = Buffer.from(hashToken(secret));
  return a.length === b.length && timingSafeEqual(a, b);
}

export function workspaceClients(db: DB, workspaceId: number): (OAuthClient & { createdAt: number })[] {
  return all<ClientRow & { created_at: number }>(db,
    "SELECT * FROM oauth_clients WHERE workspace_id = ? AND kind = 'registered' AND disabled_at IS NULL ORDER BY id", workspaceId)
    .map((r) => ({ ...toClient(r), createdAt: r.created_at }));
}

// ---- Redirect URIs and resources

const canonicalLoopback = (u: URL) => `http://${u.host}${u.pathname}${u.search}`;

// Exact string match, except that a loopback http redirect may use any port (OAuth 2.1, native apps).
export function redirectUriAllowed(registered: readonly string[], requested: string): boolean {
  let req: URL;
  try {
    req = new URL(requested);
  } catch {
    return false;
  }
  for (const r of registered) {
    if (r === requested) return true;
    if (req.protocol !== 'http:' || !LOOPBACK.has(req.hostname) || req.username || req.password || req.hash) continue;
    let reg: URL;
    try {
      reg = new URL(r);
    } catch {
      continue;
    }
    // Both sides must already be in canonical form, so dot segments or escapes can't line up two different paths.
    if (reg.protocol === 'http:' && reg.hostname === req.hostname && reg.pathname === req.pathname && reg.search === req.search
      && canonicalLoopback(reg) === r && canonicalLoopback(req) === requested) {
      return true;
    }
  }
  return false;
}

export const issuer = (config: Pick<Config, 'publicUrl'>) => config.publicUrl;

export function resourceUri(config: Pick<Config, 'publicUrl'>, resource: Resource): string {
  return resource === 'mcp' ? `${config.publicUrl}/mcp` : `${config.publicUrl}/api/v1`;
}

export function resourceFromUri(config: Pick<Config, 'publicUrl'>, uri: string): Resource | null {
  const bare = uri.replace(/\/$/, '');
  for (const r of ['api', 'mcp'] as const) if (bare === resourceUri(config, r)) return r;
  return null;
}

// ---- The authorization request

export type AuthorizeRequest = {
  client: OAuthClient;
  redirectUri: string;
  state: string | null;
  codeChallenge: string;
  scopes: string[];
  resource: Resource;
  // 'user' acts as the consenting person; 'app' installs the app as an agent of its own.
  actor: 'user' | 'app';
};

// An error the client should hear about at its redirect URI, or (redirect null) one that must not
// be redirected because the client or the redirect URI itself isn't trusted.
// clientKind is set once the client and its redirect URI checked out.
export type AuthorizeFailure = { error: OAuthError; redirectUri: string | null; state: string | null; clientKind?: OAuthClient['kind'] };

const PARAMS = ['response_type', 'client_id', 'redirect_uri', 'code_challenge', 'code_challenge_method', 'scope', 'state', 'resource', 'actor'];

export function parseScopes(raw: string | null): string[] | OAuthError {
  if (raw === null) return [...DEFAULT_SCOPES];
  const list = [...new Set(words(raw))];
  if (!list.length) return [...DEFAULT_SCOPES];
  const admin = list.filter((s) => OAUTH_REFUSED_SCOPES.has(s));
  if (admin.length) return fail('invalid_scope', `Apps can't be granted administrative scopes: ${admin.join(' ')}`);
  const bad = list.filter((s) => !GRANTABLE.has(s));
  if (bad.length) return fail('invalid_scope', `Unknown or ungrantable scope: ${bad.join(' ')}`);
  return list;
}

export async function validateAuthorizeRequest(db: DB, config: Pick<Config, 'publicUrl'>, params: URLSearchParams):
  Promise<{ ok: true; request: AuthorizeRequest } | { ok: false; failure: AuthorizeFailure }> {
  const reject = (error: OAuthError, redirectUri: string | null = null, state: string | null = null) => ({ ok: false as const, failure: { error, redirectUri, state } });
  const clientId = params.get('client_id');
  const redirectUri = params.get('redirect_uri');
  if (params.getAll('client_id').length > 1 || params.getAll('redirect_uri').length > 1) return reject(fail('invalid_request', 'client_id and redirect_uri may appear once each'));
  if (!clientId) return reject(fail('invalid_request', 'client_id is required'));
  let client: OAuthClient;
  try {
    client = await loadClient(db, clientId);
  } catch (err) {
    if (err instanceof OAuthError) return reject(err);
    throw err;
  }
  if (!redirectUri) return reject(fail('invalid_request', 'redirect_uri is required'));
  if (!redirectUriAllowed(client.redirectUris, redirectUri)) return reject(fail('invalid_request', "redirect_uri doesn't match one registered for this client"));
  const state = params.get('state');
  const back = (error: OAuthError) => ({ ok: false as const, failure: { error, redirectUri, state, clientKind: client.kind } });
  if (PARAMS.some((p) => params.getAll(p).length > 1)) return back(fail('invalid_request', 'Each parameter may appear once'));
  if (params.get('response_type') !== 'code') return back(fail('unsupported_response_type', 'Only response_type=code is supported'));
  const challenge = params.get('code_challenge');
  if (!challenge || params.get('code_challenge_method') !== 'S256') return back(fail('invalid_request', 'PKCE is required: send code_challenge with code_challenge_method=S256'));
  if (!/^[A-Za-z0-9_-]{43}$/.test(challenge)) return back(fail('invalid_request', 'code_challenge must be a base64url SHA-256 digest'));
  const scopes = parseScopes(params.get('scope'));
  if (scopes instanceof OAuthError) return back(scopes);
  const rawResource = params.get('resource');
  const resource = rawResource === null ? 'api' : resourceFromUri(config, rawResource);
  if (!resource) return back(fail('invalid_target', `resource must be ${resourceUri(config, 'api')} or ${resourceUri(config, 'mcp')}`));
  const actor = params.get('actor') ?? 'user';
  if (actor !== 'user' && actor !== 'app') return back(fail('invalid_request', 'actor must be user or app'));
  return { ok: true, request: { client, redirectUri, state, codeChallenge: challenge, scopes, resource, actor } };
}

export function redirectWith(redirectUri: string, values: Record<string, string | null>): string {
  const url = new URL(redirectUri);
  for (const [k, v] of Object.entries(values)) if (v !== null) url.searchParams.set(k, v);
  return url.href;
}

export const errorRedirect = (config: Pick<Config, 'publicUrl'>, f: AuthorizeFailure) =>
  redirectWith(f.redirectUri!, { error: f.error.error, error_description: f.error.message, state: f.state, iss: issuer(config) });

// ---- Grants, codes and tokens (callers run these inside the boundary's mutate)

// actor is the user the tokens act as: the consenting person, or the agent an install created.
export function createGrantAndCode(db: DB, o: { request: AuthorizeRequest; userId: number; actor?: number; workspaceId: number | null; scopes: string[]; channelIds: number[] | null }):
  { grantId: number; code: string } {
  const t = now();
  run(db, 'DELETE FROM oauth_codes WHERE code_hash IN (SELECT code_hash FROM oauth_codes WHERE created_at < ? LIMIT 1000)', t - USED_CODE_KEEP);
  const grant = run(db,
    `INSERT INTO oauth_grants (client_id, workspace_id, user_id, actor, scopes, channel_ids, resource, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    o.request.client.id, o.workspaceId, o.userId, o.actor ?? o.userId, o.scopes.join(' '), o.channelIds ? JSON.stringify(o.channelIds) : null, o.request.resource, t);
  const grantId = Number(grant.lastInsertRowid);
  const code = randomBytes(32).toString('base64url');
  run(db,
    `INSERT INTO oauth_codes (code_hash, client_id, grant_id, redirect_uri, code_challenge, resource, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    hashToken(code), o.request.client.id, grantId, o.request.redirectUri, o.request.codeChallenge, o.request.resource, t, t + CODE_TTL);
  return { grantId, code };
}

export type TokenPair = { accessToken: string; refreshToken: string | null; scopes: string[]; expiresIn: number; grantId: number; workspaceId: number | null; userId: number };

// The refresh token has no audience (resource ''), so it never resolves as a bearer credential at
// /api/v1 or /mcp; only the token endpoint accepts it.
function issuePair(db: DB, grant: GrantRow, client: OAuthClient, scopes: string[], familyId: number | null): TokenPair {
  const t = now();
  const refreshToken = `${TOKEN_PREFIX}_ort_${newToken()}`;
  const res = run(db,
    `INSERT INTO credentials (kind, user_id, workspace_id, client_id, grant_id, name, token_hash, scopes, channel_ids, resource, legacy,
       api_version, created_by, created_at, expires_at, family_id) VALUES ('ort', ?, ?, ?, ?, ?, ?, ?, ?, '', 0, ?, ?, ?, ?, ?)`,
    grant.actor, grant.workspace_id, client.id, grant.id, client.name, hashToken(refreshToken), grant.scopes, grant.channel_ids,
    CURRENT_VERSION, grant.user_id, t, t + REFRESH_TTL, familyId);
  const refreshId = Number(res.lastInsertRowid);
  const family = familyId ?? refreshId;
  if (familyId === null) run(db, 'UPDATE credentials SET family_id = ? WHERE id = ?', family, refreshId);
  const access = issueCredential(db, {
    userId: grant.actor, kind: 'oat', name: client.name, scopes, workspaceId: grant.workspace_id,
    channelIds: grant.channel_ids === null ? null : jsonParse<number[]>(grant.channel_ids, []), resources: [grant.resource],
    expiresAt: t + ACCESS_TTL, createdBy: grant.user_id, clientId: client.id, grantId: grant.id, familyId: family,
  });
  return { accessToken: access.token, refreshToken, scopes, expiresIn: ACCESS_TTL, grantId: grant.id, workspaceId: grant.workspace_id, userId: grant.actor };
}

function revokeWhere(db: DB, where: string, ...params: (number | string)[]): string[] {
  const rows = all<{ id: number; token_hash: string }>(db, `SELECT id, token_hash FROM credentials WHERE revoked_at IS NULL AND (${where})`, ...params);
  const t = now();
  for (const r of rows) run(db, 'UPDATE credentials SET revoked_at = ? WHERE id = ?', t, r.id);
  stopEndpointsOfCredentials(db, rows.map((r) => r.id), t);
  return rows.map((r) => r.token_hash);
}

// Each returns the token hashes it ended, so the caller can close their sockets after the commit.
export function revokeGrant(db: DB, grantId: number): string[] {
  run(db, 'UPDATE oauth_grants SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL', now(), grantId);
  return revokeWhere(db, "grant_id = ? AND kind IN ('oat', 'ort')", grantId);
}

export function revokeFamily(db: DB, familyId: number): string[] {
  return revokeWhere(db, "family_id = ? AND kind IN ('oat', 'ort')", familyId);
}

// A password reset or change ends every app the person connected, not just its current tokens.
export function revokeUserGrants(db: DB, userId: number): string[] {
  const grants = all<{ id: number }>(db, 'SELECT id FROM oauth_grants WHERE (user_id = ? OR actor = ?) AND revoked_at IS NULL', userId, userId);
  return grants.flatMap((g) => revokeGrant(db, g.id));
}

// Removal from a workspace ends the person's grants bound to it (the caller closes their sockets). A
// grant for all their workspaces stays and stops reaching this one, as memberships are checked per request.
export function revokeWorkspaceGrants(db: DB, workspaceId: number, userId: number): string[] {
  const grants = all<{ id: number }>(db,
    'SELECT id FROM oauth_grants WHERE workspace_id = ? AND (user_id = ? OR actor = ?) AND revoked_at IS NULL', workspaceId, userId, userId);
  return grants.flatMap((g) => revokeGrant(db, g.id));
}

export type ConnectedApp = GrantRow & { app_client_id: string; app_name: string; app_kind: 'metadata' | 'registered'; app_uri: string | null;
  workspace_name: string | null; last_used_at: number | null; agent_name: string | null; agent_app: number | null };

// Grants the person consented to that still hold a live token: a consent never redeemed, or one
// whose refresh token has lapsed, isn't a connected app any more. An agent install stays listed
// while it lasts, since client credentials can mint its tokens at any time.
export function connectedApps(db: DB, userId: number, grantId?: number): ConnectedApp[] {
  return all<ConnectedApp>(db,
    `SELECT g.*, c.client_id AS app_client_id, c.name AS app_name, c.kind AS app_kind, c.client_uri AS app_uri, w.name AS workspace_name,
       (SELECT max(last_used_at) FROM credentials WHERE grant_id = g.id) AS last_used_at,
       CASE WHEN g.actor != g.user_id THEN (SELECT name FROM users WHERE id = g.actor) END AS agent_name,
       (SELECT app FROM users WHERE id = g.actor) AS agent_app
     FROM oauth_grants g JOIN oauth_clients c ON c.id = g.client_id LEFT JOIN workspaces w ON w.id = g.workspace_id
     WHERE g.user_id = ? AND g.revoked_at IS NULL AND (? IS NULL OR g.id = ?)
       AND (g.actor != g.user_id
         OR EXISTS (SELECT 1 FROM credentials t WHERE t.grant_id = g.id AND t.revoked_at IS NULL AND (t.expires_at IS NULL OR t.expires_at > ?)))
     ORDER BY g.id DESC`, userId, grantId ?? null, grantId ?? null, now());
}

const grantRow = (db: DB, id: number) => one<GrantRow>(db, 'SELECT * FROM oauth_grants WHERE id = ?', id);

// Plans are read-only and synchronous; the caller runs the returned commit inside mutate with no
// await in between, so two redemptions of one code can't both see it unused.
export type Plan =
  | { kind: 'issue'; grant: GrantRow; commit: () => TokenPair }
  | { kind: 'revoke'; grant: GrantRow; error: OAuthError; commit: () => string[] }
  | { kind: 'error'; error: OAuthError };

type CodeRow = { code_hash: string; client_id: number; grant_id: number; redirect_uri: string; code_challenge: string; resource: Resource; expires_at: number; used_at: number | null };

export function planCodeExchange(db: DB, config: Pick<Config, 'publicUrl'>, client: OAuthClient,
  p: { code: string; redirectUri: string; verifier: string; resource: string | null }): Plan {
  const err = (e: string, d: string): Plan => ({ kind: 'error', error: fail(e, d) });
  const row = one<CodeRow>(db, 'SELECT * FROM oauth_codes WHERE code_hash = ?', hashToken(p.code));
  if (!row || row.client_id !== client.id) return err('invalid_grant', 'The authorization code is invalid');
  const grant = grantRow(db, row.grant_id);
  if (!grant) return err('invalid_grant', 'The authorization code is invalid');
  if (row.used_at !== null) {
    return { kind: 'revoke', grant, error: fail('invalid_grant', 'The authorization code was already used; the tokens issued for it are revoked'), commit: () => revokeGrant(db, grant.id) };
  }
  if (row.expires_at <= now()) return err('invalid_grant', 'The authorization code has expired');
  if (grant.revoked_at !== null) return err('invalid_grant', 'The grant behind this code was revoked');
  if (p.redirectUri !== row.redirect_uri) return err('invalid_grant', "redirect_uri doesn't match the authorization request");
  if (!/^[A-Za-z0-9._~-]{43,128}$/.test(p.verifier) || sha256(p.verifier) !== row.code_challenge) return err('invalid_grant', "code_verifier doesn't match the code_challenge");
  if (p.resource !== null && resourceFromUri(config, p.resource) !== row.resource) return err('invalid_target', 'resource must match the authorization request');
  return {
    kind: 'issue',
    grant,
    commit: () => {
      const claimed = run(db, 'UPDATE oauth_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL', now(), row.code_hash);
      if (Number(claimed.changes) !== 1) throw fail('invalid_grant', 'The authorization code was already used');
      return issuePair(db, grant, client, words(grant.scopes), null);
    },
  };
}

type RefreshRow = { id: number; client_id: number | null; grant_id: number | null; family_id: number | null; expires_at: number | null; revoked_at: number | null };

export function planRefresh(db: DB, config: Pick<Config, 'publicUrl'>, client: OAuthClient,
  p: { refreshToken: string; scope: string | null; resource: string | null }): Plan {
  const err = (e: string, d: string): Plan => ({ kind: 'error', error: fail(e, d) });
  const row = one<RefreshRow>(db, "SELECT id, client_id, grant_id, family_id, expires_at, revoked_at FROM credentials WHERE token_hash = ? AND kind = 'ort'", hashToken(p.refreshToken));
  if (!row || row.client_id !== client.id || row.grant_id === null) return err('invalid_grant', 'The refresh token is invalid');
  const grant = grantRow(db, row.grant_id);
  if (!grant) return err('invalid_grant', 'The refresh token is invalid');
  const family = row.family_id ?? row.id;
  if (row.revoked_at !== null) {
    return { kind: 'revoke', grant, error: fail('invalid_grant', 'The refresh token was already used; every token in its family is revoked'), commit: () => revokeFamily(db, family) };
  }
  if (row.expires_at !== null && row.expires_at <= now()) return err('invalid_grant', 'The refresh token has expired');
  if (grant.revoked_at !== null) return err('invalid_grant', 'The grant behind this token was revoked');
  const granted = words(grant.scopes);
  let scopes = granted;
  if (p.scope !== null) {
    const asked = parseScopes(p.scope);
    if (asked instanceof OAuthError) return { kind: 'error', error: asked };
    const wider = asked.filter((s) => !granted.includes(s));
    if (wider.length) return err('invalid_scope', `A refresh can't add scopes the grant doesn't hold: ${wider.join(' ')}`);
    scopes = asked;
  }
  if (p.resource !== null && resourceFromUri(config, p.resource) !== grant.resource) return err('invalid_target', 'A refresh keeps the resource of its grant');
  return {
    kind: 'issue',
    grant,
    commit: () => {
      const spent = run(db, 'UPDATE credentials SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL', now(), row.id);
      if (Number(spent.changes) !== 1) throw fail('invalid_grant', 'The refresh token was already used');
      return issuePair(db, grant, client, scopes, family);
    },
  };
}

// Client credentials: an authenticated app trades its secret for a one-hour access token acting as
// the agent it was installed as, with no refresh token. Only an agent install qualifies, so these
// tokens never act as a person, and the install's workspace binds them.
export function planClientCredentials(db: DB, config: Pick<Config, 'publicUrl'>, client: OAuthClient, p: { scope: string | null; resource: string | null }): Plan {
  const err = (e: string, d: string): Plan => ({ kind: 'error', error: fail(e, d) });
  const grant = one<GrantRow & { agent_status: string }>(db,
    `SELECT g.*, a.status AS agent_status FROM oauth_grants g
     JOIN agents a ON a.user_id = g.actor AND a.client_id = g.client_id AND a.workspace_id = g.workspace_id
     JOIN users u ON u.id = g.actor AND u.kind = 'agent' AND u.removed = 0
     JOIN workspace_users wu ON wu.workspace_id = g.workspace_id AND wu.user_id = g.actor AND wu.removed = 0
     WHERE g.client_id = ? AND g.actor != g.user_id AND g.revoked_at IS NULL ORDER BY g.id DESC LIMIT 1`, client.id);
  if (!grant) return err('unauthorized_client', "This app isn't installed as an agent; someone has to add it to a workspace first");
  if (grant.agent_status !== 'active') return err('invalid_grant', 'The agent this app was installed as is paused');
  const granted = words(grant.scopes);
  let scopes = granted;
  if (p.scope !== null) {
    const asked = parseScopes(p.scope);
    if (asked instanceof OAuthError) return { kind: 'error', error: asked };
    const wider = asked.filter((s) => !granted.includes(s));
    if (wider.length) return err('invalid_scope', `The install doesn't hold: ${wider.join(' ')}`);
    scopes = asked;
  }
  if (p.resource !== null && resourceFromUri(config, p.resource) !== grant.resource) return err('invalid_target', 'resource must match the install');
  return {
    kind: 'issue',
    grant,
    commit: () => {
      const access = issueCredential(db, {
        userId: grant.actor, kind: 'oat', name: client.name, scopes, workspaceId: grant.workspace_id,
        channelIds: grant.channel_ids === null ? null : jsonParse<number[]>(grant.channel_ids, []), resources: [grant.resource],
        expiresAt: now() + ACCESS_TTL, createdBy: grant.user_id, clientId: client.id, grantId: grant.id,
      });
      return { accessToken: access.token, refreshToken: null, scopes, expiresIn: ACCESS_TTL, grantId: grant.id, workspaceId: grant.workspace_id, userId: grant.actor };
    },
  };
}

// RFC 7009: revoking a refresh token ends its grant, also when the token was already used: whoever used it
// may still hold the newer ones. Revoking an access token ends just that token.
// A token that isn't this client's, or isn't known, is a quiet no-op.
export function planRevocation(db: DB, client: OAuthClient, token: string): { grant: GrantRow; commit: () => string[] } | null {
  const row = one<{ id: number; kind: string; client_id: number | null; grant_id: number | null; revoked_at: number | null }>(db,
    "SELECT id, kind, client_id, grant_id, revoked_at FROM credentials WHERE token_hash = ? AND kind IN ('oat', 'ort')", hashToken(token));
  if (!row || row.client_id !== client.id || row.grant_id === null) return null;
  const grant = grantRow(db, row.grant_id);
  if (!grant || (row.kind === 'ort' ? grant.revoked_at : row.revoked_at) !== null) return null;
  return { grant, commit: () => (row.kind === 'ort' ? revokeGrant(db, grant.id) : revokeWhere(db, 'id = ?', row.id)) };
}
