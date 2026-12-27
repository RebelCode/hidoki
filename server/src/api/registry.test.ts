import assert from 'node:assert/strict';
import { test } from 'node:test';
import { routes } from '../app.ts';
import { resolveToken } from '../auth/sessions.ts';
import type { RouteModule } from '../http.ts';
import { run } from '../db/db.ts';
import { setupAdmin } from '../testing.ts';
import { CURRENT_VERSION, VERSION_HEADER } from './versions.ts';
import { compatStyle, countNotes, makeApiApp } from './testkit.ts';

type App = { request(input: string, init?: RequestInit): Response | Promise<Response> };

async function call(app: App, method: string, url: string, opts: { bearer?: string; body?: string; headers?: Record<string, string> } = {}) {
  const headers: Record<string, string> = { 'x-requested-with': 'hidoki', ...opts.headers };
  if (opts.bearer) headers.authorization = `Bearer ${opts.bearer}`;
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  const res = await app.request(url, { method, headers, body: opts.body });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, headers: res.headers, text, json };
}

async function setup() {
  const t = makeApiApp();
  const { admin, user, workspace, token: sessionToken } = await setupAdmin(t as any);
  const legacy = (await admin.post('/me/tokens', { name: 'script' })).json.token as string;
  return { t, admin, user, workspace, sessionToken, legacy };
}

test('a credential without the scope gets 403 insufficient-scope with WWW-Authenticate and writes nothing', async () => {
  const { t, user } = await setup();
  try {
    const reader = t.mint(user.id, { kind: 'pat', scopes: ['threads:read'] });
    const res = await call(t.app, 'POST', '/api/v1/test/notes', { bearer: reader, body: JSON.stringify({ key: 'a', value: 'b' }) });
    assert.equal(res.status, 403);
    assert.equal(res.headers.get('content-type'), 'application/problem+json');
    assert.equal(res.json.code, 'insufficient_scope');
    assert.match(res.json.type, /\/problems\/insufficient-scope$/);
    assert.equal(res.headers.get('www-authenticate'), 'Bearer error="insufficient_scope", scope="threads:write"');
    assert.equal(countNotes(t.db, 'note:'), 0);

    const writer = t.mint(user.id, { kind: 'pat', scopes: ['threads:write'] });
    const ok = await call(t.app, 'POST', '/api/v1/test/notes', { bearer: writer, body: JSON.stringify({ key: 'a', value: 'b' }) });
    assert.equal(ok.status, 201);
    assert.equal(countNotes(t.db, 'note:'), 1);
  } finally {
    t.cleanup();
  }
});

test('pat, agk and legacy * credentials are refused on a sessionOnly operation; sessions pass', async () => {
  const { t, user, admin, sessionToken, legacy } = await setup();
  try {
    const everything = ['threads:read', 'threads:write', 'members:admin', 'agents:admin', 'apps:admin', 'webhooks:admin', 'audit:read', 'export:admin'];
    const scoped = (['pat', 'agk', 'oat', 'ort', 'whk'] as const).map((kind) => t.mint(user.id, { kind, scopes: everything }));
    for (const bearer of [...scoped, legacy]) {
      const res = await call(t.app, 'POST', '/api/v1/test/secret', { bearer, body: '{}' });
      assert.equal(res.status, 403, bearer === legacy ? 'legacy' : 'scoped');
      assert.equal(res.json.code ?? res.json.error?.code, 'session_required');
    }
    assert.equal(countNotes(t.db, 'secret:'), 0);
    assert.equal((await admin.post('/test/secret', {})).status, 200, 'cookie session');
    assert.equal((await call(t.app, 'POST', '/api/v1/test/secret', { bearer: sessionToken, body: '{}' })).status, 200, 'bearer session');
    assert.equal(countNotes(t.db, 'secret:'), 2);
  } finally {
    t.cleanup();
  }
});

