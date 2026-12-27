import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeApiApp } from '../api/testkit.ts';
import type { Credential } from '../auth/credentials.ts';
import { now, one, run } from '../db/db.ts';
import { createAgentRecord } from '../services/agents.ts';
import { gateFor } from '../services/approvals.ts';
import { Client, setupAdmin } from '../testing.ts';

async function setup() {
  const t = makeApiApp();
  const { admin, workspace } = await setupAdmin(t as any);
  const ws = workspace.id as number;
  const adminId = one<{ user_id: number }>(t.db, "SELECT user_id FROM workspace_users WHERE workspace_id = ? AND role = 'ADMIN'", ws)!.user_id;
  run(t.db, 'UPDATE sessions SET reauth_at = ? WHERE user_id = ?', now(), adminId);
  const general = one<{ id: number }>(t.db, 'SELECT id FROM channels WHERE workspace_id = ? ORDER BY id LIMIT 1', ws)!.id;
  const channel = async (name: string, isPublic = true) => {
    const r = await admin.post('/workspaces/' + ws + '/channels', { name, public: isPublic });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    return r.json.channel.id as number;
  };
  const other = await channel('other');
  const agentId = createAgentRecord(t.db, { workspaceId: ws, ownerId: adminId, name: 'Mover', channelIds: [general, other], visibility: 'member' });
  const agent = new Client(t.app);
  agent.bearer = t.mint(agentId, { kind: 'agk', workspaceId: ws, scopes: ['threads:read', 'threads:write', 'approvals:request'] });
  agent.csrf = false;
  const thread = async (c: Client, channelId: number, title: string) => {
    const r = await c.post('/channels/' + channelId + '/threads', { title, content: 'x' });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    return (r.json.thread ?? r.json).id as number;
  };
  const gate = async (body: Record<string, unknown>) => {
    const r = await admin.post('/workspaces/' + ws + '/approval-policies', body);
    assert.equal(r.status, 201, JSON.stringify(r.json));
    return r.json.id as number;
  };
  const approve = async (a: { id: number; commandHash: string }) => {
    const r = await admin.post('/approvals/' + a.id + '/decision', { decision: 'approve', commandHash: a.commandHash });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r.json;
  };
  const channelOf = (id: number) => one<{ channel_id: number }>(t.db, 'SELECT channel_id FROM threads WHERE id = ?', id)!.channel_id;
  return { t, admin, ws, general, other, channel, agentId, agent, thread, gate, approve, channelOf };
}

test("a bulk move's gate looks only at threads in the target workspace that the agent can see", async () => {
  const s = await setup();
  try {
    // A thread in a private channel the agent isn't in, whose channel has a policy.
    const hidden = await s.channel('hidden', false);
    const secret = await s.thread(s.admin, hidden, 'Secret');
    await s.gate({ kind: 'agent_post', channelId: hidden });
    // And one in another workspace, whose channel has a policy there.
    run(s.t.db, "INSERT INTO workspaces (id, name, creator, created_at) VALUES (900, 'Elsewhere', 1, 0)");
    run(s.t.db, "INSERT INTO channels (id, workspace_id, name, creator, created_at) VALUES (900, 900, 'theirs', 1, 0)");
    run(s.t.db, "INSERT INTO threads (id, workspace_id, channel_id, title, content, creator, posted_at, last_updated_at) VALUES (900, 900, 900, 'Theirs', 'x', 1, 0, 0)");
    run(s.t.db, "INSERT INTO approval_policies (workspace_id, kind, channel_id, created_at) VALUES (900, 'agent_post', 900, 0)");

    const credential = { userId: s.agentId } as Credential;
    const target = { type: 'channel', id: s.other, workspaceId: s.ws, channelId: s.other };
    const gate = (threadIds: number[]) => gateFor(s.t.db, credential, 'bulkMoveThreads', target, { params: null, body: { threadIds, channelId: s.other } });
    assert.equal(gate([900]), undefined, "another workspace's thread and policy don't count");
    assert.equal(gate([secret]), undefined, "a thread the agent can't see doesn't count");
    const own = await s.thread(s.agent, s.general, 'Mine');
    const policy = await s.gate({ kind: 'agent_post', channelId: s.general });
    assert.equal(gate([own, secret, 900])?.policy.id, policy, 'control: a visible gated source does');
    assert.deepEqual(gate([own, secret, 900])?.policyIds, [policy]);
  } finally {
    s.t.cleanup();
  }
});

test('an approved bulk move refuses to run if a thread moved or the policies it was gated by changed', async () => {
  const s = await setup();
  try {
    const third = await s.channel('third');
    const a = await s.thread(s.agent, s.general, 'A');
    const b = await s.thread(s.agent, s.general, 'B');
    const move = await s.gate({ kind: 'agent_move' });

    const held = await s.agent.post('/threads/bulk-move', { threadIds: [a, b], channelId: s.other });
    assert.equal(held.status, 202, JSON.stringify(held.json));
    assert.deepEqual(held.json.command.sources, { [a]: s.general, [b]: s.general }, 'each thread records where it was');
    assert.deepEqual(held.json.command.policyIds, [move]);
    assert.equal((await s.admin.post('/threads/' + b + '/move', { channelId: third })).status, 200);
    const moved = await s.approve(held.json);
    assert.equal(moved.status, 'failed', JSON.stringify(moved));
    assert.match(JSON.stringify(moved.result), /thread_moved/);
    assert.deepEqual([s.channelOf(a), s.channelOf(b)], [s.general, third], 'nothing moved');

    const again = await s.agent.post('/threads/bulk-move', { threadIds: [a], channelId: s.other });
    assert.equal(again.status, 202, JSON.stringify(again.json));
    await s.gate({ kind: 'agent_post', channelId: s.general });
    const changed = await s.approve(again.json);
    assert.equal(changed.status, 'failed', JSON.stringify(changed));
    assert.match(JSON.stringify(changed.result), /policy_changed/);
    assert.equal(s.channelOf(a), s.general, 'nothing moved');

    const control = await s.agent.post('/threads/bulk-move', { threadIds: [a], channelId: s.other });
    assert.equal(control.status, 202);
    assert.equal((await s.approve(control.json)).status, 'executed', 'control: an unchanged batch runs');
    assert.equal(s.channelOf(a), s.other);
  } finally {
    s.t.cleanup();
  }
});
