import assert from 'node:assert/strict';
import { test } from 'node:test';
import { issueCredential } from '../auth/credentials.ts';
import { all, getSetting, now, one, run } from '../db/db.ts';
import { catchUpDispatch, pruneRuns } from '../services/dispatch.ts';
import { makeTestApp, type Client } from '../testing.ts';
import { comment, mention, newThread, world } from './threads.testkit.ts';

// Review fixes for dispatch and runs (phase 1): channel-pinned run lists, the chain depth a named
// run carries, a dispatch cursor that waits for a failed event, and pruning.

const AGENT_SCOPES = ['threads:read', 'threads:write', 'messages:read', 'messages:write', 'runs:write', 'inbox:read', 'events:read', 'users:read'];

const settle = async () => {
  for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));
};

async function setup(names: string[] = ['Docs Bot']) {
  const t = makeTestApp();
  const w = await world(t);
  const bearer = (token: string) => {
    const c = t.client();
    c.bearer = token;
    c.csrf = false;
    return c;
  };
  const agents: { id: number; name: string; client: Client }[] = [];
  for (const name of names) {
    const created = await w.admin.post(`/workspaces/${w.ws}/agents`, { name, channelIds: [w.pub] });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const key = await w.admin.post(`/agents/${created.json.agent.id}/credentials`, { name: 'runtime', scopes: AGENT_SCOPES });
    assert.equal(key.status, 201, JSON.stringify(key.json));
    agents.push({ id: created.json.agent.id, name, client: bearer(key.json.token) });
  }
  const runs = (agentId: number) => all<{ id: number; thread_id: number | null; chain_depth: number; parent_run_id: number | null; source_id: number }>(t.db,
    'SELECT * FROM runs WHERE agent_id = ? ORDER BY id', agentId);
  return { t, w, agents, runs, bearer };
}

test("an agent's run list keeps to a channel-pinned key's channels", async () => {
  const { t, w, runs, bearer } = await setup([]);
  try {
    const created = await w.admin.post(`/workspaces/${w.ws}/agents`, { name: 'Docs Bot', channelIds: [w.pub, w.priv] });
    const agentId = created.json.agent.id as number;
    const open = bearer(issueCredential(t.db, { userId: agentId, kind: 'agk', scopes: AGENT_SCOPES, workspaceId: w.ws }).token);
    const pinned = bearer(issueCredential(t.db, { userId: agentId, kind: 'agk', scopes: AGENT_SCOPES, workspaceId: w.ws, channelIds: [w.pub] }).token);
    const inPub = await newThread(w.bob, w.pub, { content: `${mention('Docs Bot', agentId)} here` });
    await newThread(w.bob, w.priv, { content: `${mention('Docs Bot', agentId)} there` });
    await w.bob.post(`/workspaces/${w.ws}/conversations`, { userIds: [agentId], content: 'and in a DM' });
    await settle();
    assert.equal(runs(agentId).length, 3);
    const all3 = await open.get(`/agents/${agentId}/runs`);
    assert.equal(all3.json.data.length, 3, 'control: an unpinned key lists all three');
    const listed = await pinned.get(`/agents/${agentId}/runs?limit=1`);
    assert.equal(listed.status, 200, JSON.stringify(listed.json));
    assert.deepEqual(listed.json.data.map((r: { threadId: number }) => r.threadId), [inPub.id], 'only the run in the pinned channel');
    assert.equal(listed.json.nextCursor, null, 'and no further page');
  } finally {
    t.cleanup();
  }
});

test('a run named from another thread does not reset the chain depth', async () => {
  const { t, w, agents, runs } = await setup(['Ann Bot', 'Ben Bot']);
  try {
    const [a, b] = agents as [typeof agents[0], typeof agents[0]];
    const elsewhere = await newThread(w.bob, w.pub, { content: `${mention(a.name, a.id)} side quest` });
    await settle();
    const shallow = runs(a.id).find((r) => r.thread_id === elsewhere.id)!;
    assert.equal(shallow.chain_depth, 0);
    const claim = await a.client.post(`/runs/${shallow.id}/claim`);
    assert.equal(claim.status, 200, JSON.stringify(claim.json));

    const deep = await newThread(w.bob, w.pub);
    run(t.db, `INSERT INTO runs (agent_id, workspace_id, trigger, trigger_key, source_type, source_id, thread_id, channel_id, status, chain_depth, created_at, updated_at)
      VALUES (?, ?, 'mention', 'seed:deep', 'comment', 1, ?, ?, 'pending', 1, ?, ?)`, a.id, w.ws, deep.id, w.pub, now(), now());
    const seeded = runs(a.id).find((r) => r.thread_id === deep.id)!;
    const res = await a.client.req('POST', `/threads/${deep.id}/comments`, { content: `over to ${mention(b.name, b.id)}` },
      { 'hidoki-run': `${shallow.id};gen=${claim.json.generation}` });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    await settle();
    const started = runs(b.id).at(-1)!;
    assert.equal(started.chain_depth, 2, "the depth comes from the agent's run in this thread, not the named one elsewhere");
    assert.equal(started.parent_run_id, seeded.id);
  } finally {
    t.cleanup();
  }
});

