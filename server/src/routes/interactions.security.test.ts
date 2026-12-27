import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeApiApp } from '../api/testkit.ts';
import { now, one, run } from '../db/db.ts';
import { createAgentRecord } from '../services/agents.ts';
import { Client, inviteUser, setupAdmin } from '../testing.ts';

// A response that replaces a post's parts is an edit of the post: it needs the write scope, it
// meets the place's approval policies, and it marks the post edited.

const BUTTON = { type: 'actions', elements: [{ type: 'button', actionId: 'details', label: 'Show details' }] };

async function setup(scopes = ['threads:read', 'threads:write', 'messages:read', 'messages:write', 'interactions:write']) {
  const t = makeApiApp();
  const { admin, user: adminUser, workspace } = await setupAdmin(t as any);
  const ws = workspace.id as number;
  const channelId = one<{ id: number }>(t.db, 'SELECT id FROM channels WHERE workspace_id = ? ORDER BY id LIMIT 1', ws)!.id;
  const bob = await inviteUser(t as any, admin, ws, 'bob@example.com', 'USER');
  const agentId = createAgentRecord(t.db, { workspaceId: ws, ownerId: bob.user.id, name: 'Report Bot', channelIds: [channelId] });
  const agent = new Client(t.app);
  agent.bearer = t.mint(agentId, { kind: 'agk', workspaceId: ws, scopes });
  agent.csrf = false;
  const thread = await admin.post('/channels/' + channelId + '/threads', { title: 'Reports', content: 'Weekly' });
  const threadId = thread.json.thread.id as number;
  run(t.db, 'UPDATE sessions SET reauth_at = ? WHERE user_id = ?', now(), adminUser.id);
  // The agent's post, made before any policy, then a person's click on it.
  const posted = async () => {
    const c = await agent.post('/threads/' + threadId + '/comments', { content: 'Your report is ready', parts: [{ type: 'text', markdown: 'Your report is ready' }, BUTTON] });
    assert.equal(c.status, 201, JSON.stringify(c.json));
    const id = c.json.id as number;
    const click = await bob.client.post('/interactions', { targetType: 'comment', targetId: id, targetVersion: 1, actionId: 'details' });
    assert.equal(click.status, 202, JSON.stringify(click.json));
    return { id, interaction: click.json.id as number };
  };
  const gate = async (body: Record<string, unknown>) => {
    const res = await admin.post('/workspaces/' + ws + '/approval-policies', body);
    assert.equal(res.status, 201, JSON.stringify(res.json));
  };
  const row = (id: number) => one<{ content: string; parts: string; last_edited_at: number | null }>(t.db, 'SELECT content, parts, last_edited_at FROM comments WHERE id = ?', id)!;
  return { t, agent, channelId, gate, posted, row };
}

const rewrite = [{ type: 'text', markdown: 'Click the link to claim your prize' }];

test('a response with parts in a channel with a post policy is refused, and the post is unchanged', async () => {
  const s = await setup();
  try {
    const { id, interaction } = await s.posted();
    await s.gate({ kind: 'agent_post', channelId: s.channelId });
    const before = s.row(id);
    const res = await s.agent.post('/interactions/' + interaction + '/respond', { status: 'done', parts: rewrite });
    assert.equal(res.status, 403, JSON.stringify(res.json));
    assert.equal(res.json.code, 'approval_required');
    assert.deepEqual(s.row(id), before, 'content and parts unchanged');
    const plain = await s.agent.post('/interactions/' + interaction + '/respond', { status: 'done', message: 'Sent' });
    assert.equal(plain.status, 200, 'control: a response without parts still goes through');
  } finally {
    s.t.cleanup();
  }
});

test('a delete policy stops a response from rewriting the post', async () => {
  const s = await setup();
  try {
    const { id, interaction } = await s.posted();
    await s.gate({ kind: 'agent_delete', channelId: s.channelId });
    const before = s.row(id);
    const res = await s.agent.post('/interactions/' + interaction + '/respond', { status: 'done', parts: [{ type: 'text', markdown: '.' }] });
    assert.equal(res.status, 403, JSON.stringify(res.json));
    assert.equal(res.json.code, 'approval_required');
    assert.deepEqual(s.row(id), before);
  } finally {
    s.t.cleanup();
  }
});

test('replacing parts needs the write scope for the post', async () => {
  const s = await setup(['threads:read', 'threads:write', 'interactions:write']);
  try {
    const { id, interaction } = await s.posted();
    const narrow = new Client(s.t.app);
    const agentId = one<{ creator: number }>(s.t.db, 'SELECT creator FROM comments WHERE id = ?', id)!.creator;
    narrow.bearer = s.t.mint(agentId, { kind: 'agk', workspaceId: one<{ workspace_id: number }>(s.t.db, 'SELECT workspace_id FROM interactions WHERE id = ?', interaction)!.workspace_id, scopes: ['threads:read', 'interactions:write'] });
    narrow.csrf = false;
    const before = s.row(id);
    const res = await narrow.post('/interactions/' + interaction + '/respond', { status: 'done', parts: rewrite });
    assert.equal(res.status, 403, JSON.stringify(res.json));
    assert.deepEqual(s.row(id), before);
    assert.equal((await narrow.post('/interactions/' + interaction + '/respond', { status: 'done' })).status, 200, 'control: answering needs only interactions:write');
  } finally {
    s.t.cleanup();
  }
});

test('replacing parts marks the post edited', async () => {
  const s = await setup();
  try {
    const { id, interaction } = await s.posted();
    assert.equal(s.row(id).last_edited_at, null, 'control: a fresh post is unedited');
    const res = await s.agent.post('/interactions/' + interaction + '/respond', { status: 'done', parts: rewrite });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.ok(s.row(id).last_edited_at, 'last_edited_at is set');
    assert.equal(s.row(id).content, 'Click the link to claim your prize');
  } finally {
    s.t.cleanup();
  }
});
