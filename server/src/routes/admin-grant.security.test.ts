import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeApiApp } from '../api/testkit.ts';
import { one, type DB } from '../db/db.ts';
import { inviteUser, setupAdmin } from '../testing.ts';

// Making someone an admin, by promotion or by an ADMIN invite, takes a signed-in person: no token
// of any kind, personal, legacy or other, can create admins. Everything else they still do.

type App = { request(input: string, init?: RequestInit): Response | Promise<Response> };

async function setup() {
  const t = makeApiApp();
  const { admin, user, workspace } = await setupAdmin(t as any);
  const ws = workspace.id as number;
  const dan = await inviteUser(t as any, admin, ws, 'dan@example.com', 'USER');
  const req = async (token: string, method: string, path: string, body?: unknown) => {
    const res = await (t.app as App).request(`/api/v1${path}`, {
      method, headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as any };
  };
  const pat = t.mint(user.id, { kind: 'pat', workspaceId: ws, scopes: ['members:admin'], resources: ['api'] });
  const legacy = (await admin.post('/me/tokens', { name: 'script' })).json.token as string;
  assert.ok(legacy, 'a legacy token');
  return { t, db: t.db as DB, admin, ws, dan, req, tokens: { pat, legacy } };
}

const role = (db: DB, ws: number, userId: number) => one<{ role: string }>(db, 'SELECT role FROM workspace_users WHERE workspace_id = ? AND user_id = ?', ws, userId)!.role;
const invited = (db: DB, email: string) => one<{ role: string }>(db, 'SELECT role FROM invites WHERE email = ?', email)?.role;

test('no token can promote a member to admin or invite one; a signed-in admin can', async () => {
  const s = await setup();
  try {
    for (const [kind, token] of Object.entries(s.tokens)) {
      const promote = await s.req(token, 'PATCH', `/workspaces/${s.ws}/users/${s.dan.user.id}`, { role: 'ADMIN' });
      assert.equal(promote.status, 403, kind + ' promote: ' + JSON.stringify(promote.json));
      assert.equal(role(s.db, s.ws, s.dan.user.id), 'USER', kind + ': still a member');
      const email = kind + '-admin@example.com';
      const invite = await s.req(token, 'POST', `/workspaces/${s.ws}/invites`, { email, role: 'ADMIN' });
      assert.equal(invite.status, 403, kind + ' invite: ' + JSON.stringify(invite.json));
      assert.equal(invited(s.db, email), undefined, kind + ': no invite stored');

      const member = await s.req(token, 'POST', `/workspaces/${s.ws}/invites`, { email: kind + '-user@example.com', role: 'USER' });
      assert.equal(member.status, 201, kind + ': control, a member invite still works');
      const guest = await s.req(token, 'PATCH', `/workspaces/${s.ws}/users/${s.dan.user.id}`, { role: 'GUEST' });
      assert.equal(guest.status, 200, kind + ': control, other role changes still work');
      assert.equal((await s.req(token, 'PATCH', `/workspaces/${s.ws}/users/${s.dan.user.id}`, { role: 'USER' })).status, 200);
    }
    assert.equal((await s.admin.patch(`/workspaces/${s.ws}/users/${s.dan.user.id}`, { role: 'ADMIN' })).status, 200, 'a session promotes');
    assert.equal(role(s.db, s.ws, s.dan.user.id), 'ADMIN');
    assert.equal((await s.admin.post(`/workspaces/${s.ws}/invites`, { email: 'boss@example.com', role: 'ADMIN' })).status, 201, 'a session invites an admin');
    assert.equal(invited(s.db, 'boss@example.com'), 'ADMIN');
  } finally {
    s.t.cleanup();
  }
});
