import assert from 'node:assert/strict';
import { test } from 'node:test';
import { all, now, one, run } from '../db/db.ts';
import { useIntegrationTransport, type OutboundRequest } from '../integrations/http.ts';
import { DS_ID, PAGE_ID, fakeModel, integrationWorld, toolCall } from '../integrations/integrations.testkit.ts';
import { createAgentRecord } from '../services/agents.ts';
import { getApproval, sweepApprovals } from '../services/approvals.ts';
import { Client } from '../testing.ts';

// What happens to a GitHub or Notion call between the request and the write that records it: a
// slow approved run isn't run twice, an approval is pinned to the thread's channel and Notion
// destination, only a person's call spends the butler's model, and a policy added while GitHub
// answers doesn't hold a call that already went out.

async function world(config: Record<string, unknown> = {}) {
  const w = await integrationWorld(config);
  assert.equal((await w.connect('github')).status, 200);
  assert.equal((await w.connect('notion')).status, 200);
  assert.equal((await w.admin.put(`/channels/${w.dev}/notion-destination`, { kind: 'page', id: PAGE_ID })).status, 200);
  const other = (await w.admin.post(`/workspaces/${w.ws}/channels`, { name: 'other', userIds: [w.bobId] })).json.channel.id as number;
  const agentId = createAgentRecord(w.t.db, { workspaceId: w.ws, ownerId: w.bobId, name: 'Triage Bot', channelIds: [w.dev, other], visibility: 'member' });
  const agent = new Client(w.t.app);
  agent.bearer = w.t.mint(agentId, { kind: 'agk', workspaceId: w.ws, scopes: ['threads:read', 'threads:write', 'approvals:request'] });
  agent.csrf = false;
  const gate = () => w.admin.post(`/workspaces/${w.ws}/approval-policies`, { channelId: w.dev });
  const approve = (res: { json: any }) => {
    run(w.t.db, 'UPDATE sessions SET reauth_at = ? WHERE user_id = ?', now(), w.adminId);
    return w.admin.post(`/approvals/${res.json.id}/decision`, { decision: 'approve', commandHash: res.json.commandHash });
  };
  return { w, agent, other, gate, approve };
}

// A transport whose writes wait until released; reads answer like the fakes.
function heldWrites(w: Awaited<ReturnType<typeof integrationWorld>>) {
  const writes: OutboundRequest[] = [];
  let release!: () => void;
  const open = new Promise<void>((r) => (release = r));
  useIntegrationTransport(w.t.deps, async (req) => {
    const path = new URL(req.url).pathname;
    if (req.method === 'GET' && path === '/user/repos') return { status: 200, json: [{ full_name: 'acme/web', private: true, archived: false, has_issues: true }] };
    if (req.method !== 'POST') return { status: 404, json: {} };
    const n = writes.push(req);
    await open;
    if (path === '/v1/pages') return { status: 200, json: { id: `0000000${n}-0000-0000-0000-000000000000`, url: `https://www.notion.so/p${n}` } };
    return { status: 201, json: { number: 100 + n, html_url: `https://github.com/acme/web/issues/${100 + n}`, state: 'open', title: 'Held' } };
  });
  const until = async (n: number) => {
    for (let i = 0; i < 100 && writes.length < n; i++) await new Promise((r) => setTimeout(r, 10));
  };
  return { writes, release, until };
}

const count = (w: { t: { db: any } }, table: string) => one<{ n: number }>(w.t.db, `SELECT count(*) AS n FROM ${table}`)!.n;

test('an approved Notion save still running past a minute is not run again by the sweep', async () => {
  const { w, agent, gate, approve } = await world();
  try {
    assert.equal((await gate()).status, 201);
    const res = await agent.post(`/threads/${w.thread.id}/notion`);
    assert.equal(res.status, 202, JSON.stringify(res.json));
    const held = heldWrites(w);
    const decision = approve(res);
    await held.until(1);
    assert.equal(held.writes.length, 1);
    assert.equal(getApproval(w.t.db, res.json.id)!.status, 'executing');
    assert.ok(getApproval(w.t.db, res.json.id)!.outside_at != null, 'the run says it reached Notion');
    run(w.t.db, 'UPDATE approvals SET executing_at = executing_at - 61, outside_at = outside_at - 61 WHERE id = ?', res.json.id);
    await sweepApprovals(w.t.deps);
    assert.equal((await w.admin.get(`/approvals/${res.json.id}`)).json.status, 'executing', 'reading it leaves it running');
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(held.writes.length, 1, 'no second page');
    held.release();
    await decision;
    assert.equal(getApproval(w.t.db, res.json.id)!.status, 'executed');
    assert.equal(count(w, 'thread_notion_pages'), 1);
  } finally {
    w.t.cleanup();
  }
});