test('a wildcard or legacy flag written straight into a non-pat row unlocks nothing', async () => {
  const { t, user } = await setup();
  try {
    const wild = t.mint(user.id, { kind: 'agk', scopes: ['threads:read'] });
    run(t.db, "UPDATE credentials SET scopes = '*' WHERE id = (SELECT max(id) FROM credentials)");
    assert.equal((await call(t.app, 'POST', '/api/v1/test/notes', { bearer: wild, body: JSON.stringify({ key: 'a', value: 'b' }) })).status, 403);
    assert.equal((await call(t.app, 'POST', '/api/v1/test/secret', { bearer: wild, body: '{}' })).status, 403);
    const flagged = t.mint(user.id, { kind: 'agk', scopes: ['threads:read'] });
    run(t.db, "UPDATE credentials SET legacy = 1, scopes = '*' WHERE id = (SELECT max(id) FROM credentials)");
    assert.equal((await call(t.app, 'POST', '/api/v1/test/notes', { bearer: flagged, body: JSON.stringify({ key: 'a', value: 'b' }) })).status, 403);
    assert.equal((await call(t.app, 'GET', '/api/v1/workspaces', { bearer: flagged })).status, 403);
    assert.equal(countNotes(t.db, 'note:'), 0);
  } finally {
    t.cleanup();
  }
});

test('a scoped credential sent as the session cookie authenticates nothing', async () => {
  const { t, user } = await setup();
  try {
    const pat = t.mint(user.id, { kind: 'pat', scopes: ['threads:write'] });
    const res = await call(t.app, 'POST', '/api/v1/test/notes', { headers: { cookie: `hidoki_session=${pat}` }, body: JSON.stringify({ key: 'a', value: 'b' }) });
    assert.equal(res.status, 401);
    assert.equal(countNotes(t.db, 'note:'), 0);
  } finally {
    t.cleanup();
  }
});

test('the same operations reached through a compat-style api.request re-dispatch are refused the same way', async () => {
  const { t, user, sessionToken, legacy } = await setup();
  try {
    const compat = compatStyle(t.api);
    const pat = t.mint(user.id, { kind: 'pat', scopes: ['threads:read', 'threads:write'] });
    const agk = t.mint(user.id, { kind: 'agk', scopes: ['threads:read', 'threads:write'] });
    for (const bearer of [pat, agk, legacy]) {
      assert.equal((await call(compat, 'POST', '/compat/test/secret', { bearer, body: '{}' })).status, 403);
    }
    assert.equal((await call(compat, 'POST', '/compat/test/secret', { bearer: sessionToken, body: '{}' })).status, 200);
    const reader = t.mint(user.id, { kind: 'pat', scopes: ['threads:read'] });
    const res = await call(compat, 'POST', '/compat/test/notes', { bearer: reader, body: JSON.stringify({ key: 'a', value: 'b' }) });
    assert.equal(res.status, 403);
    assert.equal(res.json.code, 'insufficient_scope');
    assert.equal(countNotes(t.db, 'note:'), 0);
    assert.equal(countNotes(t.db, 'secret:'), 1);
  } finally {
    t.cleanup();
  }
});

// A route of the test's own, mounted the way the older routes are, so this property doesn't depend
// on which real routes have moved into the registry yet.
const outsideRoutes: RouteModule = (api, deps) => {
  api.get('/test/outside', (c) => c.json({ ok: true }));
  api.post('/test/outside', (c) => {
    run(deps.db, 'INSERT INTO settings (key, value) VALUES (?, ?)', `note:outside-${c.get('requestId')}`, 'x');
    return c.json({ ok: true }, 201);
  });
};

