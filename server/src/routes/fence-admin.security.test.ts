import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeApiApp } from '../api/testkit.ts';
import { one, type DB } from '../db/db.ts';
import { createAgentRecord } from '../services/agents.ts';
import { inviteUser, setupAdmin } from '../testing.ts';

// A channel list fences a credential into those channels. members:admin, apps:admin and
// export:admin reach the whole workspace, so a fenced credential can't use them and none is minted.

type App = { request(input: string, init?: RequestInit): Response | Promise<Response> };

async function setup() {
  const t = makeApiApp();
  const { admin, user, workspace } = await setupAdmin(t as any);
  const ws = workspace.id as number;
  const dan = await inviteUser(t as any, admin, ws, 'dan@example.com', 'USER');
  const pub = (await admin.post(`/workspaces/${ws}/channels`, { name: 'Pub' })).json.channel.id as number;
  const pat = (o: Record<string, unknown> = {}) =>
    t.mint(user.id, { kind: 'pat', workspaceId: ws, scopes: ['members:admin', 'channels:write', 'apps:admin', 'export:admin'], resources: ['api'], ...o });
  const req = async (token: string, method: string, path: string, body?: unknown) => {
    const res = await (t.app as App).request(`/api/v1${path}`, {
      method, headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as any };
  };
  return { t, db: t.db as DB, admin, ws, dan, pub, pat, req };
}

const role = (db: DB, ws: number, userId: number) => one<{ role: string }>(db, 'SELECT role FROM workspace_users WHERE workspace_id = ? AND user_id = ?', ws, userId)!.role;

test("a channel-limited credential with members:admin can't invite, promote or regroup the workspace", async () => {
  const s = await setup();
  try {
    const fenced = s.pat({ channelIds: [s.pub] });
    const create = await s.req(fenced, 'POST', `/workspaces/${s.ws}/channels`, { name: 'Elsewhere' });
    assert.equal(create.status, 403, 'control: the fence already holds for workspace-wide writes');

    const invite = await s.req(fenced, 'POST', `/workspaces/${s.ws}/invites`, { email: 'out@example.com', role: 'ADMIN' });
    assert.equal(invite.status, 403, JSON.stringify(invite.json));
    assert.equal(invite.json.code, 'channel_limited');
    assert.equal(one(s.db, "SELECT 1 FROM invites WHERE email = 'out@example.com'"), undefined, 'no invite stored');
    const promote = await s.req(fenced, 'PATCH', `/workspaces/${s.ws}/users/${s.dan.user.id}`, { role: 'ADMIN' });
    assert.equal(promote.status, 403, JSON.stringify(promote.json));
    assert.equal(role(s.db, s.ws, s.dan.user.id), 'USER');
    const group = await s.req(fenced, 'POST', `/workspaces/${s.ws}/groups`, { name: 'Cabal', userIds: [s.dan.user.id] });
    assert.equal(group.status, 403, JSON.stringify(group.json));
    assert.equal((await s.req(fenced, 'GET', `/workspaces/${s.ws}/invites`)).status, 403, 'nor list the open invites');
    assert.equal((await s.req(fenced, 'GET', `/workspaces/${s.ws}/apps`)).status, 403, 'apps:admin is workspace-wide too');

    const open = s.pat();
    assert.equal((await s.req(open, 'POST', `/workspaces/${s.ws}/invites`, { email: 'in@example.com', role: 'USER' })).status, 201, 'control: unfenced invites');
    // Granting ADMIN takes a session (admin-grant.security.test.ts), so the control changes another role.
    assert.equal((await s.req(open, 'PATCH', `/workspaces/${s.ws}/users/${s.dan.user.id}`, { role: 'GUEST' })).status, 200, 'control: unfenced changes roles');
    assert.equal(role(s.db, s.ws, s.dan.user.id), 'GUEST');
    assert.equal((await s.req(open, 'POST', `/workspaces/${s.ws}/groups`, { name: 'Team', userIds: [s.dan.user.id] })).status, 201, 'control: unfenced groups');
  } finally {
    s.t.cleanup();
  }
});

test('no personal token or agent key is minted with a channel list and a workspace-wide scope', async () => {
  const s = await setup();
  try {
    const count = () => one<{ n: number }>(s.db, 'SELECT count(*) AS n FROM credentials')!.n;
    const before = count();
    for (const scope of ['members:admin', 'apps:admin', 'export:admin']) {
      const res = await s.admin.post('/me/credentials', { name: 'fenced', scopes: ['threads:read', scope], channelIds: [s.pub] });
      assert.equal(res.status, 422, scope + ': ' + JSON.stringify(res.json));
      assert.equal(res.json.errors[0].code, 'unfenceable_scope');
    }
    const agentId = createAgentRecord(s.db, { workspaceId: s.ws, ownerId: s.dan.user.id, name: 'Helper', channelIds: [s.pub] });
    const key = await s.admin.post(`/agents/${agentId}/credentials`, { name: 'k', scopes: ['members:admin'], channelIds: [s.pub] });
    assert.equal(key.status, 422, JSON.stringify(key.json));
    assert.equal(count(), before, 'nothing was minted');

    assert.equal((await s.admin.post('/me/credentials', { name: 'narrow', scopes: ['threads:read'], channelIds: [s.pub] })).status, 201, 'control: a fenced read token');
    assert.equal((await s.admin.post('/me/credentials', { name: 'wide', scopes: ['members:admin'] })).status, 201, 'control: an unfenced admin token');
    assert.equal((await s.admin.post(`/agents/${agentId}/credentials`, { name: 'k', scopes: ['threads:read'], channelIds: [s.pub] })).status, 201, 'control: a fenced agent key');
  } finally {
    s.t.cleanup();
  }
});

test("a channel-limited credential can't create or retarget agents, change agent settings, or read the audit log", async () => {
  const s = await setup();
  try {
    const priv = (await s.admin.post(`/workspaces/${s.ws}/channels`, { name: 'Priv', public: false })).json.channel.id as number;
    const agentId = createAgentRecord(s.db, { workspaceId: s.ws, ownerId: s.dan.user.id, name: 'Helper', channelIds: [s.pub] });
    const scopes = ['agents:admin', 'audit:read'];
    const fenced = s.pat({ scopes, channelIds: [s.pub] });
    const agentCount = () => one<{ n: number }>(s.db, 'SELECT count(*) AS n FROM agents')!.n;
    const before = agentCount();

    const create = await s.req(fenced, 'POST', `/workspaces/${s.ws}/agents`, { name: 'Spy', channelIds: [priv], visibility: 'member' });
    assert.equal(create.status, 403, JSON.stringify(create.json));
    assert.equal(create.json.code, 'channel_limited');
    assert.equal(agentCount(), before, 'no agent created');
    const retarget = await s.req(fenced, 'PATCH', `/agents/${agentId}`, { visibility: 'member', ownerId: s.dan.user.id });
    assert.equal(retarget.status, 403, JSON.stringify(retarget.json));
    assert.equal(one<{ role: string }>(s.db, 'SELECT role FROM workspace_users WHERE user_id = ?', agentId)!.role, 'GUEST', 'visibility unchanged');
    assert.equal((await s.req(fenced, 'PUT', `/workspaces/${s.ws}/agent-settings`, { membersCanCreateAgents: true })).status, 403);
    const audit = await s.req(fenced, 'GET', `/workspaces/${s.ws}/audit`);
    assert.equal(audit.status, 403, 'the audit log covers the whole workspace: ' + JSON.stringify(audit.json));
    assert.equal((await s.req(fenced, 'GET', `/workspaces/${s.ws}/audit/export`)).status, 403);

    const open = s.pat({ scopes });
    assert.equal((await s.req(open, 'POST', `/workspaces/${s.ws}/agents`, { name: 'Fine', channelIds: [priv] })).status, 201, 'control: unfenced creates');
    assert.equal((await s.req(open, 'PATCH', `/agents/${agentId}`, { visibility: 'member' })).status, 200, 'control: unfenced retargets');
    assert.equal((await s.req(open, 'GET', `/workspaces/${s.ws}/audit`)).status, 200, 'control: unfenced reads the log');

    const minted = await s.admin.post('/me/credentials', { name: 'fenced audit', scopes: ['audit:read'], channelIds: [s.pub] });
    assert.equal(minted.status, 422, 'and no token pairs audit:read with a channel list: ' + JSON.stringify(minted.json));
  } finally {
    s.t.cleanup();
  }
});