test('an approved GitHub issue lost after its call to GitHub is marked failed, not filed again', async () => {
  const { w, agent, gate, approve } = await world();
  try {
    assert.equal((await gate()).status, 201);
    const res = await agent.post(`/threads/${w.thread.id}/github-issues`, { repo: 'acme/web', title: 'Held' });
    assert.equal(res.status, 202, JSON.stringify(res.json));
    const held = heldWrites(w);
    const decision = approve(res);
    await held.until(1);
    // As after a restart: the run is long gone, the row still says executing.
    run(w.t.db, 'UPDATE approvals SET executing_at = executing_at - 601, outside_at = outside_at - 601 WHERE id = ?', res.json.id);
    await sweepApprovals(w.t.deps);
    const failed = getApproval(w.t.db, res.json.id)!;
    assert.equal(failed.status, 'failed');
    assert.equal(JSON.parse(failed.result!).problem.code, 'outcome_unknown');
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(held.writes.length, 1, 'not filed again');
    held.release();
    await decision;
  } finally {
    w.t.cleanup();
  }
});

test('a Notion save approved after its thread moved, or its destination changed, does not run', async () => {
  const { w, agent, other, gate, approve } = await world();
  try {
    assert.equal((await w.admin.put(`/channels/${other}/notion-destination`, { kind: 'data_source', id: DS_ID })).status, 200);
    assert.equal((await gate()).status, 201);
    const moved = await agent.post(`/threads/${w.thread.id}/notion`);
    assert.equal(moved.status, 202, JSON.stringify(moved.json));
    assert.deepEqual([moved.json.command.from, moved.json.command.destination], [{ channelId: w.dev }, PAGE_ID]);
    assert.ok((await w.admin.post(`/threads/${w.thread.id}/move`, { channelId: other })).status < 300);
    await approve(moved);
    const a = getApproval(w.t.db, moved.json.id)!;
    assert.equal(a.status, 'failed');
    assert.equal(JSON.parse(a.result!).problem.code, 'thread_moved');
    assert.ok((await w.admin.post(`/threads/${w.thread.id}/move`, { channelId: w.dev })).status < 300);

    const changed = await agent.post(`/threads/${w.thread.id}/notion`);
    assert.equal(changed.status, 202, JSON.stringify(changed.json));
    assert.equal((await w.admin.put(`/channels/${w.dev}/notion-destination`, { kind: 'data_source', id: DS_ID })).status, 200);
    await approve(changed);
    const b = getApproval(w.t.db, changed.json.id)!;
    assert.equal(b.status, 'failed');
    assert.equal(JSON.parse(b.result!).problem.code, 'destination_changed');
    assert.equal(w.fake.pages.length, 0, 'no page anywhere');
  } finally {
    w.t.cleanup();
  }
});

test('a GitHub issue approved after its thread moved does not get filed', async () => {
  const { w, agent, other, gate, approve } = await world();
  try {
    assert.equal((await gate()).status, 201);
    const res = await agent.post(`/threads/${w.thread.id}/github-issues`, { repo: 'acme/web', title: 'Held' });
    assert.equal(res.status, 202, JSON.stringify(res.json));
    assert.deepEqual(res.json.command.from, { channelId: w.dev });
    assert.ok((await w.admin.post(`/threads/${w.thread.id}/move`, { channelId: other })).status < 300);
    await approve(res);
    const a = getApproval(w.t.db, res.json.id)!;
    assert.equal(a.status, 'failed');
    assert.equal(JSON.parse(a.result!).problem.code, 'thread_moved');
    assert.equal(w.fake.calls.filter((c) => c.method === 'POST').length, 0);
  } finally {
    w.t.cleanup();
  }
});

test("an agent's drafts are the text as written and spend none of the butler's asks; a person's use the model", async () => {
  const { w, agent } = await world({ anthropicApiKey: 'test-key' });
  try {
    const seen = fakeModel(w.t.deps, [toolCall('write_notes', { title: 'Model notes', summary: 'S.', decisions: [], followUps: [] })]);
    const draft = await agent.post(`/threads/${w.thread.id}/github-issues/draft`, {});
    assert.equal(draft.status, 200, JSON.stringify(draft.json));
    assert.equal(draft.json.drafted, 'text');
    const saved = await agent.post(`/threads/${w.thread.id}/notion`);
    assert.equal(saved.status, 201, JSON.stringify(saved.json));
    assert.equal(saved.json.drafted, 'text');
    assert.equal(seen.length, 0, 'the model was never asked');
    assert.deepEqual(all(w.t.db, 'SELECT * FROM butler_ask_counts'), []);

    const mine = await w.bob.post(`/threads/${w.thread.id}/notion`);
    assert.equal(mine.status, 201, JSON.stringify(mine.json));
    assert.deepEqual([mine.json.drafted, mine.json.title], ['model', 'Model notes'], 'control: a person still gets the model');
    assert.equal(seen.length, 1);
  } finally {
    w.t.cleanup();
  }
});

test('a policy added while GitHub answers refuses the record, and holds nothing that would file the issue again', async () => {
  const { w, agent, gate } = await world();
  try {
    const held = heldWrites(w);
    const pending = agent.post(`/threads/${w.thread.id}/github-issues`, { repo: 'acme/web', title: 'In flight' });
    await held.until(1);
    assert.equal((await gate()).status, 201);
    held.release();
    const res = await pending;
    assert.equal(res.status, 403, JSON.stringify(res.json));
    assert.equal(res.json.code, 'approval_required');
    assert.equal(count(w, 'approvals'), 0, 'no approval was held');
    assert.equal(held.writes.length, 1);
  } finally {
    w.t.cleanup();
  }
});
