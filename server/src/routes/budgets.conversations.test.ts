import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeApiApp } from '../api/testkit.ts';
import { one } from '../db/db.ts';
import { createAgentRecord } from '../services/agents.ts';
import { periodOf } from '../services/budgets.ts';
import { Client, inviteUser, setupAdmin } from '../testing.ts';

// Starting a conversation with a message is a post, so it spends the agent's post budget.

test('createConversation with content or attachments is charged as a post; without a body it is not', async () => {
  const t = makeApiApp();
  try {
    const { admin, workspace } = await setupAdmin(t as any);
    const ws = workspace.id as number;
    const channelId = one<{ id: number }>(t.db, 'SELECT id FROM channels WHERE workspace_id = ? ORDER BY id LIMIT 1', ws)!.id;
    const bob = await inviteUser(t as any, admin, ws, 'bob@example.com', 'USER');
    const carol = await inviteUser(t as any, admin, ws, 'carol@example.com', 'USER');
    const id = createAgentRecord(t.db, { workspaceId: ws, ownerId: bob.user.id, name: 'Chatty Bot', channelIds: [channelId], visibility: 'member' });
    const agent = new Client(t.app);
    agent.bearer = t.mint(id, { kind: 'agk', workspaceId: ws, scopes: ['messages:read', 'messages:write', 'users:read'] });
    agent.csrf = false;
    assert.equal((await bob.client.req('PATCH', '/agents/' + id, { budget: { daily: { posts: 2 } } })).status, 200);
    const posts = () => one<{ posts: number }>(t.db, 'SELECT posts FROM budget_usage WHERE subject = ? AND period = ?', 'agent:' + id, periodOf('day').key)?.posts ?? 0;
    const start = (userIds: number[], content?: string) => agent.post('/workspaces/' + ws + '/conversations', { userIds, ...(content ? { content } : {}) });

    const empty = await start([carol.user.id]);
    assert.ok(empty.status === 201 || empty.status === 200, JSON.stringify(empty.json));
    assert.equal(posts(), 0, 'control: no message, no post charged');
    assert.equal((await start([bob.user.id], 'Hello')).status, 201);
    assert.equal(posts(), 1, 'a message is a post');
    assert.equal((await start([bob.user.id], 'Again')).status, 200, 'the same conversation reopens and takes the message');
    assert.equal(posts(), 2);
    const before = one<{ n: number }>(t.db, 'SELECT count(*) AS n FROM conversation_messages')!.n;
    const refused = await start([bob.user.id], 'One more');
    assert.equal(refused.status, 429, JSON.stringify(refused.json));
    assert.equal(refused.json.code, 'budget_exhausted');
    assert.equal(one<{ n: number }>(t.db, 'SELECT count(*) AS n FROM conversation_messages')!.n, before, 'nothing written');
    assert.ok([200, 201].includes((await start([carol.user.id])).status), 'opening a conversation without a message still works');
  } finally {
    t.cleanup();
  }
});
