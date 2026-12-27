import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { makeApiApp } from '../api/testkit.ts';
import { createAgentRecord } from '../services/agents.ts';
import { inviteUser, makeTestApp, setupAdmin } from '../testing.ts';

let t: ReturnType<typeof makeTestApp>;
beforeEach(() => (t = makeTestApp()));
afterEach(() => t.cleanup());

const active = (ws: number, uid: number) =>
  (t.db.prepare('SELECT removed FROM workspace_users WHERE workspace_id = ? AND user_id = ?').get(ws, uid) as { removed: number }).removed === 0;

test('a member who is not an admin can leave the team', async () => {
  const { admin, workspace } = await setupAdmin(t);
  const ws = workspace.id as number;
  const bob = await inviteUser(t, admin, ws, 'bob@example.com');
  const cara = await inviteUser(t, admin, ws, 'cara@example.com');
  assert.equal((await bob.client.del(`/workspaces/${ws}/users/${cara.user.id}`)).status, 403, 'control: members still cannot remove others');
  assert.equal(active(ws, cara.user.id), true);
  const res = await bob.client.del(`/workspaces/${ws}/users/${bob.user.id}`);
  assert.equal(res.status, 200);
  assert.equal(active(ws, bob.user.id), false);
});

test('the last admin cannot leave', async () => {
  const { admin, user, workspace } = await setupAdmin(t);
  const ws = workspace.id as number;
  const res = await admin.del(`/workspaces/${ws}/users/${user.id}`);
  assert.equal(res.status, 409);
  assert.equal(active(ws, user.id), true);
});

test('an agent key or personal token with members:admin cannot remove its own user; the signed-in member still can', async () => {
  const a = makeApiApp();
  try {
    const { admin, user, workspace } = await setupAdmin(a as any);
    const ws = workspace.id as number;
    const bob = await inviteUser(a as any, admin, ws, 'bob@example.com');
    const agentId = createAgentRecord(a.db, { workspaceId: ws, ownerId: user.id, name: 'Helper', channelIds: [] });
    const req = async (token: string, uid: number) => {
      const res = await a.app.request(`/api/v1/workspaces/${ws}/users/${uid}`, { method: 'DELETE', headers: { authorization: `Bearer ${token}` } });
      return res.status;
    };
    const isActive = (uid: number) =>
      (a.db.prepare('SELECT removed FROM workspace_users WHERE workspace_id = ? AND user_id = ?').get(ws, uid) as { removed: number }).removed === 0;
    const agentKey = a.mint(agentId, { kind: 'agk', workspaceId: ws, scopes: ['members:admin'], resources: ['api'] });
    assert.equal(await req(agentKey, agentId), 403);
    assert.equal(isActive(agentId), true, 'the agent is still in the team');
    const bobPat = a.mint(bob.user.id, { kind: 'pat', workspaceId: ws, scopes: ['members:admin'], resources: ['api'] });
    assert.equal(await req(bobPat, bob.user.id), 403);
    assert.equal(isActive(bob.user.id), true, 'a personal token cannot make its owner leave');
    assert.equal((await bob.client.del(`/workspaces/${ws}/users/${bob.user.id}`)).status, 200, 'control: the same member on a session leaves');
    assert.equal(isActive(bob.user.id), false);
  } finally {
    a.cleanup();
  }
});
