import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeApiApp } from '../api/testkit.ts';
import { all, now, one, run } from '../db/db.ts';
import { createAgentRecord } from '../services/agents.ts';
import { periodOf } from '../services/budgets.ts';
import { Client, setupAdmin } from '../testing.ts';

// A bulk call spends what its single calls would: one unit per costPer.items of the validated
// (deduplicated, schema-capped) list, the same arithmetic the rate limiter uses.
test('a bulk call is charged to the budget per item, by the validated count, and a batch that would cross the ceiling writes nothing', async () => {
  const t = makeApiApp();
  try {
    const { admin, workspace } = await setupAdmin(t as any);
    const ws = workspace.id as number;
    const channelId = one<{ id: number }>(t.db, 'SELECT id FROM channels WHERE workspace_id = ? ORDER BY id LIMIT 1', ws)!.id;
    const agentId = createAgentRecord(t.db, { workspaceId: ws, ownerId: one<{ user_id: number }>(t.db, "SELECT user_id FROM workspace_users WHERE workspace_id = ? AND role = 'ADMIN'", ws)!.user_id, name: 'Bulk Bot', channelIds: [channelId] });
    const agent = new Client(t.app);
    agent.bearer = t.mint(agentId, { kind: 'agk', workspaceId: ws, scopes: ['threads:read', 'inbox:write'] });
    agent.csrf = false;
    const ids: number[] = [];
    for (let i = 0; i < 12; i++) {
      const r = await admin.post('/channels/' + channelId + '/threads', { title: 'T' + i, content: 'x' });
      ids.push(r.json.thread.id as number);
    }
    assert.equal(ids.length, 12);
    const set = await admin.req('PATCH', '/agents/' + agentId, { budget: { daily: { units: 3 } } });
    assert.equal(set.status, 200, JSON.stringify(set.json));
    const units = () => one<{ units: number }>(t.db, 'SELECT units FROM budget_usage WHERE subject = ? AND period = ?', 'agent:' + agentId, periodOf('day').key)?.units ?? 0;
    const starred = () => all<{ thread_id: number }>(t.db, 'SELECT thread_id FROM thread_user_state WHERE user_id = ? AND starred = 1', agentId).length;

    const twelve = await agent.post('/workspaces/' + ws + '/inbox/bulk', { threadIds: ids, action: 'star' });
    assert.equal(twelve.status, 200, JSON.stringify(twelve.json));
    assert.equal(units(), 2, '12 threads at 10 per unit cost 2 units, not the fixed 1');
    assert.equal(starred(), 12);

    // 20 entries, one thread: the rate limiter counts the raw list, the budget the validated one.
    const repeated = await agent.post('/workspaces/' + ws + '/inbox/bulk', { threadIds: Array(20).fill(ids[0]), action: 'unstar' });
    assert.equal(repeated.status, 200, JSON.stringify(repeated.json));
    assert.equal(units(), 3, 'a deduplicated batch of one costs one unit');

    const over = await agent.post('/workspaces/' + ws + '/inbox/bulk', { threadIds: ids, action: 'unstar' });
    assert.equal(over.status, 429, JSON.stringify(over.json));
    assert.equal(over.json.code, 'budget_exhausted');
    assert.equal(units(), 3, 'the refused batch charged nothing');
    assert.equal(starred(), 11, 'the refused batch wrote nothing');
  } finally {
    t.cleanup();
  }
});

test('an approved bulk move is charged per thread when it runs', async () => {
  const t = makeApiApp();
  try {
    const { admin, workspace } = await setupAdmin(t as any);
    const ws = workspace.id as number;
    const adminId = one<{ user_id: number }>(t.db, "SELECT user_id FROM workspace_users WHERE workspace_id = ? AND role = 'ADMIN'", ws)!.user_id;
    run(t.db, 'UPDATE sessions SET reauth_at = ? WHERE user_id = ?', now(), adminId);
    const channelId = one<{ id: number }>(t.db, 'SELECT id FROM channels WHERE workspace_id = ? ORDER BY id LIMIT 1', ws)!.id;
    const other = await admin.post('/workspaces/' + ws + '/channels', { name: 'other', public: true });
    assert.equal(other.status, 201, JSON.stringify(other.json));
    const otherId = other.json.channel.id as number;
    const agentId = createAgentRecord(t.db, { workspaceId: ws, ownerId: adminId, name: 'Mover', channelIds: [channelId, otherId], visibility: 'member' });
    const agent = new Client(t.app);
    agent.bearer = t.mint(agentId, { kind: 'agk', workspaceId: ws, scopes: ['threads:read', 'threads:write', 'approvals:request'] });
    agent.csrf = false;
    const ids: number[] = [];
    for (let i = 0; i < 3; i++) {
      const r = await agent.post('/channels/' + channelId + '/threads', { title: 'M' + i, content: 'x' });
      assert.equal(r.status, 201, JSON.stringify(r.json));
      ids.push((r.json.thread ?? r.json).id as number);
    }
    const units = () => one<{ units: number }>(t.db, 'SELECT units FROM budget_usage WHERE subject = ? AND period = ?', 'agent:' + agentId, periodOf('day').key)?.units ?? 0;
    assert.equal(units(), 3, 'three posts, one unit each');
    assert.equal((await admin.post('/workspaces/' + ws + '/approval-policies', { kind: 'agent_move' })).status, 201);

    const held = await agent.post('/threads/bulk-move', { threadIds: ids, channelId: otherId });
    assert.equal(held.status, 202, JSON.stringify(held.json));
    assert.equal(units(), 4, 'asking costs the fixed unit; the move is charged when it runs');
    const decided = await admin.post('/approvals/' + held.json.id + '/decision', { decision: 'approve', commandHash: held.json.commandHash });
    assert.equal(decided.status, 200, JSON.stringify(decided.json));
    assert.equal(decided.json.status, 'executed', JSON.stringify(decided.json));
    assert.equal(units(), 7, 'the batch of three cost three units when it ran');
  } finally {
    t.cleanup();
  }
});
