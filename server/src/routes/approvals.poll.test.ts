import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeApiApp } from '../api/testkit.ts';
import { now, one, run } from '../db/db.ts';
import { createAgentRecord } from '../services/agents.ts';
import { Client } from '../testing.ts';
import { world } from './threads.testkit.ts';

test("approving an agent's scheduled poll shows the poll, posts it whole, and refuses it once the poll changed", async () => {
  const t = makeApiApp();
  try {
    const w = await world(t as any);
    const agentId = createAgentRecord(t.db, { workspaceId: w.ws, ownerId: w.ids.bob, name: 'Ops Bot', channelIds: [w.pub], visibility: 'member' });
    const agent = new Client(t.app);
    agent.bearer = t.mint(agentId, { kind: 'agk', workspaceId: w.ws, scopes: ['threads:read', 'threads:write', 'approvals:request'] });
    agent.csrf = false;
    run(t.db, 'UPDATE sessions SET reauth_at = ? WHERE user_id = ?', now(), w.ids.admin);
    const poll = { question: 'Which day?', options: ['Tuesday', 'Friday'] };
    const schedule = async () => {
      const r = await agent.post(`/workspaces/${w.ws}/scheduled-posts`, { kind: 'thread', channelId: w.pub, title: 'Offsite', content: 'Pick a day', poll, sendAt: now() + 86_400 });
      assert.equal(r.status, 201, JSON.stringify(r.json));
      return r.json.id as number;
    };
    const [kept, changed] = [await schedule(), await schedule()];
    assert.equal((await w.admin.post(`/workspaces/${w.ws}/approval-policies`, { kind: 'agent_post', channelId: w.pub })).status, 201);
    const ask = async (id: number) => {
      const r = await agent.post(`/scheduled-posts/${id}/send`, {});
      assert.equal(r.status, 202, JSON.stringify(r.json));
      assert.equal(r.json.command.post.poll?.question, 'Which day?');
      assert.deepEqual(r.json.command.post.poll.options, ['Tuesday', 'Friday']);
      return r.json;
    };
    const decide = async (a: { id: number; commandHash: string }) => {
      await w.admin.post(`/approvals/${a.id}/decision`, { decision: 'approve', commandHash: a.commandHash });
      return (await w.admin.get(`/approvals/${a.id}`)).json;
    };
    assert.equal((await decide(await ask(kept))).status, 'executed');
    const post = one<{ content: string; parts: string }>(t.db, 'SELECT content, parts FROM threads WHERE creator = ?', agentId)!;
    assert.equal(post.content, 'Pick a day\n\nPoll: Which day?\n- Tuesday\n- Friday');
    assert.equal(JSON.parse(post.parts).at(-1).text, 'Pick a day');

    const held = await ask(changed);
    run(t.db, "UPDATE scheduled_posts SET poll = replace(poll, 'Friday', 'Never') WHERE id = ?", changed);
    const after = await decide(held);
    assert.equal(after.status, 'failed');
    assert.equal(after.result.problem.code, 'content_changed');
    assert.equal(one<{ n: number }>(t.db, 'SELECT count(*) AS n FROM threads WHERE creator = ?', agentId)!.n, 1);
  } finally {
    t.cleanup();
  }
});
