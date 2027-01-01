import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { all, one, run } from '../db/db.ts';
import { createPasswordReset } from '../services/users.ts';
import { setupAdmin, inviteUser } from '../testing.ts';
import { makeApiApp } from '../api/testkit.ts';
import { configureOAuth } from '../auth/oauth.ts';

// OAuth 2.1 act-as-me (API-SPEC 3.2, P11). Every request here goes through the app the way a
// third-party client and a signed-in browser would: authorize, consent, token, refresh, revoke.

const ORIGIN = 'http://localhost:8080';
const API = `${ORIGIN}/api/v1`;
const MCP = `${ORIGIN}/mcp`;
const REDIRECT = 'https://notes.example/callback';

type App = { request(input: string, init?: RequestInit): Response | Promise<Response> };

const pkce = () => {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
};

async function setup() {
  const t = makeApiApp();
  const { admin, user, workspace, token } = await setupAdmin(t as any);
  const created = await admin.post(`/workspaces/${workspace.id}/apps`, { name: 'Notes', redirectUris: [REDIRECT, 'http://localhost/oauth/callback'] });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const clientId = created.json.app.clientId as string;
  return { t, admin, user, workspace, session: token, clientId };
}

type Setup = Awaited<ReturnType<typeof setup>>;

function authorizeParams(s: Setup, over: Record<string, string | null> = {}) {
  const { verifier, challenge } = pkce();
  const base: Record<string, string | null> = {
    response_type: 'code', client_id: s.clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256',
    scope: 'threads:read threads:write', state: 'st-123', resource: API, ...over,
  };
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(base)) if (v !== null) params.set(k, v);
  return { params, verifier };
}

// The browser leg: /oauth/authorize sends a valid request to the consent page, which posts the decision.
async function consent(s: Setup, params: URLSearchParams, decision: Record<string, unknown> = {}) {
  const r = await s.t.app.request('/oauth/authorize?' + params);
  assert.equal(r.status, 302, await r.clone().text());
  const location = r.headers.get('location')!;
  assert.ok(location.startsWith('/oauth/consent?'), location);
  const res = await s.admin.post('/oauth/authorization', { request: location.slice('/oauth/consent?'.length), approve: true, workspaceId: s.workspace.id, ...decision });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  return new URL(res.json.redirectTo);
}

async function form(app: App, path: string, fields: Record<string, string>) {
  const res = await app.request(path, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields).toString() });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null, headers: res.headers };
}

async function codeFor(s: Setup, over: Record<string, string | null> = {}, decision: Record<string, unknown> = {}) {
  const { params, verifier } = authorizeParams(s, over);
  const back = await consent(s, params, decision);
  return { code: back.searchParams.get('code')!, verifier, back, params };
}

const exchange = (s: Setup, code: string, verifier: string, over: Record<string, string> = {}) =>
  form(s.t.app, '/oauth/token', { grant_type: 'authorization_code', code, code_verifier: verifier, client_id: s.clientId, redirect_uri: REDIRECT, ...over });

const refresh = (s: Setup, refreshToken: string, over: Record<string, string> = {}) =>
  form(s.t.app, '/oauth/token', { grant_type: 'refresh_token', refresh_token: refreshToken, client_id: s.clientId, ...over });

// 200 means the token works at /api/v1; 401 means it's dead or aimed at another resource.
async function apiStatus(s: Setup, token: string) {
  const res = await s.t.app.request('/api/v1/test/notes/probe', { headers: { authorization: `Bearer ${token}` } });
  return res.status;
}

async function seedNote(s: Setup) {
  assert.equal((await s.admin.post('/test/notes', { key: 'probe', value: 'v' })).status, 201);
}

test('both metadata documents are served, with CORS for browser clients', async () => {
  const s = await setup();
  try {
    const as = await s.t.app.request('/.well-known/oauth-authorization-server');
    assert.equal(as.status, 200);
    assert.equal(as.headers.get('access-control-allow-origin'), '*');
    const meta = (await as.json() as any);
    assert.equal(meta.issuer, ORIGIN);
    assert.equal(meta.authorization_endpoint, `${ORIGIN}/oauth/authorize`);
    assert.equal(meta.token_endpoint, `${ORIGIN}/oauth/token`);
    assert.equal(meta.revocation_endpoint, `${ORIGIN}/oauth/revoke`);
    assert.deepEqual(meta.response_types_supported, ['code']);
    assert.deepEqual(meta.grant_types_supported, ['authorization_code', 'refresh_token', 'client_credentials']);
    assert.deepEqual(meta.code_challenge_methods_supported, ['S256']);
    assert.deepEqual(meta.token_endpoint_auth_methods_supported, ['none', 'client_secret_basic', 'client_secret_post']);
    assert.equal(meta.authorization_response_iss_parameter_supported, true);
    assert.equal(meta.client_id_metadata_document_supported, true);
    assert.equal(meta.registration_endpoint, undefined);
    assert.ok(meta.scopes_supported.includes('threads:write'));
    for (const [path, resource] of [['/.well-known/oauth-protected-resource/mcp', MCP], ['/.well-known/oauth-protected-resource/api/v1', API]]) {
      const res = await s.t.app.request(path!);
      assert.equal(res.status, 200, path);
      assert.equal(res.headers.get('access-control-allow-origin'), '*');
      const prm = (await res.json() as any);
      assert.equal(prm.resource, resource);
      assert.deepEqual(prm.authorization_servers, [ORIGIN]);
      assert.deepEqual(prm.bearer_methods_supported, ['header']);
      assert.ok(prm.scopes_supported.includes('threads:read'));
    }
    const preflight = await s.t.app.request('/oauth/token', { method: 'OPTIONS', headers: { origin: 'http://localhost:6274', 'access-control-request-method': 'POST' } });
    assert.ok(preflight.status === 204 || preflight.status === 200, String(preflight.status));
    assert.equal(preflight.headers.get('access-control-allow-origin'), '*');
  } finally {
    s.t.cleanup();
  }
});

