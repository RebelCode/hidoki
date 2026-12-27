import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeApiApp } from '../api/testkit.ts';
import { all, now } from '../db/db.ts';
import { inviteUser, setupAdmin } from '../testing.ts';

// Away, snooze and do not disturb show in every workspace the person is in, so their audit rows
// go to each of them (or to the one a credential is bound to), where its admins see them.

test('away, snooze and DND audit rows carry the workspaces the person is in', async () => {
  const t = makeApiApp();
  try {
    const { admin, workspace } = await setupAdmin(t as any);
    const one = workspace.id as number;
    const two = (await admin.post('/workspaces', { name: 'Two' })).json.workspace.id as number;
    const bo = await inviteUser(t as any, admin, one, 'bo@example.com');
    const inv = await admin.post(`/workspaces/${two}/invites`, { email: 'bo@example.com', role: 'USER' });
    const token = (inv.json.link as string).split('/invite/')[1]!;
    assert.equal((await bo.client.post(`/invites/${token}/accept`, {})).status, 200);
    const boId = bo.user.id as number;
    const rows = (op: string) => all<{ workspace_id: number | null }>(t.db,
      'SELECT workspace_id FROM audit_log WHERE actor_user_id = ? AND operation_id = ? ORDER BY workspace_id', boId, op).map((r) => r.workspace_id);
    const req = async (tok: string, method: string, path: string, body?: unknown) => (await t.app.request('/api/v1' + path, {
      method, headers: { authorization: 'Bearer ' + tok, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    })).status;

    const pat = t.mint(boId, { kind: 'pat', scopes: ['inbox:write'], resources: ['api'] });
    assert.equal(await req(pat, 'PUT', '/me/away', { type: 'vacation' }), 200);
    assert.equal(await req(pat, 'PUT', '/me/snooze', { until: now() + 3600 }), 200);
    assert.deepEqual(rows('setAway'), [one, two].sort((a, b) => a - b));
    assert.deepEqual(rows('snooze'), [one, two].sort((a, b) => a - b));

    const bound = t.mint(boId, { kind: 'pat', scopes: ['inbox:write'], resources: ['api'], workspaceId: two });
    assert.equal(await req(bound, 'DELETE', '/me/away'), 200);
    assert.equal(await req(bound, 'DELETE', '/me/snooze'), 200);
    assert.deepEqual(rows('clearAway'), [two], 'a bound credential writes to its own workspace');
    assert.deepEqual(rows('clearSnooze'), [two]);

    assert.equal((await bo.client.put('/me/dnd', { daily: null, offDays: [1] })).status, 200);
    assert.equal((await bo.client.del('/me/dnd')).status, 200);
    assert.deepEqual(rows('setDoNotDisturb'), [one, two].sort((a, b) => a - b));
    assert.deepEqual(rows('clearDoNotDisturb'), [one, two].sort((a, b) => a - b));

    const view = await admin.get(`/workspaces/${one}/audit`);
    assert.equal(view.status, 200, JSON.stringify(view.json));
    const ops = (view.json.data as { operationId?: string; operation_id?: string }[]).map((r) => r.operationId ?? r.operation_id);
    assert.ok(ops.includes('setAway') && ops.includes('setDoNotDisturb'), JSON.stringify(ops));
  } finally {
    t.cleanup();
  }
});