test('a scoped credential gets 403 on routes outside the registry; legacy tokens and sessions keep working', async () => {
  routes.push(outsideRoutes);
  const { t, user, sessionToken, legacy } = await setup();
  try {
    const pat = t.mint(user.id, { kind: 'pat', scopes: ['workspace:read', 'channels:read', 'channels:write', 'threads:read', 'threads:write'] });
    const list = await call(t.app, 'GET', '/api/v1/test/outside', { bearer: pat });
    assert.equal(list.status, 403);
    assert.equal(list.json.code, 'insufficient_scope');
    const create = await call(t.app, 'POST', '/api/v1/test/outside', { bearer: pat, body: '{}' });
    assert.equal(create.status, 403);
    assert.equal(countNotes(t.db, 'note:outside-'), 0);
    const viaCompat = await call(compatStyle(t.api), 'GET', '/compat/test/outside', { bearer: pat });
    assert.equal(viaCompat.status, 403);

    assert.equal((await call(t.app, 'GET', '/api/v1/test/outside', { bearer: legacy })).status, 200);
    assert.equal((await call(t.app, 'GET', '/api/v1/test/outside', { bearer: sessionToken })).status, 200);
    assert.equal((await call(t.app, 'POST', '/api/v1/test/outside', { bearer: legacy, body: '{}' })).status, 201);
    assert.equal(countNotes(t.db, 'note:outside-'), 1);
  } finally {
    routes.splice(routes.indexOf(outsideRoutes), 1);
    t.cleanup();
  }
});

test('the Twist compat surface takes personal access tokens and refuses agent keys and app tokens', async () => {
  const t = makeApiApp({ twistCompat: true });
  try {
    const { admin, user } = await setupAdmin(t as any);
    const legacy = (await admin.post('/me/tokens', { name: 'script' })).json.token as string;
    const pat = t.mint(user.id, { kind: 'pat', scopes: ['workspace:read', 'users:read'] });
    const oauth = t.mint(user.id, { kind: 'oat', scopes: ['workspace:read', 'users:read'] });
    assert.equal((await call(t.app, 'GET', '/api/v3/workspaces/get', { bearer: pat })).status, 200);
    assert.equal((await call(t.app, 'GET', '/api/v3/workspaces/get', { bearer: legacy })).status, 200);
    assert.equal((await call(t.app, 'GET', '/api/v3/workspaces/get', { bearer: oauth })).status, 403);
  } finally {
    t.cleanup();
  }
});

test('a throwing commit hook rolls back the write', async () => {
  const { t, admin } = await setup();
  try {
    t.deps.boundary.addCommitHook(() => {
      throw new Error('hook failed');
    });
    const res = await admin.post('/test/notes', { key: 'k', value: 'v' });
    assert.equal(res.status, 500);
    assert.equal(countNotes(t.db, 'note:'), 0);
  } finally {
    t.cleanup();
  }
});

test('commit hooks run inside the write transaction and see the operation and credential', async () => {
  const { t, user } = await setup();
  try {
    const seen: unknown[] = [];
    t.deps.boundary.addCommitHook((ctx) => {
      seen.push([ctx.operation.operationId, ctx.credential?.kind, t.db.isTransaction, typeof ctx.requestId]);
    });
    const writer = t.mint(user.id, { kind: 'pat', scopes: ['threads:write'] });
    assert.equal((await call(t.app, 'POST', '/api/v1/test/notes', { bearer: writer, body: JSON.stringify({ key: 'a', value: 'b' }) })).status, 201);
    assert.deepEqual(seen, [['testCreateNote', 'pat', true, 'string']]);
  } finally {
    t.cleanup();
  }
});

test('expired and revoked credentials get 401 on registry and legacy routes', async () => {
  const { t, user } = await setup();
  try {
    const expired = t.mint(user.id, { kind: 'pat', scopes: ['threads:read', 'threads:write'], expiresAt: Math.floor(Date.now() / 1000) - 1 });
    const revoked = t.mint(user.id, { kind: 'pat', scopes: ['threads:read', 'threads:write'] });
    run(t.db, 'UPDATE credentials SET revoked_at = 1 WHERE id = (SELECT max(id) FROM credentials)');
    for (const bearer of [expired, revoked]) {
      const reg = await call(t.app, 'POST', '/api/v1/test/notes', { bearer, body: JSON.stringify({ key: 'a', value: 'b' }) });
      assert.equal(reg.status, 401);
      assert.equal(reg.json.code, 'unauthorized');
      assert.match(reg.headers.get('www-authenticate') ?? '', /^Bearer error="invalid_token"/);
      assert.equal((await call(t.app, 'GET', '/api/v1/workspaces', { bearer })).status, 401);
    }
    assert.equal(countNotes(t.db, 'note:'), 0);
  } finally {
    t.cleanup();
  }
});