test('the act-as-me flow issues a scoped, workspace-bound token pair and the redirect carries state and iss', async () => {
  const s = await setup();
  try {
    await seedNote(s);
    const { code, verifier, back } = await codeFor(s);
    assert.equal(back.origin + back.pathname, REDIRECT);
    assert.equal(back.searchParams.get('state'), 'st-123');
    assert.equal(back.searchParams.get('iss'), ORIGIN);
    const res = await exchange(s, code, verifier);
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(res.json.token_type, 'Bearer');
    assert.ok(res.json.expires_in === 3600 || res.json.expires_in === 3599, String(res.json.expires_in));
    assert.equal(res.json.scope, 'threads:read threads:write');
    assert.match(res.json.access_token, /^hdk_oat_/);
    assert.match(res.json.refresh_token, /^hdk_ort_/);
    assert.equal(await apiStatus(s, res.json.access_token), 200);
    // The refresh token is only good at the token endpoint.
    assert.equal(await apiStatus(s, res.json.refresh_token), 401);
    const cred = one<{ workspace_id: number; client_id: number; grant_id: number; resource: string; expires_at: number; created_at: number }>(s.t.db,
      "SELECT * FROM credentials WHERE kind = 'oat' ORDER BY id DESC LIMIT 1")!;
    assert.equal(cred.workspace_id, s.workspace.id);
    assert.equal(cred.resource, 'api');
    assert.equal(cred.expires_at - cred.created_at, 3600);
    const grant = one<{ user_id: number; actor: number; scopes: string }>(s.t.db, 'SELECT * FROM oauth_grants WHERE id = ?', cred.grant_id)!;
    assert.equal(grant.user_id, s.user.id);
    assert.equal(grant.actor, s.user.id);
    // Scopes only narrow: a token without threads:write can't post through the registry.
    const narrow = await codeFor(s, { scope: 'threads:read' });
    const readOnly = (await exchange(s, narrow.code, narrow.verifier)).json.access_token;
    const post = await s.t.app.request('/api/v1/test/notes', { method: 'POST', headers: { authorization: `Bearer ${readOnly}`, 'content-type': 'application/json' }, body: JSON.stringify({ key: 'x', value: 'y' }) });
    assert.equal(post.status, 403);
    // Consents and token grants are audited.
    const ops = all<{ operation_id: string }>(s.t.db, "SELECT operation_id FROM audit_log WHERE operation_id LIKE '%OAuth%' OR operation_id LIKE 'oauth%'").map((r) => r.operation_id);
    assert.ok(ops.includes('decideOAuthAuthorization'), ops.join(','));
    assert.ok(ops.includes('oauthToken'), ops.join(','));
  } finally {
    s.t.cleanup();
  }
});

test('a code redeemed twice fails and revokes the tokens from the first redemption', async () => {
  const s = await setup();
  try {
    await seedNote(s);
    const { code, verifier } = await codeFor(s);
    const first = await exchange(s, code, verifier);
    assert.equal(first.status, 200);
    assert.equal(await apiStatus(s, first.json.access_token), 200);
    const second = await exchange(s, code, verifier);
    assert.equal(second.status, 400);
    assert.equal(second.json.error, 'invalid_grant');
    assert.equal(await apiStatus(s, first.json.access_token), 401);
    assert.equal((await refresh(s, first.json.refresh_token)).json.error, 'invalid_grant');
  } finally {
    s.t.cleanup();
  }
});

test('a PKCE mismatch, a plain challenge and a missing challenge all fail', async () => {
  const s = await setup();
  try {
    const { code } = await codeFor(s);
    const wrong = await exchange(s, code, pkce().verifier);
    assert.equal(wrong.status, 400);
    assert.equal(wrong.json.error, 'invalid_grant');
    const none = await exchange(s, code, '');
    assert.equal(none.status, 400);
    for (const over of [{ code_challenge_method: 'plain' }, { code_challenge: null }] as Record<string, string | null>[]) {
      const { params } = authorizeParams(s, over);
      const r = await s.t.app.request('/oauth/authorize?' + params);
      assert.equal(r.status, 302);
      const back = new URL(r.headers.get('location')!);
      assert.equal(back.origin + back.pathname, REDIRECT, 'a valid client and redirect get the error at their redirect URI');
      assert.equal(back.searchParams.get('error'), 'invalid_request');
      assert.equal(back.searchParams.get('state'), 'st-123');
      assert.equal(back.searchParams.get('iss'), ORIGIN);
    }
  } finally {
    s.t.cleanup();
  }
});

