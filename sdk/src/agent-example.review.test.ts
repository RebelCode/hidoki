import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Hidoki } from '@hidoki/sdk';
import { all, now, one, run } from '../../server/src/db/db.ts';
import { makeTestApp } from '../../server/src/testing.ts';
import { comment, mention, newThread, world } from '../../server/src/routes/threads.testkit.ts';
import { answerRuns } from '../../docs/api/examples/agent.ts';

// The agent example in docs/api/agents.md, on the paths that used to post twice or leave a run open.

const SCOPES = ['threads:read', 'threads:write', 'messages:read', 'messages:write', 'runs:write', 'inbox:read', 'users:read'];

async function setup() {
  const t = makeTestApp();
  const w = await world(t);
  const created = await w.admin.post(`/workspaces/${w.ws}/agents`, { name: 'Docs Bot', channelIds: [w.pub] });
  const agentId = created.json.agent.id as number;
  const key = await w.admin.post(`/agents/${agentId}/credentials`, { name: 'runtime', scopes: SCOPES });
  const client = (onFetch?: (url: string) => Promise<void>, before?: (url: string) => void) => new Hidoki({
    baseUrl: 'http://localhost:8080', token: key.json.token, sleep: () => new Promise((r) => setTimeout(r, 5)),
    fetch: (async (u: string, i?: RequestInit) => {
      before?.(u);
      const res = await t.app.request(u, i);
      await onFetch?.(u);
      return res;
    }) as typeof fetch,
  });
  const thread = await newThread(w.bob, w.pub);
  await comment(w.bob, thread.id, { content: `${mention('Docs Bot', agentId)} please summarise` });
  for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));
  const replies = () => all<{ content: string }>(t.db, 'SELECT content FROM comments WHERE thread_id = ? AND creator = ? AND system_message IS NULL', thread.id, agentId).map((r) => r.content);
  const runRow = () => one<{ id: number; status: string; generation: number; status_text: string }>(t.db, 'SELECT id, status, generation, status_text FROM runs WHERE agent_id = ?', agentId)!;
  return { t, w, agentId, client, thread, replies, runRow };
}

test('a reply a policy holds waits for the person, then the run is claimed again and finished', async () => {
  const s = await setup();
  try {
    const policy = await s.w.admin.post(`/workspaces/${s.w.ws}/approval-policies`, { channelId: s.w.pub });
    assert.equal(policy.status, 201, JSON.stringify(policy.json));
    const pass = answerRuns(s.client(), async () => 'Held reply.');
    let approval: { id: number; command_hash: string } | undefined;
    for (let i = 0; i < 200 && !approval; i++) {
      await new Promise((r) => setTimeout(r, 5));
      approval = one(s.t.db, "SELECT id, command_hash FROM approvals WHERE requested_by = ? AND status = 'pending'", s.agentId);
    }
    assert.ok(approval, 'the reply became an approval');
    assert.equal(s.runRow().status, 'awaiting_input', 'the run waits, unfinished');
    assert.deepEqual(s.replies(), []);
    const decided = await s.w.admin.post(`/approvals/${approval.id}/decision`, { decision: 'approve', commandHash: approval.command_hash });
    assert.equal(decided.json.status, 'executed', JSON.stringify(decided.json));
    await pass;
    assert.deepEqual(s.replies(), ['Held reply.']);
    assert.equal(s.runRow().status, 'completed');
    assert.equal(s.runRow().generation, 2, 'finished under the second claim');
  } finally {
    s.t.cleanup();
  }
});

test('a denied reply finishes the run as failed and posts nothing', async () => {
  const s = await setup();
  try {
    await s.w.admin.post(`/workspaces/${s.w.ws}/approval-policies`, { channelId: s.w.pub });
    const pass = answerRuns(s.client(), async () => 'Not this.');
    let approval: { id: number; command_hash: string } | undefined;
    for (let i = 0; i < 200 && !approval; i++) {
      await new Promise((r) => setTimeout(r, 5));
      approval = one(s.t.db, "SELECT id, command_hash FROM approvals WHERE requested_by = ? AND status = 'pending'", s.agentId);
    }
    assert.ok(approval);
    await s.w.admin.post(`/approvals/${approval.id}/decision`, { decision: 'deny', commandHash: approval.command_hash });
    await pass;
    assert.deepEqual(s.replies(), []);
    assert.equal(s.runRow().status, 'failed');
    assert.equal(s.runRow().status_text, 'Reply denied');
  } finally {
    s.t.cleanup();
  }
});

test('a caller that loses the claim to another worker skips the run: no reply, no finish', async () => {
  const s = await setup();
  try {
    const other = s.client();
    let theirs: number | undefined;
    const loser = s.client(async (url) => {
      if (!url.endsWith('/agents/me/inbox') || theirs !== undefined) return;
      theirs = (await other.call('claimRun', { params: { id: s.runRow().id }, body: {} })).generation!;
    });
    await answerRuns(loser, async () => 'Should not post.');
    assert.deepEqual(s.replies(), []);
    assert.equal(s.runRow().status, 'working', "the winner's run is untouched");
    assert.equal(s.runRow().generation, theirs);
    await other.call('finishRun', { params: { id: s.runRow().id }, body: { generation: theirs!, status: 'completed' } });
    assert.equal(s.runRow().status, 'completed', 'control: the winner still finishes it');
  } finally {
    s.t.cleanup();
  }
});

test('a run claimed again after its worker died mid-run gets no second reply', async () => {
  const s = await setup();
  try {
    // The first worker posts its reply and dies before it can finish the run; the lease lapses.
    const dying = s.client(undefined, (url) => {
      if (url.includes('/finish')) throw new Error('worker killed');
    });
    await assert.rejects(answerRuns(dying, async () => 'First answer.'));
    assert.deepEqual(s.replies(), ['First answer.']);
    assert.equal(s.runRow().status, 'working');
    run(s.t.db, 'UPDATE runs SET lease_until = ? WHERE id = ?', now() - 1, s.runRow().id);
    await answerRuns(s.client(), async () => 'Second answer.');
    assert.deepEqual(s.replies(), ['First answer.'], 'one reply');
    assert.equal(s.runRow().status, 'completed');
  } finally {
    s.t.cleanup();
  }
});