test('an mcp-only credential is refused at /api/v1', async () => {
  const { t, user } = await setup();
  try {
    const mcp = t.mint(user.id, { kind: 'agk', scopes: ['threads:read', 'threads:write'], resources: ['mcp'] });
    assert.equal((await call(t.app, 'POST', '/api/v1/test/notes', { bearer: mcp, body: JSON.stringify({ key: 'a', value: 'b' }) })).status, 401);
    assert.equal((await call(t.app, 'GET', '/api/v1/test/notes/a', { bearer: mcp })).status, 401);
    assert.equal(countNotes(t.db, 'note:'), 0);
    const both = t.mint(user.id, { kind: 'agk', scopes: ['threads:write'], resources: ['api', 'mcp'] });
    assert.equal((await call(t.app, 'POST', '/api/v1/test/notes', { bearer: both, body: JSON.stringify({ key: 'a', value: 'b' }) })).status, 201);
  } finally {
    t.cleanup();
  }
});

test('scoped credentials cannot open a realtime socket until P5: the hub resolver ignores them', async () => {
  const { t, user, legacy, sessionToken } = await setup();
  try {
    const pat = t.mint(user.id, { kind: 'pat', scopes: ['threads:read'] });
    assert.equal(resolveToken(t.db, pat), null);
    assert.ok(resolveToken(t.db, legacy));
    assert.ok(resolveToken(t.db, sessionToken));
  } finally {
    t.cleanup();
  }
});

test('channel allowlists and workspace bindings narrow a credential', async () => {
  const { t, user, workspace } = await setup();
  try {
    const one = t.mint(user.id, { kind: 'pat', scopes: ['threads:write'], channelIds: [7] });
    assert.equal((await call(t.app, 'POST', '/api/v1/test/channels/8/notes', { bearer: one, body: '{"value":"x"}' })).status, 404);
    assert.equal(countNotes(t.db, 'channel-note:'), 0);
    assert.equal((await call(t.app, 'POST', '/api/v1/test/channels/7/notes', { bearer: one, body: '{"value":"x"}' })).status, 201);
    const bound = t.mint(user.id, { kind: 'pat', scopes: ['threads:write'], workspaceId: workspace.id });
    assert.equal(t.deps.boundary.authorize(
      { operationId: 'x', method: 'POST', scopes: [], sessionOnly: false, mutating: true },
      { workspaceId: workspace.id + 1 },
      (await import('../auth/credentials.ts')).resolveCredential(t.db, bound, 'api')!.credential!,
    ).outcome, 'deny');
  } finally {
    t.cleanup();
  }
});

