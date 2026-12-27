import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeApiApp } from '../api/testkit.ts';
import { one } from '../db/db.ts';
import { createAgentRecord } from '../services/agents.ts';
import { Client, inviteUser, setupAdmin } from '../testing.ts';

// The workspace's agent budget and spend are for admins and the people who own agents.

test('only admins and agent owners read the workspace budget', async () => {
  const t = makeApiApp();
  try {
    const { admin, workspace } = await setupAdmin(t as any);
    const ws = workspace.id as number;
    const channelId = one<{ id: number }>(t.db, 'SELECT id FROM channels WHERE workspace_id = ? ORDER BY id LIMIT 1', ws)!.id;
    const owner = await inviteUser(t as any, admin, ws, 'owner@example.com', 'USER');
    const member = await inviteUser(t as any, admin, ws, 'member@example.com', 'USER');
    const guest = await inviteUser(t as any, admin, ws, 'guest@example.com', 'GUEST');
    const agentId = createAgentRecord(t.db, { workspaceId: ws, ownerId: owner.user.id, name: 'Spend Bot', channelIds: [channelId] });
    const agent = new Client(t.app);
    agent.bearer = t.mint(agentId, { kind: 'agk', workspaceId: ws, scopes: ['workspace:read'] });
    agent.csrf = false;
    const url = '/workspaces/' + ws + '/budget';
    assert.equal((await admin.get(url)).status, 200, 'an admin');
    assert.equal((await owner.client.get(url)).status, 200, 'an agent owner');
    for (const [who, c] of [['a member', member.client], ['a guest', guest.client], ['an agent', agent]] as const) {
      const res = await c.get(url);
      assert.equal(res.status, 403, who + ' ' + JSON.stringify(res.json));
      assert.equal(res.json.usage, undefined, who + ' sees no spend');
    }
  } finally {
    t.cleanup();
  }
});