test('a redirect URI differing by a trailing slash fails at authorize and at the token endpoint', async () => {
  const s = await setup();
  try {
    const { params } = authorizeParams(s, { redirect_uri: REDIRECT + '/' });
    const r = await s.t.app.request('/oauth/authorize?' + params);
    assert.equal(r.status, 400, 'never redirect to an unregistered URI');
    assert.equal(r.headers.get('location'), null);
    const body = (await r.json() as any);
    assert.equal(body.error, 'invalid_request');
    assert.ok(body.error_description);
    const consentTry = await s.admin.post('/oauth/authorization', { request: params.toString(), approve: true, workspaceId: s.workspace.id });
    assert.equal(consentTry.status, 422, 'the consent step rechecks the redirect URI');
    const { code, verifier } = await codeFor(s);
    const res = await exchange(s, code, verifier, { redirect_uri: REDIRECT + '/' });
    assert.equal(res.status, 400);
    assert.equal(res.json.error, 'invalid_grant');
    // Loopback redirects for native clients may change port, and only port.
    const loop = authorizeParams(s, { redirect_uri: 'http://localhost:6274/oauth/callback' });
    assert.equal((await s.t.app.request('/oauth/authorize?' + loop.params)).status, 302);
    const loopPath = authorizeParams(s, { redirect_uri: 'http://localhost:6274/oauth/callback/' });
    assert.equal((await s.t.app.request('/oauth/authorize?' + loopPath.params)).status, 400);
  } finally {
    s.t.cleanup();
  }
});

test('a refresh asking for a wider scope or another resource fails; a narrower one works', async () => {
  const s = await setup();
  try {
    const { code, verifier } = await codeFor(s, { scope: 'threads:read' });
    const pair = (await exchange(s, code, verifier)).json;
    const wider = await refresh(s, pair.refresh_token, { scope: 'threads:read threads:write' });
    assert.equal(wider.status, 400);
    assert.equal(wider.json.error, 'invalid_scope');
    const other = await refresh(s, pair.refresh_token, { resource: MCP });
    assert.equal(other.status, 400);
    assert.equal(other.json.error, 'invalid_target');
    // Neither failure spent the refresh token.
    const ok = await refresh(s, pair.refresh_token, { scope: 'threads:read', resource: API });
    assert.equal(ok.status, 200, JSON.stringify(ok.json));
    assert.equal(ok.json.scope, 'threads:read');
    assert.notEqual(ok.json.refresh_token, pair.refresh_token);
  } finally {
    s.t.cleanup();
  }
});

test('reusing a rotated refresh token revokes the whole family', async () => {
  const s = await setup();
  try {
    await seedNote(s);
    const { code, verifier } = await codeFor(s);
    const first = (await exchange(s, code, verifier)).json;
    const second = (await refresh(s, first.refresh_token)).json;
    assert.ok(second.access_token);
    assert.equal(await apiStatus(s, second.access_token), 200);
    const reuse = await refresh(s, first.refresh_token);
    assert.equal(reuse.status, 400);
    assert.equal(reuse.json.error, 'invalid_grant');
    assert.equal(await apiStatus(s, second.access_token), 401);
    assert.equal(await apiStatus(s, first.access_token), 401);
    assert.equal((await refresh(s, second.refresh_token)).json.error, 'invalid_grant');
  } finally {
    s.t.cleanup();
  }
});

test('revoking with a refresh token that was already used ends the connection, for its own client only', async () => {
  const s = await setup();
  try {
    await seedNote(s);
    const { code, verifier } = await codeFor(s);
    const first = (await exchange(s, code, verifier)).json;
    const second = (await refresh(s, first.refresh_token)).json;
    const created = await s.admin.post(`/workspaces/${s.workspace.id}/apps`, { name: 'Other', redirectUris: [REDIRECT] });
    await form(s.t.app, '/oauth/revoke', { token: first.refresh_token, client_id: created.json.app.clientId });
    assert.equal(await apiStatus(s, second.access_token), 200);
    for (let i = 0; i < 2; i++) {
      assert.equal((await form(s.t.app, '/oauth/revoke', { token: first.refresh_token, client_id: s.clientId })).status, 200);
      assert.equal(await apiStatus(s, second.access_token), 401);
    }
    assert.equal((await refresh(s, second.refresh_token)).json.error, 'invalid_grant');
  } finally {
    s.t.cleanup();
  }
});

