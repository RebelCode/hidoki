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

test('/me routes: profile and sessions stay with the apps, Do Not Disturb takes inbox:write, account security takes a session', async () => {
  const t = makeTestApp();
  try {
    const w = await world(t);
    const scoped = issueCredential(t.db, { userId: w.ids.bob, kind: 'pat', scopes: ['inbox:write', 'users:read'] }).token;
    assert.equal((await bearer(t, scoped, 'PATCH', '/me', { profession: 'spy' })).status, 403);
    assert.equal(one<{ profession: string | null }>(t.db, 'SELECT profession FROM users WHERE id = ?', w.ids.bob)!.profession ?? '', '');
    assert.equal((await bearer(t, scoped, 'GET', '/me/sessions')).status, 403);
    assert.equal((await bearer(t, scoped, 'POST', '/me/sessions/sign-out-others')).status, 403);

    const dnd = await bearer(t, scoped, 'PUT', '/me/dnd', { daily: { start: '22:00', end: '07:00' }, offDays: [] });
    assert.equal(dnd.status, 200, JSON.stringify(dnd.json));
    assert.deepEqual(dnd.json.user.dnd.daily, { start: '22:00', end: '07:00' });
    const reader = issueCredential(t.db, { userId: w.ids.bob, kind: 'pat', scopes: ['users:read'] }).token;
    assert.equal((await bearer(t, reader, 'DELETE', '/me/dnd')).status, 403);

    const legacy = (await w.bob.post('/me/tokens', { name: 'script' })).json.token as string;
    assert.equal((await bearer(t, legacy, 'PATCH', '/me', { profession: 'builder' })).status, 200, 'legacy tokens keep their profile access');
    assert.equal((await bearer(t, legacy, 'GET', '/me/sessions')).status, 200);
    assert.equal((await bearer(t, legacy, 'POST', '/me/sessions/sign-out-others')).status, 403);

    const app = await w.bob.patch('/me', { timezone: 'Europe/Lisbon' });
    assert.equal(app.status, 200);
    assert.equal(app.json.user.timezone, 'Europe/Lisbon');
    assert.equal(one<{ n: number }>(t.db, "SELECT count(*) AS n FROM audit_log WHERE operation_id = 'updateMe'")!.n, 2);
  } finally {
    t.cleanup();
  }
});
