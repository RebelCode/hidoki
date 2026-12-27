import assert from 'node:assert/strict';
import { test } from 'node:test';
import { now, one, run } from '../db/db.ts';
import { createAgentRecord } from '../services/agents.ts';
import { Client } from '../testing.ts';
import { PAGE_ID, integrationWorld } from '../integrations/integrations.testkit.ts';

// A call an approval policy gates is held before anything goes to GitHub or Notion: the approval
// is stored, nothing is sent, and the issue or page is made only when someone approves it.

async function gatedAgent() {
  const w = await integrationWorld();
  assert.equal((await w.connect('github')).status, 200);
  assert.equal((await w.connect('notion')).status, 200);
  assert.equal((await w.admin.put(`/channels/${w.dev}/notion-destination`, { kind: 'page', id: PAGE_ID })).status, 200);
  const agentId = createAgentRecord(w.t.db, { workspaceId: w.ws, ownerId: w.bobId, name: 'Triage Bot', channelIds: [w.dev], visibility: 'member' });
  const agent = new Client(w.t.app);
  agent.bearer = w.t.mint(agentId, { kind: 'agk', workspaceId: w.ws, scopes: ['threads:read', 'threads:write', 'approvals:request'] });
  agent.csrf = false;
  const outbound = () => w.fake.calls.filter((c) => c.method === 'POST' || (c.method === 'GET' && c.pathname !== '/user' && c.pathname !== '/v1/users/me')).length;
  return { w, agent, outbound };
}

test('a gated agent asking for a GitHub issue gets a held approval and nothing reaches GitHub until it is approved', async () => {
  const { w, agent, outbound } = await gatedAgent();
  try {
    const control = await agent.post(`/threads/${w.thread.id}/github-issues`, { repo: 'acme/web', title: 'Before the gate' });
    assert.equal(control.status, 201, 'control: with no policy the agent files the issue');
    assert.equal((await w.admin.post(`/workspaces/${w.ws}/approval-policies`, { channelId: w.dev })).status, 201);
    w.fake.calls.length = 0;
    const res = await agent.post(`/threads/${w.thread.id}/github-issues`, { repo: 'acme/web', title: 'Held' });
    assert.equal(res.status, 202, JSON.stringify(res.json));
    assert.equal(res.json.object, 'approval');
    assert.equal(res.json.command.operationId, 'createThreadGithubIssue');
    assert.equal(w.fake.calls.length, 0, 'no call of any kind went to GitHub');
    assert.equal(one<{ n: number }>(w.t.db, 'SELECT count(*) AS n FROM github_issue_links')!.n, 1);

    run(w.t.db, 'UPDATE sessions SET reauth_at = ? WHERE user_id = ?', now(), w.adminId);
    const ok = await w.admin.post(`/approvals/${res.json.id}/decision`, { decision: 'approve', commandHash: res.json.commandHash });
    assert.ok(ok.status < 300, JSON.stringify(ok.json));
    const done = await w.admin.get(`/approvals/${res.json.id}`);
    assert.equal(done.json.status, 'executed', JSON.stringify(done.json));
    assert.equal(outbound(), 1, 'approving files it once');
    assert.equal(one<{ n: number }>(w.t.db, 'SELECT count(*) AS n FROM github_issue_links')!.n, 2);
  } finally {
    w.t.cleanup();
  }
});

test('a gated agent saving to Notion gets a held approval and no page is written', async () => {
  const { w, agent } = await gatedAgent();
  try {
    assert.equal((await w.admin.post(`/workspaces/${w.ws}/approval-policies`, { channelId: w.dev })).status, 201);
    w.fake.calls.length = 0;
    const res = await agent.post(`/threads/${w.thread.id}/notion`);
    assert.equal(res.status, 202, JSON.stringify(res.json));
    assert.equal(res.json.command.operationId, 'saveThreadToNotion');
    assert.equal(w.fake.calls.length, 0, 'no call of any kind went to Notion');
    assert.equal(w.fake.pages.length, 0);
    assert.equal(one(w.t.db, 'SELECT 1 FROM thread_notion_pages'), undefined);
  } finally {
    w.t.cleanup();
  }
});