test('new-version errors are problem+json listing every zod issue, with the request id', async () => {
  const { t, user } = await setup();
  try {
    const writer = t.mint(user.id, { kind: 'pat', scopes: ['threads:write'] });
    const res = await call(t.app, 'POST', '/api/v1/test/notes', { bearer: writer, body: JSON.stringify({ key: 5, n: 'x' }) });
    assert.equal(res.status, 422);
    assert.equal(res.headers.get('content-type'), 'application/problem+json');
    assert.equal(res.json.code, 'validation_error');
    assert.equal(res.json.status, 422);
    assert.equal(res.json.retryable, false);
    assert.match(res.json.type, /\/problems\/validation$/);
    assert.deepEqual(res.json.errors.map((e: any) => e.pointer).sort(), ['/key', '/n', '/value']);
    assert.ok(res.json.errors.every((e: any) => typeof e.detail === 'string' && typeof e.code === 'string'));
    assert.equal(res.json.errors.find((e: any) => e.pointer === '/value').code, 'required');
    const requestId = res.headers.get('x-request-id');
    assert.equal(res.json.requestId, requestId);
    assert.equal(res.json.instance, `/api/v1/requests/${requestId}`);

    const bad = await call(t.app, 'POST', '/api/v1/test/notes', { bearer: writer, body: '{nope' });
    assert.equal(bad.status, 400);
    assert.equal(bad.json.code, 'invalid_json');
    assert.match(bad.json.type, /\/problems\/invalid-json$/);

    const missing = await call(t.app, 'GET', '/api/v1/test/notes/none', { bearer: t.mint(user.id, { kind: 'pat', scopes: ['threads:read'] }) });
    assert.equal(missing.status, 404);
    assert.equal(missing.headers.get('content-type'), 'application/problem+json');
    assert.equal(missing.json.detail, 'Note not found');
    assert.equal(missing.json.code, 'not_found');
  } finally {
    t.cleanup();
  }
});

test('legacy-pinned tokens get the legacy error body on registry operations, byte for byte', async () => {
  const { t, legacy, admin } = await setup();
  try {
    const res = await call(t.app, 'POST', '/api/v1/test/notes', { bearer: legacy, body: JSON.stringify({ key: 5, n: 'x' }) });
    assert.equal(res.status, 400);
    assert.equal(res.headers.get('content-type'), 'application/json');
    assert.equal(res.text, '{"error":{"code":"validation_error","message":"key: Invalid input: expected string, received number"}}');
    const bad = await call(t.app, 'POST', '/api/v1/test/notes', { bearer: legacy, body: '{nope' });
    assert.equal(bad.text, '{"error":{"code":"invalid_json","message":"Request body must be valid JSON"}}');
    const missing = await call(t.app, 'GET', '/api/v1/test/notes/none', { bearer: legacy });
    assert.equal(missing.text, '{"error":{"code":"not_found","message":"Note not found"}}');

    const pinned = await call(t.app, 'POST', '/api/v1/test/notes', { bearer: legacy, body: '{}', headers: { [VERSION_HEADER]: CURRENT_VERSION } });
    assert.equal(pinned.status, 422, 'the header overrides the pinned version');
    const session = await admin.req('POST', '/test/notes', {}, { [VERSION_HEADER]: 'legacy' });
    assert.equal(session.status, 400, 'a session can ask for legacy');
    assert.equal((await admin.post('/test/notes', {})).status, 422, 'sessions default to the newest version');
  } finally {
    t.cleanup();
  }
});

test('an unknown version header is refused with unsupported-version', async () => {
  const { t, admin } = await setup();
  try {
    const res = await admin.req('GET', '/workspaces', undefined, { [VERSION_HEADER]: '1999-01-01' });
    assert.equal(res.status, 400);
    assert.equal(res.json.code, 'unsupported_version');
  } finally {
    t.cleanup();
  }
});

test('cookie sessions still need X-Requested-With on registry writes', async () => {
  const { t, admin } = await setup();
  try {
    admin.csrf = false;
    const res = await admin.post('/test/notes', { key: 'a', value: 'b' });
    assert.equal(res.status, 403);
    assert.equal(res.json.error.code, 'csrf');
    assert.equal(countNotes(t.db, 'note:'), 0);
  } finally {
    t.cleanup();
  }
});

test('health stays public under any credential', async () => {
  const { t, user } = await setup();
  try {
    const pat = t.mint(user.id, { kind: 'pat', scopes: ['threads:read'] });
    const res = await call(t.app, 'GET', '/api/v1/health', { bearer: pat });
    assert.equal(res.status, 200);
    assert.equal(res.json.status, 'ok');
  } finally {
    t.cleanup();
  }
});
