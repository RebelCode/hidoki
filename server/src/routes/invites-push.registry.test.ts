import assert from 'node:assert/strict';
import { test } from 'node:test';
import { issueCredential } from '../auth/credentials.ts';
import { one } from '../db/db.ts';
import { makeTestApp } from '../testing.ts';
import { world } from './threads.testkit.ts';

const bearer = (t: ReturnType<typeof makeTestApp>, token: string, method: string, url: string, body?: unknown) =>
  Promise.resolve(t.app.request(`/api/v1${url}`, {
    method, headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  })).then(async (r) => ({ status: r.status, json: (await r.json().catch(() => null)) as any }));

test('invites need members:admin, and scoped tokens get the new shapes', async () => {
  const t = makeTestApp();
  try {
    const w = await world(t);
    const reader = issueCredential(t.db, { userId: w.ids.admin, kind: 'pat', scopes: ['workspace:read'] }).token;
    assert.equal((await bearer(t, reader, 'POST', `/workspaces/${w.ws}/invites`, { email: 'x@example.com' })).status, 403);
    const admin = issueCredential(t.db, { userId: w.ids.admin, kind: 'pat', scopes: ['members:admin'] }).token;
    const audited = () => one<{ n: number }>(t.db, "SELECT count(*) AS n FROM audit_log WHERE operation_id IN ('createInvite', 'deleteInvite')")!.n;
    const before = audited();
    const made = await bearer(t, admin, 'POST', `/workspaces/${w.ws}/invites`, { email: 'new@example.com' });
    assert.equal(made.status, 201);
    assert.equal(made.json.invite.object, 'invite');
    const list = await bearer(t, admin, 'GET', `/workspaces/${w.ws}/invites`);
    assert.equal(list.json.object, 'list');
    assert.ok(list.json.data.some((i: { email: string }) => i.email === 'new@example.com'));
    assert.equal((await w.admin.get(`/workspaces/${w.ws}/invites`)).json.invites.length, list.json.data.length, 'the app keeps { invites }');
    const gone = await bearer(t, admin, 'DELETE', `/invites/${made.json.invite.id}`);
    assert.equal(gone.json.deleted, true);
    assert.equal(audited(), before + 2);
  } finally {
    t.cleanup();
  }
});

test('push devices are registered by sessions and legacy tokens, never by a scoped credential', async () => {
  const t = makeTestApp();
  try {
    const w = await world(t);
    const device = { platform: 'ios', token: 'ab'.repeat(32) };
    const scoped = issueCredential(t.db, { userId: w.ids.bob, kind: 'pat', scopes: ['threads:read'], channelIds: [w.pub] }).token;
    const refused = await bearer(t, scoped, 'POST', '/push/devices', device);
    assert.equal(refused.status, 403);
    assert.equal(one<{ n: number }>(t.db, 'SELECT count(*) AS n FROM push_subscriptions WHERE user_id = ?', w.ids.bob)!.n, 0);
    const legacy = (await w.bob.post('/me/tokens', { name: 'old app' })).json.token as string;
    const viaLegacy = await bearer(t, legacy, 'POST', '/push/devices', device);
    assert.equal(viaLegacy.status, 201);
    const viaSession = await w.bob.post('/push/devices', { ...device, token: 'cd'.repeat(32) });
    assert.equal(viaSession.status, 201);
    assert.equal((await bearer(t, scoped, 'DELETE', `/push/subscriptions/${viaSession.json.subscription.id}`)).status, 403);
    assert.equal((await w.bob.del(`/push/subscriptions/${viaSession.json.subscription.id}`)).status, 200);
  } finally {
    t.cleanup();
  }
});