test('/api/v1 refuses a token issued for /mcp', async () => {
  const s = await setup();
  try {
    await seedNote(s);
    const { code, verifier } = await codeFor(s, { resource: MCP });
    const res = await exchange(s, code, verifier, { resource: MCP });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    const probe = await s.t.app.request('/api/v1/test/notes/probe', { headers: { authorization: `Bearer ${res.json.access_token}` } });
    assert.equal(probe.status, 401);
    assert.match(probe.headers.get('www-authenticate') ?? '', /invalid_token/);
    // A token request naming a resource other than the one consented to fails.
    const again = await codeFor(s, { resource: MCP });
    const mismatch = await exchange(s, again.code, again.verifier, { resource: API });
    assert.equal(mismatch.json.error, 'invalid_target');
    // An unknown resource is refused at authorize, back at the client's redirect URI.
    const { params } = authorizeParams(s, { resource: 'https://elsewhere.example/api' });
    const r = await s.t.app.request('/oauth/authorize?' + params);
    assert.equal(new URL(r.headers.get('location')!).searchParams.get('error'), 'invalid_target');
  } finally {
    s.t.cleanup();
  }
});

test('a client ID metadata document URL resolving to a private address is refused', async () => {
  const s = await setup();
  try {
    for (const clientId of ['https://localhost/client.json', 'https://10.1.2.3/client.json', 'https://[::1]/client.json', 'http://notes.example/client.json']) {
      const { params } = authorizeParams(s, { client_id: clientId });
      const r = await s.t.app.request('/oauth/authorize?' + params);
      assert.equal(r.status, 400, clientId);
      assert.equal(r.headers.get('location'), null);
      assert.equal(((await r.json() as any)).error, 'invalid_client', clientId);
    }
    assert.equal(all(s.t.db, "SELECT id FROM oauth_clients WHERE kind = 'metadata'").length, 0);
  } finally {
    s.t.cleanup();
  }
});

