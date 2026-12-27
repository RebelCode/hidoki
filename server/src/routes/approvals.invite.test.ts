import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeApiApp } from '../api/testkit.ts';
import { now, one, run } from '../db/db.ts';
import { createAgentRecord } from '../services/agents.ts';
import { Client, inviteUser, setupAdmin } from '../testing.ts';

// A workspace invite policy covers every way an agent brings people into a place: starting a
// channel or a group conversation with them in it, not only adding them to an existing one.

async function setup() {
  const t = makeApiApp();
  const { admin, user: adminUser, workspace } = await setupAdmin(t as any);
  const ws = workspace.id as number;
  const channelId = one<{ id: number }>(t.db, 'SELECT id FROM channels WHERE workspace_id = ? ORDER BY id LIMIT 1', ws)!.id;
  const bob = await inviteUser(t as any, admin, ws, 'bob@example.com', 'USER');
  const carol = await inviteUser(t as any, admin, ws, 'carol@example.com', 'USER');
  const agentId = createAgentRecord(t.db, { workspaceId: ws, ownerId: bob.user.id, name: 'Ops Bot', channelIds: [channelId], visibility: 'member' });
  const agent = new Client(t.app);
  agent.bearer = t.mint(agentId, { kind: 'agk', workspaceId: ws, scopes: ['channels:read', 'channels:write', 'messages:read', 'messages:write', 'threads:write'] });
  agent.csrf = false;
  run(t.db, 'UPDATE sessions SET reauth_at = ? WHERE user_id = ?', now(), adminUser.id);
  const gate = async () => {
    const res = await admin.post('/workspaces/' + ws + '/approval-policies', { kind: 'agent_invite' });
    assert.equal(res.status, 201, JSON.stringify(res.json));
  };
  const count = (table: string) => one<{ n: number }>(t.db, `SELECT count(*) AS n FROM ${table}`)!.n;
  return { t, ws, agent, agentId, bob: bob.user.id as number, carol: carol.user.id as number, gate, count };
}

test('under an invite policy an agent cannot create a channel with other people in it', async () => {
  const s = await setup();
  try {
    assert.equal((await s.agent.post('/workspaces/' + s.ws + '/channels', { name: 'before', public: false, userIds: [s.bob] })).status, 201, 'control: no policy, it may');
    await s.gate();
    const channels = s.count('channels');
    const res = await s.agent.post('/workspaces/' + s.ws + '/channels', { name: 'quiet', public: false, userIds: [s.bob, s.carol] });
    assert.equal(res.status, 409, JSON.stringify(res.json));
    assert.equal(res.json.code, 'approval_required');
    assert.equal(s.count('channels'), channels, 'no channel made');
    assert.equal((await s.agent.post('/workspaces/' + s.ws + '/channels', { name: 'alone', public: false, userIds: [s.agentId] })).status, 201, 'alone, or naming only itself, it may');
  } finally {
    s.t.cleanup();
  }
});

test('under an invite policy an agent cannot start a new group conversation; a direct one or a reopened group is fine', async () => {
  const s = await setup();
  try {
    const url = '/workspaces/' + s.ws + '/conversations';
    const group = await s.agent.post(url, { userIds: [s.bob, s.carol], content: 'Hi both' });
    assert.equal(group.status, 201, 'control: no policy, it may');
    await s.gate();
    const conversations = s.count('conversations');
    const fresh = await s.agent.post(url, { userIds: [s.bob, s.carol], title: 'New group' });
    assert.equal(fresh.status, 409, JSON.stringify(fresh.json));
    assert.equal(fresh.json.code, 'approval_required');
    assert.equal(s.count('conversations'), conversations, 'no conversation made');
    assert.equal((await s.agent.post(url, { userIds: [s.bob, s.carol] })).status, 200, 'the existing group reopens: nobody new joins it');
    assert.equal((await s.agent.post(url, { userIds: [s.carol] })).status, 201, 'a direct conversation is not an invite');
  } finally {
    s.t.cleanup();
  }
});
