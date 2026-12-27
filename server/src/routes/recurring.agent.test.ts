import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeApiApp } from '../api/testkit.ts';
import { now, one, run } from '../db/db.ts';
import { createAgentRecord } from '../services/agents.ts';
import { MISSED_RUN_LIMIT_SEC, sweepRecurringThreads } from '../services/recurring-threads.ts';
import { Client } from '../testing.ts';
import { capture, world } from './threads.testkit.ts';

// An agent's recurring thread whose run fails, and one held while its agent is paused.

async function setup() {
  const t = makeApiApp();
  const w = await world(t as any);
  const events = capture(t as any);
  const make = async (ownerId: number, channel: number) => {
    const agentId = createAgentRecord(t.db, { workspaceId: w.ws, ownerId, name: 'Ops Bot', channelIds: [channel], visibility: 'member' });
    const agent = new Client(t.app);
    agent.bearer = t.mint(agentId, { kind: 'agk', workspaceId: w.ws, scopes: ['threads:read', 'threads:write'] });
    agent.csrf = false;
    const res = await agent.post(`/channels/${channel}/recurring-threads`, {
      title: 'Check-in', content: 'How is it going?', rule: { freq: 'weekly', interval: 1, weekdays: [1], time: '09:00' }, startsAt: now() + 86_400, timezone: 'UTC' });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    return { agentId, agent, id: res.json.id as number };
  };
  const row = (id: number) => one<{ next_at: number | null; retry_at: number | null; paused_reason: string | null }>(t.db, 'SELECT * FROM recurring_threads WHERE id = ?', id)!;
  const setDue = (id: number, at: number) => run(t.db, 'UPDATE recurring_threads SET next_at = ? WHERE id = ?', at, id);
  const told = async () => {
    await new Promise((r) => setTimeout(r, 50));
    return events.sent.filter((e) => e.event.type === 'notification').map((e) => [...e.userIds].sort((a, b) => a - b).map((u) => [u, (e.event.data as any).title, (e.event.data as any).body])).flat();
  };
  const breakPosting = () => t.db.exec("CREATE TRIGGER boom BEFORE INSERT ON threads BEGIN SELECT RAISE(ABORT, 'boom'); END");
  const fixPosting = () => t.db.exec('DROP TRIGGER boom');
  return { t, w, events, make, row, setDue, told, breakPosting, fixPosting };
}

test("a given-up run of an agent's recurring thread is told to the agent's owner, without the channel when they can't see it", async () => {
  const s = await setup();
  const { t, w } = s;
  try {
    const seen = await s.make(w.ids.bob, w.pub);
    const unseen = await s.make(w.ids.cara, w.priv);
    s.breakPosting();
    const due = now() - MISSED_RUN_LIMIT_SEC - 60;
    for (const { id } of [seen, unseen]) s.setDue(id, due);
    s.events.clear();
    assert.equal(await sweepRecurringThreads(t.deps), 0);
    const why = "wasn't posted. The next one is due as planned.";
    assert.deepEqual(await s.told(), [
      [w.ids.bob, 'Recurring thread not posted', `The recurring thread "Check-in" in #Dev ${why}`],
      [w.ids.cara, 'Recurring thread not posted', `A recurring thread Ops Bot set up ${why}`],
    ]);
  } finally {
    t.cleanup();
  }
});

test('a run waiting to be tried again when its agent is paused is held, not given up, and posts once resumed', async () => {
  const s = await setup();
  const { t, w } = s;
  try {
    const { agentId, agent, id } = await s.make(w.ids.bob, w.pub);
    const due = now() - 1;
    s.setDue(id, due);
    s.breakPosting();
    await sweepRecurringThreads(t.deps);
    const retry = s.row(id).retry_at!;
    assert.ok(retry > due, 'control: it failed and waits to be tried again');
    s.fixPosting();
    run(t.db, "UPDATE agents SET status = 'paused' WHERE user_id = ?", agentId);
    s.events.clear();
    assert.equal(await sweepRecurringThreads(t.deps, retry), 0);
    assert.equal(s.row(id).paused_reason, 'agent_paused');
    assert.deepEqual([s.row(id).next_at, s.row(id).retry_at], [null, null]);
    assert.deepEqual([...new Set((await s.told()).map((n) => n[1]))], ['Recurring thread paused']);
    assert.equal(await sweepRecurringThreads(t.deps, retry + MISSED_RUN_LIMIT_SEC * 2), 0, 'held: no more tries and no second notice');
    run(t.db, "UPDATE agents SET status = 'active' WHERE user_id = ?", agentId);
    assert.equal((await agent.patch(`/recurring-threads/${id}`, { paused: false })).status, 200);
    s.setDue(id, now() - 1);
    assert.equal(await sweepRecurringThreads(t.deps), 1);
  } finally {
    t.cleanup();
  }
});