test('token and revoke errors use the OAuth shape, and revoking a refresh token ends its family', async () => {
  const s = await setup();
  try {
    await seedNote(s);
    const bad = await form(s.t.app, '/oauth/token', { grant_type: 'password', username: 'a', password: 'b' });
    assert.equal(bad.status, 400);
    assert.equal(bad.json.error, 'unsupported_grant_type');
    assert.equal(typeof bad.json.error_description, 'string');
    assert.equal(bad.json.type, undefined, 'not problem+json');
    assert.equal(bad.headers.get('cache-control'), 'no-store');
    const missing = await form(s.t.app, '/oauth/token', { grant_type: 'authorization_code' });
    assert.equal(missing.json.error, 'invalid_request');
    const unknownClient = await form(s.t.app, '/oauth/token', { grant_type: 'authorization_code', code: 'x', code_verifier: 'y'.repeat(43), client_id: 'nope', redirect_uri: REDIRECT });
    assert.equal(unknownClient.status, 401);
    assert.equal(unknownClient.json.error, 'invalid_client');
    const json = await s.t.app.request('/oauth/token', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{' });
    assert.equal(json.status, 400);
    assert.equal(((await json.json() as any)).error, 'invalid_request');

    const { code, verifier } = await codeFor(s);
    const pair = (await exchange(s, code, verifier)).json;
    const revoked = await form(s.t.app, '/oauth/revoke', { token: pair.refresh_token, token_type_hint: 'refresh_token', client_id: s.clientId });
    assert.equal(revoked.status, 200);
    assert.equal(await apiStatus(s, pair.access_token), 401);
    // RFC 7009: an unknown or already revoked token still answers 200.
    assert.equal((await form(s.t.app, '/oauth/revoke', { token: 'hdk_oat_nothing', client_id: s.clientId })).status, 200);
    // Another client can't revoke this one's tokens.
    const other = await codeFor(s);
    const otherPair = (await exchange(s, other.code, other.verifier)).json;
    const created = await s.admin.post(`/workspaces/${s.workspace.id}/apps`, { name: 'Other', redirectUris: [REDIRECT] });
    await form(s.t.app, '/oauth/revoke', { token: otherPair.access_token, client_id: created.json.app.clientId });
    assert.equal(await apiStatus(s, otherPair.access_token), 200);
  } finally {
    s.t.cleanup();
  }
});

test('a denied consent returns access_denied to the client and issues nothing', async () => {
  const s = await setup();
  try {
    const { params } = authorizeParams(s);
    const res = await s.admin.post('/oauth/authorization', { request: params.toString(), approve: false });
    assert.equal(res.status, 200);
    const back = new URL(res.json.redirectTo);
    assert.equal(back.searchParams.get('error'), 'access_denied');
    assert.equal(back.searchParams.get('state'), 'st-123');
    assert.equal(back.searchParams.get('code'), null);
    assert.equal(all(s.t.db, 'SELECT id FROM oauth_grants').length, 0);
  } finally {
    s.t.cleanup();
  }
});

test('consent is session-only, bound to a workspace the person is in, and narrows to the channels they pick', async () => {
  const s = await setup();
  try {
    const { params } = authorizeParams(s);
    const pat = s.t.mint(s.user.id, { kind: 'pat', scopes: ['threads:read', 'threads:write', 'apps:admin'] });
    for (const method of ['GET', 'POST'] as const) {
      const url = method === 'GET' ? '/api/v1/oauth/authorization?' + params : '/api/v1/oauth/authorization';
      const res = await s.t.app.request(url, {
        method,
        headers: { authorization: `Bearer ${pat}`, 'content-type': 'application/json' },
        body: method === 'POST' ? JSON.stringify({ request: params.toString(), approve: true, workspaceId: s.workspace.id }) : undefined,
      });
      assert.equal(res.status, 403, method);
    }
    const details = await s.admin.get('/oauth/authorization?' + params);
    assert.equal(details.status, 200, JSON.stringify(details.json));
    assert.equal(details.json.client.name, 'Notes');
    assert.equal(details.json.client.verified, true);
    assert.deepEqual(details.json.scopes, ['threads:read', 'threads:write']);
    assert.equal(details.json.resource, 'api');
    assert.equal(details.json.workspaces.length, 1);
    const channel = details.json.workspaces[0].channels[0];
    assert.ok(channel.id && channel.name);
    // A workspace the person isn't in.
    const outsider = await s.admin.post('/oauth/authorization', { request: params.toString(), approve: true, workspaceId: 9999 });
    assert.equal(outsider.status, 422);
    // Picking channels and dropping a scope narrows the grant and the token.
    const { code, verifier } = await codeFor(s, {}, { channelIds: [channel.id], scopes: ['threads:read'] });
    const pair = (await exchange(s, code, verifier)).json;
    assert.equal(pair.scope, 'threads:read');
    const cred = one<{ channel_ids: string; scopes: string }>(s.t.db, "SELECT channel_ids, scopes FROM credentials WHERE kind = 'oat' ORDER BY id DESC LIMIT 1")!;
    assert.deepEqual(JSON.parse(cred.channel_ids), [channel.id]);
    assert.equal(cred.scopes, 'threads:read');
    // Asking for a scope that wasn't requested isn't a way to widen it.
    const widen = await s.admin.post('/oauth/authorization', { request: params.toString(), approve: true, workspaceId: s.workspace.id, scopes: ['members:admin'] });
    assert.equal(widen.status, 422);
  } finally {
    s.t.cleanup();
  }
});

test('only admins register apps, and an app registered in one workspace can only be consented there', async () => {
  const s = await setup();
  try {
    const member = await inviteUser(s.t as any, s.admin, s.workspace.id, 'member@example.com');
    const refused = await member.client.post(`/workspaces/${s.workspace.id}/apps`, { name: 'Mine', redirectUris: [REDIRECT] });
    assert.equal(refused.status, 403);
    const insecure = await s.admin.post(`/workspaces/${s.workspace.id}/apps`, { name: 'Plain', redirectUris: ['http://notes.example/cb'] });
    assert.equal(insecure.status, 422, 'http redirects only on loopback');
    const list = await s.admin.get(`/workspaces/${s.workspace.id}/apps`);
    assert.equal(list.status, 200);
    assert.equal(list.json.data.length, 1);
    assert.equal(list.json.data[0].clientId, s.clientId);
    const ws2 = await s.admin.post('/workspaces', { name: 'Second' });
    assert.equal(ws2.status, 201, JSON.stringify(ws2.json));
    const { params } = authorizeParams(s);
    const res = await s.admin.post('/oauth/authorization', { request: params.toString(), approve: true, workspaceId: ws2.json.workspace.id });
    assert.equal(res.status, 422);
  } finally {
    s.t.cleanup();
  }
});

test('a password reset or change revokes the person\'s OAuth grants and their tokens', async () => {
  const s = await setup();
  try {
    await seedNote(s);
    const one1 = await codeFor(s);
    const pair1 = (await exchange(s, one1.code, one1.verifier)).json;
    const link = createPasswordReset(s.t.db, s.t.config.publicUrl, s.user.id);
    assert.equal((await s.t.client().post('/auth/password-reset/confirm', { token: link.split('/reset/')[1], password: 'a new password 1' })).status, 200);
    assert.equal(await apiStatus(s, pair1.access_token), 401);
    assert.equal((await refresh(s, pair1.refresh_token)).json.error, 'invalid_grant');
    assert.equal(all(s.t.db, 'SELECT id FROM oauth_grants WHERE revoked_at IS NULL').length, 0);

    const admin = s.t.client();
    assert.equal((await admin.post('/auth/login', { email: 'admin@example.com', password: 'a new password 1' })).status, 200);
    s.admin = admin;
    const two = await codeFor(s);
    const pair2 = (await exchange(s, two.code, two.verifier)).json;
    assert.equal(await apiStatus(s, pair2.access_token), 200);
    assert.equal((await admin.post('/me/password', { currentPassword: 'a new password 1', newPassword: 'another password 2' })).status, 200);
    assert.equal(await apiStatus(s, pair2.access_token), 401);
    assert.equal(all(s.t.db, 'SELECT id FROM oauth_grants WHERE revoked_at IS NULL').length, 0);
  } finally {
    s.t.cleanup();
  }
});

test('an MCP client in the style of MCP Inspector discovers, signs in on a loopback redirect and gets an /mcp token', async () => {
  const s = await setup();
  try {
    // Step 1: protected-resource metadata for the MCP endpoint names the authorization server.
    const prm = (await (await s.t.app.request('/.well-known/oauth-protected-resource/mcp')).json() as any);
    const issuer = new URL(prm.authorization_servers[0]);
    const meta = (await (await s.t.app.request(issuer.pathname.replace(/\/$/, '') + '/.well-known/oauth-authorization-server')).json() as any);
    // Step 2: authorize with PKCE, the MCP resource and a loopback redirect on the inspector's port.
    const { verifier, challenge } = pkce();
    const redirect = 'http://localhost:6274/oauth/callback';
    const auth = new URL(meta.authorization_endpoint);
    for (const [k, v] of Object.entries({ response_type: 'code', client_id: s.clientId, redirect_uri: redirect, code_challenge: challenge,
      code_challenge_method: 'S256', resource: prm.resource, scope: prm.scopes_supported.filter((x: string) => x.endsWith(':read')).join(' '), state: 'insp' })) {
      auth.searchParams.set(k, v);
    }
    const r = await s.t.app.request(auth.pathname + auth.search);
    assert.equal(r.status, 302);
    const location = r.headers.get('location')!;
    const decided = await s.admin.post('/oauth/authorization', { request: location.split('?')[1], approve: true, workspaceId: s.workspace.id });
    const back = new URL(decided.json.redirectTo);
    assert.equal(back.origin + back.pathname, redirect);
    assert.equal(back.searchParams.get('iss'), meta.issuer);
    // Step 3: token exchange at the advertised endpoint, naming the resource again.
    const tokenPath = new URL(meta.token_endpoint).pathname;
    const res = await form(s.t.app, tokenPath, { grant_type: 'authorization_code', code: back.searchParams.get('code')!, code_verifier: verifier,
      client_id: s.clientId, redirect_uri: redirect, resource: prm.resource });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    const cred = one<{ resource: string }>(s.t.db, "SELECT resource FROM credentials WHERE kind = 'oat' ORDER BY id DESC LIMIT 1")!;
    assert.equal(cred.resource, 'mcp');
  } finally {
    s.t.cleanup();
  }
});

test('codes expire after 60 seconds', async () => {
  const s = await setup();
  try {
    const { code, verifier } = await codeFor(s);
    run(s.t.db, 'UPDATE oauth_codes SET expires_at = expires_at - 61');
    const res = await exchange(s, code, verifier);
    assert.equal(res.json.error, 'invalid_grant');
  } finally {
    s.t.cleanup();
  }
});

test('Connected apps lists each live grant with scopes, resource and last use, and Revoke ends it at once', async () => {
  const s = await setup();
  try {
    await seedNote(s);
    const { code, verifier } = await codeFor(s, { resource: MCP, scope: 'threads:read' });
    const pair = (await exchange(s, code, verifier, { resource: MCP })).json;
    const second = await codeFor(s);
    const apiPair = (await exchange(s, second.code, second.verifier)).json;
    assert.equal(await apiStatus(s, apiPair.access_token), 200);
    // A consent never redeemed for tokens isn't a connected app.
    await codeFor(s);
    const list = await s.admin.get('/me/apps');
    assert.equal(list.status, 200, JSON.stringify(list.json));
    assert.equal(list.json.object, 'list');
    assert.equal(list.json.data.length, 2);
    const mcpApp = list.json.data.find((a: any) => a.resource === 'mcp');
    assert.equal(mcpApp.object, 'connected_app');
    assert.equal(mcpApp.app.name, 'Notes');
    assert.equal(mcpApp.app.clientId, s.clientId);
    assert.deepEqual(mcpApp.scopes, ['threads:read']);
    assert.equal(mcpApp.workspace.id, s.workspace.id);
    assert.equal(mcpApp.channelIds, null);
    assert.equal(typeof mcpApp.createdAt, 'number');
    const apiApp = list.json.data.find((a: any) => a.resource === 'api');
    assert.ok(apiApp.lastUsedAt, 'the API token was used');

    let revoked: string[] = [];
    const orig = s.t.deps.hub.revoke.bind(s.t.deps.hub);
    s.t.deps.hub.revoke = (hash: string) => { revoked.push(hash); orig(hash); };
    const del = await s.admin.del(`/me/apps/${apiApp.id}`);
    assert.equal(del.status, 200, JSON.stringify(del.json));
    assert.equal(await apiStatus(s, apiPair.access_token), 401);
    assert.equal((await refresh(s, apiPair.refresh_token)).json.error, 'invalid_grant');
    assert.equal(revoked.length, 2, 'open streams for the access and refresh tokens are closed');
    assert.equal((await refresh(s, pair.refresh_token)).status, 200, 'other apps keep working');
    assert.equal((await s.admin.get('/me/apps')).json.data.length, 1);
    assert.equal((await s.admin.del(`/me/apps/${apiApp.id}`)).status, 404);

    // Session only, and only your own grants.
    const pat = s.t.mint(s.user.id, { kind: 'pat', scopes: ['threads:read'] });
    for (const [method, url] of [['GET', '/api/v1/me/apps'], ['DELETE', `/api/v1/me/apps/${mcpApp.id}`]] as const) {
      const res = await s.t.app.request(url, { method, headers: { authorization: `Bearer ${pat}` } });
      assert.equal(res.status, 403, method);
    }
    const member = await inviteUser(s.t as any, s.admin, s.workspace.id, 'member@example.com');
    assert.equal((await member.client.get('/me/apps')).json.data.length, 0);
    assert.equal((await member.client.del(`/me/apps/${mcpApp.id}`)).status, 404);
  } finally {
    s.t.cleanup();
  }
});

test('removing someone from a workspace revokes their grants bound to it, and only those', async () => {
  const s = await setup();
  try {
    await seedNote(s);
    const member = await inviteUser(s.t as any, s.admin, s.workspace.id, 'member@example.com');
    const ws2 = await member.client.post('/workspaces', { name: 'Theirs' });
    const memberSetup = { ...s, admin: member.client, user: member.user };
    const inAcme = await codeFor(memberSetup);
    const acmePair = (await exchange(s, inAcme.code, inAcme.verifier)).json;
    // A registered app is bound to its workspace, so use a second one registered in theirs.
    const other = await member.client.post(`/workspaces/${ws2.json.workspace.id}/apps`, { name: 'Theirs app', redirectUris: [REDIRECT] });
    const theirs = { ...memberSetup, clientId: other.json.app.clientId, workspace: ws2.json.workspace };
    const inTheirs = await codeFor(theirs);
    const theirsPair = (await exchange(theirs, inTheirs.code, inTheirs.verifier)).json;
    const adminCode = await codeFor(s);
    const adminPair = (await exchange(s, adminCode.code, adminCode.verifier)).json;

    assert.equal((await s.admin.del(`/workspaces/${s.workspace.id}/users/${member.user.id}`)).status, 200);
    assert.equal((await refresh(s, acmePair.refresh_token)).json.error, 'invalid_grant');
    assert.equal(all(s.t.db, 'SELECT id FROM oauth_grants WHERE user_id = ? AND workspace_id = ? AND revoked_at IS NULL', member.user.id, s.workspace.id).length, 0);
    assert.equal(all(s.t.db, "SELECT id FROM credentials WHERE user_id = ? AND workspace_id = ? AND kind IN ('oat', 'ort') AND revoked_at IS NULL", member.user.id, s.workspace.id).length, 0);
    assert.equal((await refresh(theirs, theirsPair.refresh_token)).status, 200, 'their grant in another workspace stays');
    assert.equal(await apiStatus(s, adminPair.access_token), 200, "the admin's own grant stays");
  } finally {
    s.t.cleanup();
  }
});

// An MCP client identified by its metadata document, as Claude Code is, signing in for a member of two workspaces.
async function twoWorkspaces() {
  const s = await setup();
  const clientId = 'https://mcp.example/client.json';
  configureOAuth(s.t.db, { fetchDocument: async () => ({ client_id: clientId, client_name: 'MCP client', redirect_uris: [REDIRECT] }) });
  const side = (await s.admin.post('/workspaces', { name: 'Side' })).json.workspace as { id: number };
  const member = await inviteUser(s.t as any, s.admin, s.workspace.id, 'member@example.com');
  join(s, side.id, member.user.id);
  return { ...s, clientId, side, member };
}

const join = (s: Setup, workspaceId: number, userId: number) =>
  run(s.t.db, "INSERT INTO workspace_users (workspace_id, user_id, role, joined_at) VALUES (?, ?, 'USER', 0)", workspaceId, userId);

const MCP_SCOPES = { resource: MCP, scope: 'workspace:read users:read channels:read' };

async function callTool(s: Setup, token: string, name: string, args: Record<string, unknown> = {}) {
  const version = '2026-07-28';
  const res = await s.t.app.request('/mcp', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream',
      'mcp-protocol-version': version, 'mcp-method': 'tools/call', 'mcp-name': name },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args, _meta: {
      'io.modelcontextprotocol/protocolVersion': version, 'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1' }, 'io.modelcontextprotocol/clientCapabilities': {},
    } } }),
  });
  const text = await res.text();
  if (res.status !== 200) return { status: res.status, error: true, text };
  const body = text.startsWith('{') ? JSON.parse(text) : JSON.parse(text.split('\n').filter((l) => l.startsWith('data:')).at(-1)!.slice(5));
  return { status: res.status, error: !!(body.error || body.result?.isError), text };
}

