import assert from 'node:assert/strict';
import { test } from 'node:test';
import { issueCredential } from '../auth/credentials.ts';
import { one } from '../db/db.ts';
import { makeTestApp } from '../testing.ts';
import { world } from './threads.testkit.ts';

const bearer = (t: ReturnType<typeof makeTestApp>, token: string, method: string, url: string, body?: unknown, headers: Record<string, string> = {}) =>
  Promise.resolve(t.app.request(`/api/v1${url}`, {
    method, headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  })).then(async (r) => ({ status: r.status, json: (await r.json().catch(() => null)) as any, res: r }));

test('workspace routes: legacy shapes for the apps, new ones for scoped tokens, members:admin for changes', async () => {
  const t = makeTestApp();
  try {
    const w = await world(t);
    const legacy = await w.bob.get('/workspaces');
    assert.equal(legacy.json.workspaces[0].id, w.ws);
    assert.equal((await w.bob.get(`/workspaces/${w.ws}`)).json.workspace.role, 'USER');

    const reader = issueCredential(t.db, { userId: w.ids.admin, kind: 'pat', scopes: ['workspace:read'] }).token;
    const list = await bearer(t, reader, 'GET', '/workspaces');
    assert.equal(list.status, 200);
    assert.equal(list.json.object, 'list');
    assert.equal(list.json.data[0].object, 'workspace');
    assert.equal((await bearer(t, reader, 'GET', `/workspaces/${w.ws}`)).json.workspace.object, 'workspace');
    assert.equal((await bearer(t, reader, 'PATCH', `/workspaces/${w.ws}`, { name: 'Nope' })).status, 403);
    assert.equal((await bearer(t, reader, 'POST', '/workspaces', { name: 'Nope' })).status, 403, 'creating a workspace needs a session');

    const admin = issueCredential(t.db, { userId: w.ids.admin, kind: 'pat', scopes: ['members:admin'] }).token;
    const renamed = await bearer(t, admin, 'PATCH', `/workspaces/${w.ws}`, { name: 'Renamed' });
    assert.equal(renamed.status, 200);
    assert.equal(renamed.json.workspace.name, 'Renamed');
    assert.equal((await bearer(t, admin, 'PATCH', `/workspaces/${w.ws}/users/${w.ids.dan}`, { role: 'GUEST' })).status, 200);
    assert.equal(one<{ role: string }>(t.db, 'SELECT role FROM workspace_users WHERE workspace_id = ? AND user_id = ?', w.ws, w.ids.dan)!.role, 'GUEST');
    assert.equal(one<{ n: number }>(t.db, "SELECT count(*) AS n FROM audit_log WHERE operation_id = 'updateWorkspaceUserRole'")!.n, 1);

    const second = (await w.admin.post('/workspaces', { name: 'Second' })).json.workspace.id as number;
    const other = issueCredential(t.db, { userId: w.ids.admin, kind: 'pat', scopes: ['workspace:read'], workspaceId: second }).token;
    assert.equal((await bearer(t, other, 'GET', `/workspaces/${w.ws}`)).status, 404, 'a token for another workspace sees nothing here');
    assert.deepEqual((await bearer(t, other, 'GET', '/workspaces')).json.data.map((x: { id: number }) => x.id), [second]);
  } finally {
    t.cleanup();
  }
});

test('groups carry versions and refuse a stale If-Match', async () => {
  const t = makeTestApp();
  try {
    const w = await world(t);
    const created = await w.admin.post(`/workspaces/${w.ws}/groups`, { name: 'Design', userIds: [w.ids.bob] });
    assert.equal(created.status, 201);
    assert.equal('object' in created.json.group, false, 'legacy shape');
    const id = created.json.group.id as number;
    const admin = issueCredential(t.db, { userId: w.ids.admin, kind: 'pat', scopes: ['members:admin'] }).token;
    const tag = '"v' + one<{ version: number }>(t.db, 'SELECT version FROM groups WHERE id = ?', id)!.version + '"';
    const renamed = await bearer(t, admin, 'PATCH', `/groups/${id}`, { name: 'Brand' }, { 'if-match': tag });
    assert.equal(renamed.status, 200);
    assert.equal(renamed.json.group.object, 'group');
    assert.equal(renamed.res.headers.get('etag'), renamed.json.group.version && `"v${renamed.json.group.version}"`);
    assert.equal((await bearer(t, admin, 'DELETE', `/groups/${id}`, undefined, { 'if-match': tag })).status, 412);
    assert.equal((await bearer(t, admin, 'PUT', `/groups/${id}/members`, { userIds: [w.ids.cara] })).status, 200);
    const member = issueCredential(t.db, { userId: w.ids.bob, kind: 'pat', scopes: ['members:admin'] }).token;
    assert.equal((await bearer(t, member, 'DELETE', `/groups/${id}`)).status, 403, 'a member token holds the scope but not the role');
    assert.equal((await bearer(t, admin, 'DELETE', `/groups/${id}`)).json.deleted, true);
  } finally {
    t.cleanup();
  }
});
