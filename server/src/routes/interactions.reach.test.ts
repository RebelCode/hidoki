import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeApiApp } from '../api/testkit.ts';
import { all, run } from '../db/db.ts';
import { createAgentRecord } from '../services/agents.ts';
import { Client, inviteUser, setupAdmin } from '../testing.ts';

// An agent that lost access to a place doesn't hear about clicks on its old posts there.

test('a click on the post of an agent that can no longer see it is refused and not delivered', async () => {
  const t = makeApiApp();
  try {
    const { admin, workspace } = await setupAdmin(t as any);
    const ws = workspace.id as number;
    const bob = await inviteUser(t as any, admin, ws, 'bob@example.com', 'USER');
    const channelId = (await admin.post('/workspaces/' + ws + '/channels', { name: 'private', public: false, userIds: [bob.user.id] })).json.channel.id as number;
    const agentId = createAgentRecord(t.db, { workspaceId: ws, ownerId: bob.user.id, name: 'Deploy Bot', channelIds: [channelId] });
    const agent = new Client(t.app);
    agent.bearer = t.mint(agentId, { kind: 'agk', workspaceId: ws, scopes: ['threads:read', 'threads:write', 'interactions:write'] });
    agent.csrf = false;
    const thread = (await admin.post('/channels/' + channelId + '/threads', { title: 'Deploys', content: 'Friday' })).json.thread.id as number;
    const parts = [{ type: 'actions', elements: [{ type: 'button', actionId: 'go', label: 'Go' }] }];
    const post = await agent.post('/threads/' + thread + '/comments', { content: 'Ready?', parts });
    assert.equal(post.status, 201, JSON.stringify(post.json));
    const click = () => bob.client.post('/interactions', { targetType: 'comment', targetId: post.json.id, targetVersion: 1, actionId: 'go' });
    assert.equal((await click()).status, 202, 'control: while the agent is in the channel the click goes through');

    run(t.db, 'DELETE FROM channel_members WHERE channel_id = ? AND user_id = ?', channelId, agentId);
    const delivered = () => all(t.db, "SELECT seq FROM events WHERE type = 'interaction.created'").length;
    const before = delivered();
    const refused = await click();
    assert.equal(refused.status, 409, JSON.stringify(refused.json));
    assert.equal(refused.json.code, 'stale_interaction');
    assert.equal(delivered(), before, 'the agent hears nothing');
  } finally {
    t.cleanup();
  }
});