test('one sign-in for all your workspaces reaches each of them over MCP, keeps to your memberships and shows as one app', async () => {
  const s = await twoWorkspaces();
  try {
    const as = { ...s, admin: s.member.client, user: s.member.user };
    const { params } = authorizeParams(as, MCP_SCOPES);
    const details = await as.admin.get('/oauth/authorization?' + params);
    assert.equal(details.json.allWorkspaces, true);
    assert.equal(details.json.workspaces.length, 2);

    const { code, verifier } = await codeFor(as, MCP_SCOPES, { workspaceId: null });
    const first = await exchange(as, code, verifier, { resource: MCP });
    assert.equal(first.status, 200, JSON.stringify(first.json));
    const pair = (await refresh(as, first.json.refresh_token)).json;
    const channels = (ws: number, token = pair.access_token) => callTool(s, token, 'list_channels', { workspaceId: ws });
    for (const ws of [s.workspace.id, s.side.id]) assert.equal((await channels(ws)).error, false, `workspace ${ws}`);

    // A sign-in for one workspace still stops there, so the check above can fail.
    const one1 = await codeFor(as, MCP_SCOPES);
    const bound = (await exchange(as, one1.code, one1.verifier, { resource: MCP })).json.access_token;
    assert.equal((await channels(s.workspace.id, bound)).error, false);
    assert.equal((await channels(s.side.id, bound)).error, true);

    // A workspace the person isn't in stays out of reach; one they join later is in it.
    const later = (await s.admin.post('/workspaces', { name: 'Later' })).json.workspace;
    assert.equal((await channels(later.id)).error, true);
    join(s, later.id, s.member.user.id);
    assert.equal((await channels(later.id)).error, false);

    // Leaving a workspace ends its access and leaves the rest connected.
    assert.equal((await s.admin.del(`/workspaces/${s.side.id}/users/${s.member.user.id}`)).status, 200);
    assert.equal((await channels(s.side.id)).error, true);
    assert.equal((await channels(s.workspace.id)).error, false);

    const listed = (await as.admin.get('/me/apps')).json.data;
    const spanning = listed.find((a: any) => a.workspace === null);
    assert.ok(spanning, JSON.stringify(listed));
    assert.equal(listed.length, 2);
    assert.equal((await as.admin.del(`/me/apps/${spanning.id}`)).status, 200);
    assert.equal((await channels(s.workspace.id)).status, 401);
  } finally {
    s.t.cleanup();
  }
});

