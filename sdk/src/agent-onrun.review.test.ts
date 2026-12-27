import assert from 'node:assert/strict';
import { test } from 'node:test';
import { one } from '../../server/src/db/db.ts';
import { makeTestApp } from '../../server/src/testing.ts';
import { comment, mention, newThread, world } from '../../server/src/routes/threads.testkit.ts';
import { Hidoki } from './index.ts';

// hidoki.agent.processInbox on a claim it loses and on a reply a policy holds.

const SCOPES = ['threads:read', 'threads:write', 'runs:write', 'inbox:read', 'users:read'];

async function setup() {
  const t = makeTestApp();
  const w = await world(t);
  const created = await w.admin.post(`/workspaces/${w.ws}/agents`, { name: 'Docs Bot', channelIds: [w.pub] });
  const agentId = created.json.agent.id as number;
  const key = await w.admin.post(`/agents/${agentId}/credentials`, { name: 'runtime', scopes: SCOPES });
  const client = (after?: (url: string) => Promise<void>) => new Hidoki({
    baseUrl: 'http://localhost:8080', token: key.json.token, sleep: () => new Promise((r) => setTimeout(r, 5)),
    fetch: (async (u: string, i?: RequestInit) => {
      const res = await t.app.request(u, i);
      await after?.(u);
      return res;
    }) as typeof fetch,
  });
  const thread = await newThread(w.bob, w.pub);
  await comment(w.bob, thread.id, { content: `${mention('Docs Bot', agentId)} please summarise` });
  for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));
  const runRow = () => one<{ id: number; status: string; generation: number }>(t.db, 'SELECT id, status, generation FROM runs WHERE agent_id = ?', agentId)!;
  const replies = () => (t.db.prepare('SELECT content FROM comments WHERE thread_id = ? AND creator = ? AND system_message IS NULL').all(thread.id, agentId) as { content: string }[]).map((r) => r.content);
  return { t, w, agentId, client, runRow, replies };
}

test('processInbox skips a run another worker claimed first, without failing it or stopping', async () => {
  const s = await setup();
  try {
    const other = s.client();
    let theirs: number | undefined;
    const loser = s.client(async (url) => {
      if (!url.endsWith('/agents/me/inbox') || theirs !== undefined) return;
      theirs = (await other.call('claimRun', { params: { id: s.runRow().id }, body: {} })).generation!;
    });
    let called = false;
    assert.equal(await loser.agent.processInbox(async () => { called = true; }), 0);
    assert.equal(called, false);
    assert.equal(s.runRow().status, 'working');
    assert.equal(s.runRow().generation, theirs, "the winner's claim is untouched");
  } finally {
    s.t.cleanup();
  }
});

test('a reply a policy holds leaves the run open until the person decides, then it finishes', async () => {
  const s = await setup();
  try {
    assert.equal((await s.w.admin.post(`/workspaces/${s.w.ws}/approval-policies`, { channelId: s.w.pub })).status, 201);
    const hidoki = s.client();
    const pass = hidoki.agent.processInbox(async (ctx) => void await ctx.reply('Held reply.'));
    let approval: { id: number; command_hash: string } | undefined;
    for (let i = 0; i < 200 && !approval; i++) {
      await new Promise((r) => setTimeout(r, 5));
      approval = one(s.t.db, "SELECT id, command_hash FROM approvals WHERE requested_by = ? AND status = 'pending'", s.agentId);
    }
    assert.ok(approval);
    assert.equal(s.runRow().status, 'awaiting_input');
    await s.w.admin.post(`/approvals/${approval.id}/decision`, { decision: 'approve', commandHash: approval.command_hash });
    assert.equal(await pass, 1);
    assert.deepEqual(s.replies(), ['Held reply.']);
    assert.equal(s.runRow().status, 'completed');
  } finally {
    s.t.cleanup();
  }
});