test("dispatch holds its cursor at a failed event and retries it", async () => {
  const { t, w, agents, runs } = await setup();
  try {
    const agent = agents[0]!;
    const thread = await newThread(w.bob, w.pub);
    t.db.exec("CREATE TEMP TRIGGER fail_runs BEFORE INSERT ON runs BEGIN SELECT RAISE(ABORT, 'transient failure'); END");
    const errors = console.error;
    console.error = () => {};
    try {
      const c = await comment(w.bob, thread.id, { content: `${mention(agent.name, agent.id)} please look` });
      await settle();
      assert.equal(runs(agent.id).length, 0, 'the dispatch write failed');
      const failedSeq = one<{ seq: number }>(t.db, "SELECT seq FROM events WHERE type = 'comment.created' AND object_id = ?", c.id)!.seq;
      await comment(w.bob, thread.id, { content: 'a later post that dispatches nothing' });
      await settle();
      assert.ok(Number(getSetting(t.db, 'dispatch_cursor')) < failedSeq, 'the cursor stays before the failed event');
    } finally {
      console.error = errors;
    }
    t.db.exec('DROP TRIGGER fail_runs');
    catchUpDispatch(t.deps);
    assert.equal(runs(agent.id).length, 1, 'the retry starts the run');
    const top = one<{ seq: number }>(t.db, "SELECT max(seq) AS seq FROM events WHERE type IN ('thread.created', 'comment.created', 'message.created')")!.seq;
    assert.ok(Number(getSetting(t.db, 'dispatch_cursor')) >= top, 'and the cursor moves on');
    catchUpDispatch(t.deps);
    assert.equal(runs(agent.id).length, 1, 'retrying again is a no-op');
    await settle();
  } finally {
    t.cleanup();
  }
});

test('finished runs and old trigger keys are pruned in indexed batches', async () => {
  const { t, w, agents } = await setup();
  try {
    const agent = agents[0]!;
    const t0 = now();
    const day = 86400;
    const insert = (key: string, status: string, finishedAt: number | null) => Number(run(t.db,
      `INSERT INTO runs (agent_id, workspace_id, trigger, trigger_key, source_type, source_id, channel_id, status, created_at, updated_at, finished_at)
       VALUES (?, ?, 'mention', ?, 'comment', 1, ?, ?, ?, ?, ?)`, agent.id, w.ws, key, w.pub, status, t0 - 90 * day, t0, finishedAt).lastInsertRowid);
    const old = ['completed', 'failed', 'cancelled', 'stale'].map((st, i) => insert('old:' + i, st, t0 - 40 * day));
    const recent = insert('recent', 'completed', t0 - day);
    const active = insert('active', 'pending', null);
    const trig = (key: string, at: number) => run(t.db, "INSERT INTO run_triggers (key, outcome, created_at) VALUES (?, 'refused', ?)", key, at);
    trig('k:ancient', t0 - 70 * day);
    trig('k:within-horizon', t0 - 40 * day);
    trig('k:new', t0);
    const removed = pruneRuns(t.db, t0, { batchSize: 2 });
    assert.deepEqual(removed, { runs: old.length, triggers: 1 });
    assert.deepEqual(all<{ id: number }>(t.db, 'SELECT id FROM runs WHERE agent_id = ? ORDER BY id', agent.id).map((r) => r.id), [recent, active]);
    assert.deepEqual(all<{ key: string }>(t.db, "SELECT key FROM run_triggers WHERE key LIKE 'k:%' ORDER BY key").map((r) => r.key), ['k:new', 'k:within-horizon'],
      'dedupe keys outlive the event log they could be replayed from');
    const plan = (sql: string) => all<{ detail: string }>(t.db, 'EXPLAIN QUERY PLAN ' + sql, t0).map((r) => r.detail).join(' ');
    assert.match(plan('SELECT id FROM runs WHERE finished_at IS NOT NULL AND finished_at < ? ORDER BY finished_at LIMIT 10'), /INDEX runs_finished/);
    assert.match(plan('SELECT key FROM run_triggers WHERE created_at < ? ORDER BY created_at LIMIT 10'), /INDEX run_triggers_created/);
  } finally {
    t.cleanup();
  }
});