test("everything done with a sign-in for all your workspaces is in each one's audit log", async () => {
  const s = await twoWorkspaces();
  try {
    const as = { ...s, admin: s.member.client, user: s.member.user };
    const connect = async () => {
      const { code, verifier } = await codeFor(as, MCP_SCOPES, { workspaceId: null });
      return (await exchange(as, code, verifier, { resource: MCP })).json.refresh_token as string;
    };
    const replayed = await connect();
    assert.equal((await refresh(as, replayed)).status, 200);
    assert.equal((await refresh(as, replayed)).json.error, 'invalid_grant');
    await form(s.t.app, '/oauth/revoke', { token: await connect(), client_id: s.clientId });
    const connected = await connect();
    const [app] = (await as.admin.get('/me/apps')).json.data;
    assert.equal((await as.admin.del(`/me/apps/${app.id}`)).status, 200);
    assert.equal((await refresh(as, connected)).json.error, 'invalid_grant');

    const rows = (ws: number | null) => all<{ operation_id: string; status: string }>(s.t.db,
      "SELECT operation_id, status FROM audit_log WHERE workspace_id IS ? AND target_type = 'oauth_grant' ORDER BY id", ws).map((r) => `${r.operation_id} ${r.status}`);
    const consented = 'decideOAuthAuthorization ok';
    const expected = [consented, 'oauthToken ok', 'oauthToken ok', 'oauthToken reuse_revoked', consented, 'oauthToken ok', 'oauthRevoke ok',
      consented, 'oauthToken ok', 'revokeConnectedApp ok'];
    for (const ws of [s.workspace.id, s.side.id]) assert.deepEqual(rows(ws).slice(0, expected.length), expected, `workspace ${ws}`);
    assert.deepEqual(rows(null), []);
  } finally {
    s.t.cleanup();
  }
});

test('all workspaces is refused for a registered app, an agent install and a channel pick, and never assumed', async () => {
  const s = await twoWorkspaces();
  try {
    const decide = (params: URLSearchParams, body: Record<string, unknown>) => s.admin.post('/oauth/authorization', { request: params.toString(), approve: true, ...body });
    const mcp = authorizeParams(s, MCP_SCOPES).params;
    const channel = (await s.admin.get('/oauth/authorization?' + mcp)).json.workspaces[0].channels[0];
    const registered = (await s.admin.post(`/workspaces/${s.workspace.id}/apps`, { name: 'Ours', redirectUris: [REDIRECT] })).json.app.clientId;
    const own = authorizeParams({ ...s, clientId: registered }).params;
    const agent = authorizeParams(s, { ...MCP_SCOPES, actor: 'app' }).params;
    assert.equal((await s.admin.get('/oauth/authorization?' + own)).json.allWorkspaces, false);
    assert.equal((await s.admin.get('/oauth/authorization?' + agent)).json.allWorkspaces, false);
    for (const [name, params, body, code] of [
      ['registered', own, { workspaceId: null }, 'one_workspace'], ['agent', agent, { workspaceId: null }, 'one_workspace'],
      ['channels', mcp, { workspaceId: null, channelIds: [channel.id] }, 'needs_workspace'], ['left out', mcp, {}, 'required'],
    ] as const) {
      const res = await decide(params, body);
      assert.equal(res.status, 422, name);
      assert.equal(res.json.errors[0].code, code, name);
    }
    assert.equal(all(s.t.db, 'SELECT id FROM oauth_grants').length, 0);
  } finally {
    s.t.cleanup();
  }
});
