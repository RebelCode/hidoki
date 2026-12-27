import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { issueCredential, SCOPES } from '../auth/credentials.ts';
import { all, now, one, run } from '../db/db.ts';
import { dispatchEventRows, sweepRuns } from '../services/dispatch.ts';
import { encodeCursor, type EventRow } from '../services/event-log.ts';
import { registeredRoutes } from '../api/registry.ts';
import { makeApiApp } from '../api/testkit.ts';
import { makeTestApp, type Client } from '../testing.ts';
import { comment, mention, newThread, world } from './threads.testkit.ts';

const AGENT_SCOPES = ['threads:read', 'threads:write', 'messages:read', 'messages:write', 'runs:write', 'inbox:read', 'events:read', 'users:read'];
const RUN_HEADER = 'hidoki-run';

type RunRow = { id: number; agent_id: number; trigger: string; trigger_key: string; source_type: string; source_id: number; thread_id: number | null;
  conversation_id: number | null; status: string; generation: number; chain_depth: number; parent_run_id: number | null; cancel_requested_at: number | null };

const settle = async () => {
  for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));
};
const codeOf = (json: any) => json?.code ?? json?.error?.code;

async function setup(names: string[] = ['Docs Bot'], overrides = {}) {
  const t = makeTestApp(overrides);
  const w = await world(t);
  const bearer = (token: string) => {
    const c = t.client();
    c.bearer = token;
    c.csrf = false;
    return c;
  };
  const agents: { id: number; name: string; token: string; client: Client }[] = [];
  for (const name of names) {
    const created = await w.admin.post(`/workspaces/${w.ws}/agents`, { name, channelIds: [w.pub] });
    if (created.status !== 201) throw new Error(`agent failed: ${JSON.stringify(created.json)}`);
    const key = await w.admin.post(`/agents/${created.json.agent.id}/credentials`, { name: 'runtime', scopes: AGENT_SCOPES });
    if (key.status !== 201) throw new Error(`key failed: ${JSON.stringify(key.json)}`);
    agents.push({ id: created.json.agent.id, name, token: key.json.token, client: bearer(key.json.token) });
  }
  const runs = (agentId?: number) => all<RunRow>(t.db, `SELECT * FROM runs ${agentId ? 'WHERE agent_id = ?' : ''} ORDER BY id`, ...(agentId ? [agentId] : []));
  const withRun = (c: Client, method: string, url: string, body: unknown, runId: number, gen: number) =>
    c.req(method, url, body, { [RUN_HEADER]: `${runId};gen=${gen}` });
  return { t, w, agents, agent: agents[0]!, runs, bearer, withRun };
}

function fakeClock() {
  mock.timers.enable({ apis: ['Date'], now: Date.now() });
  return { tick: (sec: number) => mock.timers.tick(sec * 1000), reset: () => mock.timers.reset() };
}

test('one mention processed twice yields one run, and the agent hears about it', async () => {
  const { t, w, agent, runs } = await setup();
  try {
    const thread = await newThread(w.bob, w.pub);
    const c = await comment(w.bob, thread.id, { content: `${mention('Docs Bot', agent.id)} can you check the release notes?` });
    await settle();
    const first = runs(agent.id);
    assert.equal(first.length, 1, 'the mention dispatched one run');
    assert.equal(first[0]!.trigger, 'mention');
    assert.equal(first[0]!.source_type, 'comment');
    assert.equal(first[0]!.source_id, c.id);
    assert.equal(first[0]!.thread_id, thread.id);
    assert.equal(first[0]!.status, 'pending');
    assert.equal(first[0]!.chain_depth, 0);

    const rows = all<EventRow>(t.db, "SELECT * FROM events WHERE type = 'comment.created' AND object_id = ?", c.id);
    assert.equal(rows.length, 1);
    dispatchEventRows(t.deps, rows);
    dispatchEventRows(t.deps, rows);
    await settle();
    assert.equal(runs(agent.id).length, 1, 'processing the same mention again made no second run');
    assert.equal(all(t.db, "SELECT seq FROM events WHERE type = 'run.created'").length, 1, 'and announced it once');

    const feed = await agent.client.get(`/workspaces/${w.ws}/events?types=run.created&after=${encodeCursor(0)}`);
    assert.equal(feed.status, 200, JSON.stringify(feed.json));
    assert.equal(feed.json.data.length, 1, 'the agent sees run.created on its feed');
    assert.equal(feed.json.data[0].data.object.object, 'run');
    assert.equal(feed.json.data[0].data.object.id, first[0]!.id);

    const got = await agent.client.get(`/runs/${first[0]!.id}`);
    assert.equal(got.status, 200, JSON.stringify(got.json));
    assert.equal(got.json.object, 'run');
    assert.equal(got.json.status, 'pending');
    assert.deepEqual(got.json.source, { type: 'comment', id: c.id });
    const stranger = await w.cara.get(`/runs/${first[0]!.id}`);
    assert.equal(stranger.status, 200, 'a viewer of the thread sees the run');
    assert.equal(stranger.json.generation, undefined, 'but not its lease');
    assert.equal((await w.guest.get(`/runs/${first[0]!.id}`)).status, 404);
  } finally {
    t.cleanup();
  }
});

test('two workers claiming one run get one lease', async () => {
  const { t, w, agent, runs } = await setup();
  try {
    const thread = await newThread(w.bob, w.pub, { content: `${mention('Docs Bot', agent.id)} please summarise` });
    await settle();
    const [r] = runs(agent.id);
    assert.ok(r, 'a mention in the thread body dispatches too');
    const [a, b] = await Promise.all([agent.client.post(`/runs/${r.id}/claim`), agent.client.post(`/runs/${r.id}/claim`)]);
    assert.deepEqual([a.status, b.status].sort(), [200, 409], JSON.stringify([a.json, b.json]));
    const won = a.status === 200 ? a.json : b.json;
    assert.equal(won.status, 'working');
    assert.equal(won.generation, 1);
    assert.ok(Math.abs(won.leaseUntil - (now() + 60)) <= 2, 'a 60-second lease');
    assert.equal(runs(agent.id)[0]!.generation, 1, 'only one claim incremented the generation');
    assert.equal(thread.id, runs(agent.id)[0]!.thread_id);
    const human = await w.bob.post(`/runs/${r.id}/claim`);
    assert.equal(human.status, 404, "someone who doesn't manage the agent can't claim its run");
  } finally {
    t.cleanup();
  }
});

test('a write with an old generation gets 409 stale-run', async () => {
  const { t, w, agent, runs, withRun } = await setup();
  const clock = fakeClock();
  try {
    const thread = await newThread(w.bob, w.pub);
    await comment(w.bob, thread.id, { content: `${mention('Docs Bot', agent.id)} ping` });
    await settle();
    const [r] = runs(agent.id);
    assert.equal((await agent.client.post(`/runs/${r!.id}/claim`)).json.generation, 1);
    clock.tick(61);
    const second = await agent.client.post(`/runs/${r!.id}/claim`);
    assert.equal(second.status, 200, JSON.stringify(second.json));
    assert.equal(second.json.generation, 2, 'an expired lease is claimed again with the next generation');

    const before = all(t.db, 'SELECT id FROM comments WHERE creator = ?', agent.id).length;
    const stale = await withRun(agent.client, 'POST', `/threads/${thread.id}/comments`, { content: 'late answer' }, r!.id, 1);
    assert.equal(stale.status, 409, JSON.stringify(stale.json));
    assert.equal(codeOf(stale.json), 'stale_run');
    assert.match(stale.res.headers.get('content-type') ?? '', /problem\+json/);
    assert.equal(all(t.db, 'SELECT id FROM comments WHERE creator = ?', agent.id).length, before, 'nothing was written');

    const fresh = await withRun(agent.client, 'POST', `/threads/${thread.id}/comments`, { content: 'current answer' }, r!.id, 2);
    assert.equal(fresh.status, 201, JSON.stringify(fresh.json));
    const ev = one<{ run_id: number | null }>(t.db, "SELECT run_id FROM events WHERE type = 'comment.created' AND object_id = ?", fresh.json.id);
    assert.equal(ev?.run_id, r!.id, 'the write is linked to its run');

    const bad = await agent.client.req('POST', `/threads/${thread.id}/comments`, { content: 'x' }, { [RUN_HEADER]: 'nonsense' });
    assert.equal(bad.status, 400, JSON.stringify(bad.json));
    const foreign = await withRun(w.bob, 'POST', `/threads/${thread.id}/comments`, { content: 'not mine' }, r!.id, 2);
    assert.equal(foreign.status, 404, "a run can't be named by anyone but its agent");
  } finally {
    clock.reset();
    t.cleanup();
  }
});

test('Stop refuses further writes at once and ends cancelled only on acknowledgement or lease expiry', async () => {
  const { t, w, agent, runs, withRun } = await setup();
  const clock = fakeClock();
  try {
    const one1 = await newThread(w.bob, w.pub);
    await comment(w.bob, one1.id, { content: `${mention('Docs Bot', agent.id)} first` });
    await settle();
    const [r] = runs(agent.id);
    await agent.client.post(`/runs/${r!.id}/claim`);
    const stop = await w.cara.post(`/runs/${r!.id}/cancel`);
    assert.equal(stop.status, 200, JSON.stringify(stop.json));
    assert.equal(stop.json.status, 'working', 'stopping is not cancelled yet');
    assert.equal(stop.json.cancelRequested, true);
    assert.ok(one(t.db, "SELECT 1 FROM events WHERE type = 'run.cancel_requested'"), 'the agent is told');

    const write = await withRun(agent.client, 'POST', `/threads/${one1.id}/comments`, { content: 'still going' }, r!.id, 1);
    assert.equal(write.status, 409, JSON.stringify(write.json));
    assert.equal(codeOf(write.json), 'stale_run');
    const progress = await agent.client.post(`/runs/${r!.id}/progress`, { generation: 1, statusText: 'still going' });
    assert.equal(progress.status, 409);
    clock.tick(30);
    sweepRuns(t.deps);
    assert.equal(runs(agent.id)[0]!.status, 'working', 'nothing cancels it while the lease holds');
    const ack = await agent.client.post(`/runs/${r!.id}/cancelled`, { generation: 1 });
    assert.equal(ack.status, 200, JSON.stringify(ack.json));
    assert.equal(ack.json.status, 'cancelled');

    const two = await newThread(w.bob, w.pub);
    await comment(w.bob, two.id, { content: `${mention('Docs Bot', agent.id)} second` });
    await settle();
    const r2 = runs(agent.id).find((x) => x.thread_id === two.id)!;
    await agent.client.post(`/runs/${r2.id}/claim`);
    await w.bob.post(`/runs/${r2.id}/cancel`);
    clock.tick(59);
    sweepRuns(t.deps);
    assert.equal(runs(agent.id).find((x) => x.id === r2.id)!.status, 'working');
    clock.tick(2);
    assert.equal((await w.bob.get(`/runs/${r2.id}`)).json.status, 'cancelled', 'the lease expired, so the stop completes');
  } finally {
    clock.reset();
    t.cleanup();
  }
});

test('a DM dispatches and counts toward one active run per conversation', async () => {
  const { t, w, agent, runs } = await setup();
  try {
    const conv = await w.bob.post(`/workspaces/${w.ws}/conversations`, { userIds: [agent.id] });
    assert.ok([200, 201].includes(conv.status), JSON.stringify(conv.json));
    const convId = conv.json.conversation?.id ?? conv.json.id;
    const say = async (content: string) => {
      const res = await w.bob.post(`/conversations/${convId}/messages`, { content });
      assert.equal(res.status, 201, JSON.stringify(res.json));
      await settle();
      return res.json.message?.id ?? res.json.id;
    };
    const m1 = await say('Can you look at the invoice export?');
    assert.equal(runs(agent.id).length, 1);
    const [r] = runs(agent.id);
    assert.equal(r!.trigger, 'dm');
    assert.equal(r!.conversation_id, convId);
    assert.equal(r!.source_id, m1);
    await say('Also the CSV one');
    assert.equal(runs(agent.id).length, 1, 'a second DM joins the active run');
    assert.equal(all(t.db, "SELECT seq FROM events WHERE type = 'run.input'").length, 1, 'as input on that run');

    await agent.client.post(`/runs/${r!.id}/claim`);
    const done = await agent.client.post(`/runs/${r!.id}/finish`, { generation: 1, status: 'completed' });
    assert.equal(done.status, 200, JSON.stringify(done.json));
    assert.equal(done.json.status, 'completed');
    await say('Thanks! One more thing');
    assert.equal(runs(agent.id).length, 2, 'once the run ends, the next DM starts a new one');
  } finally {
    t.cleanup();
  }
});

test('the depth-3 guard stops an agent chain and posts its note', async () => {
  const { t, w, agents, runs, withRun } = await setup(['Ann Bot', 'Ben Bot', 'Cy Bot', 'Dee Bot']);
  try {
    const [a, b, c, d] = agents as [typeof agents[0], typeof agents[0], typeof agents[0], typeof agents[0]];
    const thread = await newThread(w.bob, w.pub);
    await comment(w.bob, thread.id, { content: `${mention(a.name, a.id)} start` });
    await settle();
    const hop = async (from: typeof a, to: typeof a) => {
      const r = runs(from.id).at(-1)!;
      const claim = await from.client.post(`/runs/${r.id}/claim`);
      assert.equal(claim.status, 200, JSON.stringify(claim.json));
      const res = await withRun(from.client, 'POST', `/threads/${thread.id}/comments`, { content: `over to ${mention(to.name, to.id)}` }, r.id, claim.json.generation);
      assert.equal(res.status, 201, JSON.stringify(res.json));
      await settle();
      return res.json.id as number;
    };
    await hop(a, b);
    assert.equal(runs(b.id)[0]?.chain_depth, 1);
    assert.equal(runs(b.id)[0]?.parent_run_id, runs(a.id)[0]!.id);
    await hop(b, c);
    assert.equal(runs(c.id)[0]?.chain_depth, 2);
    const last = await hop(c, d);
    assert.equal(runs(d.id).length, 0, 'the fourth agent in the chain is not started');
    const notes = all<{ system_message: string }>(t.db, "SELECT system_message FROM comments WHERE thread_id = ? AND json_extract(system_message, '$.type') = 'AGENT_DISPATCH_STOPPED'", thread.id);
    assert.equal(notes.length, 1, 'a system note says why');
    const note = JSON.parse(notes[0]!.system_message);
    assert.equal(note.agentId, d.id);
    assert.equal(note.reason, 'depth');
    dispatchEventRows(t.deps, all<EventRow>(t.db, "SELECT * FROM events WHERE type = 'comment.created' AND object_id = ?", last));
    assert.equal(all(t.db, "SELECT id FROM comments WHERE thread_id = ? AND json_extract(system_message, '$.type') = 'AGENT_DISPATCH_STOPPED'", thread.id).length, 1,
      'reprocessing the post adds no second note');
  } finally {
    t.cleanup();
  }
});

test('twenty runs in a thread within the hour stop dispatch with a note', async () => {
  const { t, w, agent, runs } = await setup();
  try {
    const thread = await newThread(w.bob, w.pub);
    for (let i = 0; i < 20; i++) {
      run(t.db, `INSERT INTO runs (agent_id, workspace_id, trigger, trigger_key, source_type, source_id, thread_id, status, created_at, updated_at)
        VALUES (?, ?, 'mention', ?, 'comment', ?, ?, 'completed', ?, ?)`, agent.id, w.ws, `seed:${i}`, i + 1000, thread.id, now(), now());
    }
    await comment(w.bob, thread.id, { content: `${mention('Docs Bot', agent.id)} again` });
    await settle();
    assert.equal(runs(agent.id).length, 20);
    const notes = all<{ system_message: string }>(t.db, "SELECT system_message FROM comments WHERE thread_id = ? AND json_extract(system_message, '$.type') = 'AGENT_DISPATCH_STOPPED'", thread.id);
    assert.equal(notes.length, 1);
    assert.equal(JSON.parse(notes[0]!.system_message).reason, 'rate');
  } finally {
    t.cleanup();
  }
});

test('a lease that expires returns the run to pending up to three times, then stale', async () => {
  const { t, w, agent, runs } = await setup();
  const clock = fakeClock();
  try {
    const thread = await newThread(w.bob, w.pub);
    await comment(w.bob, thread.id, { content: `${mention('Docs Bot', agent.id)} hi` });
    await settle();
    const [r] = runs(agent.id);
    for (let i = 1; i <= 3; i++) {
      assert.equal((await agent.client.post(`/runs/${r!.id}/claim`)).json.generation, i);
      clock.tick(61);
      sweepRuns(t.deps);
      assert.equal(runs(agent.id)[0]!.status, 'pending', `expiry ${i} returns it to pending`);
    }
    await agent.client.post(`/runs/${r!.id}/claim`);
    clock.tick(61);
    sweepRuns(t.deps);
    assert.equal(runs(agent.id)[0]!.status, 'stale');
    await settle();
  } finally {
    clock.reset();
    t.cleanup();
  }
});

test('progress renews the lease, and finishing ends the run', async () => {
  const { t, w, agent, runs } = await setup();
  const clock = fakeClock();
  try {
    const thread = await newThread(w.bob, w.pub);
    await comment(w.bob, thread.id, { content: `${mention('Docs Bot', agent.id)} hi` });
    await settle();
    const [r] = runs(agent.id);
    await agent.client.post(`/runs/${r!.id}/claim`);
    clock.tick(50);
    const plan = [{ title: 'Read the thread', status: 'done' }, { title: 'Draft a reply', status: 'in_progress' }];
    const p = await agent.client.post(`/runs/${r!.id}/progress`, { generation: 1, statusText: 'Drafting a reply', plan });
    assert.equal(p.status, 200, JSON.stringify(p.json));
    assert.equal(p.json.statusText, 'Drafting a reply');
    assert.deepEqual(p.json.plan, plan);
    clock.tick(50);
    sweepRuns(t.deps);
    assert.equal(runs(agent.id)[0]!.status, 'working', 'the renewed lease still holds');
    const chip = await w.cara.get(`/threads/${thread.id}/runs`);
    assert.equal(chip.status, 200, JSON.stringify(chip.json));
    assert.equal(chip.json.data.length, 1);
    assert.equal(chip.json.data[0].statusText, 'Drafting a reply');
    const fin = await agent.client.post(`/runs/${r!.id}/finish`, { generation: 1, status: 'failed', statusText: 'Ran out of context' });
    assert.equal(fin.json.status, 'failed');
    assert.equal((await w.cara.get(`/threads/${thread.id}/runs`)).json.data.length, 0, 'the chip goes once the run ends');
  } finally {
    clock.reset();
    t.cleanup();
  }
});

test('the agent inbox lists open runs and unread mentions, for agents only', async () => {
  const { t, w, agent, runs } = await setup();
  try {
    const thread = await newThread(w.bob, w.pub);
    await comment(w.bob, thread.id, { content: `${mention('Docs Bot', agent.id)} hi` });
    await settle();
    const inbox = await agent.client.get('/agents/me/inbox');
    assert.equal(inbox.status, 200, JSON.stringify(inbox.json));
    assert.deepEqual(inbox.json.runs.map((r: { id: number }) => r.id), runs(agent.id).map((r) => r.id));
    assert.equal(inbox.json.mentions.length, 1);
    assert.equal(inbox.json.mentions[0].threadId, thread.id);
    assert.equal((await w.bob.get('/agents/me/inbox')).status, 404, 'a person has no agent inbox');
  } finally {
    t.cleanup();
  }
});

test('a new thread dispatches an agent that is a default recipient of the channel', async () => {
  const { t, w, agent, runs } = await setup();
  try {
    run(t.db, 'UPDATE channels SET use_default_recipients = 1, default_recipients = ? WHERE id = ?', JSON.stringify([agent.id, w.ids.bob]), w.pub);
    const thread = await newThread(w.cara, w.pub);
    await settle();
    const [r] = runs(agent.id);
    assert.equal(r?.trigger, 'thread');
    assert.equal(r?.source_id, thread.id);
    const unseen = await newThread(w.admin, w.priv);
    await settle();
    assert.equal(runs(agent.id).filter((x) => x.thread_id === unseen.id).length, 0, "a channel the agent isn't in never dispatches it");
  } finally {
    t.cleanup();
  }
});

test('push titles name an agent as "Docs Bot (AI)"', async () => {
  const pushes: { title: string; body: string }[] = [];
  const fetchMock = mock.method(globalThis, 'fetch', async (_url: unknown, init?: RequestInit) => {
    pushes.push(JSON.parse(String(init?.body)));
    return new Response(null, { status: 201 });
  });
  const { t, w, agent } = await setup(['Docs Bot'], { pushRelayUrl: 'https://relay.invalid/push' });
  try {
    run(t.db, "INSERT INTO push_subscriptions (id, user_id, kind, endpoint, keys, platform, created_at) VALUES (900, ?, 'relay', 'device-token', '{}', 'ios', 0)", w.ids.bob);
    const conv = await w.bob.post(`/workspaces/${w.ws}/conversations`, { userIds: [agent.id] });
    const convId = conv.json.conversation?.id ?? conv.json.id;
    const reply = await agent.client.post(`/conversations/${convId}/messages`, { content: 'On it' });
    assert.equal(reply.status, 201, JSON.stringify(reply.json));
    for (let i = 0; i < 50 && !pushes.length; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(pushes[0]?.title, 'Docs Bot (AI)');

    pushes.splice(0);
    const thread = await newThread(w.bob, w.pub);
    const c = await agent.client.post(`/threads/${thread.id}/comments`, { content: 'Here is the summary' });
    assert.equal(c.status, 201, JSON.stringify(c.json));
    for (let i = 0; i < 50 && !pushes.length; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(pushes[0]?.body, 'Docs Bot (AI): Here is the summary');
  } finally {
    fetchMock.mock.restore();
    t.cleanup();
  }
});

const RUN_OPERATIONS: Record<string, [string, string, string[]]> = {
  getRun: ['GET', '/runs/:id', ['runs:write']],
  listAgentRuns: ['GET', '/agents/:id/runs', ['runs:write']],
  listThreadRuns: ['GET', '/threads/:id/runs', ['threads:read']],
  listConversationRuns: ['GET', '/conversations/:id/runs', ['messages:read']],
  claimRun: ['POST', '/runs/:id/claim', ['runs:write']],
  reportRunProgress: ['POST', '/runs/:id/progress', ['runs:write']],
  finishRun: ['POST', '/runs/:id/finish', ['runs:write']],
  stopRun: ['POST', '/runs/:id/cancel', ['runs:write']],
  acknowledgeRunCancel: ['POST', '/runs/:id/cancelled', ['runs:write']],
  getAgentInbox: ['GET', '/agents/me/inbox', ['inbox:read']],
};

test('run routes are registry operations with schemas and scopes', () => {
  const t = makeApiApp();
  try {
    const byId = new Map(registeredRoutes(t.api).map((e) => [e.spec.operationId, e]));
    for (const [id, [method, path, scopes]] of Object.entries(RUN_OPERATIONS)) {
      const e = byId.get(id);
      assert.ok(e, `${id} is in the registry`);
      assert.deepEqual([e.spec.method, e.spec.path], [method, path], id);
      assert.deepEqual([...(e.spec.scopes ?? [])], scopes, id);
      assert.ok(e.spec.responses && Object.keys(e.spec.responses).length > 0, `${id} declares its output`);
      if (path.includes(':id')) assert.ok(e.spec.params, `${id} declares its path params`);
    }
    assert.ok(SCOPES.includes('runs:write'));
  } finally {
    t.cleanup();
  }
});

test('an agent ping-pong without the run header still deepens the chain until the guard stops it', async () => {
  const { t, w, agents, runs } = await setup(['Ann Bot', 'Ben Bot']);
  try {
    const [a, b] = agents as [typeof agents[0], typeof agents[0]];
    const thread = await newThread(w.bob, w.pub);
    await comment(w.bob, thread.id, { content: `${mention(a.name, a.id)} start` });
    await settle();
    // Each agent claims its newest run, posts the hand-off without Hidoki-Run, then finishes.
    const hop = async (from: typeof a, to: typeof a) => {
      const r = runs(from.id).at(-1)!;
      const claim = await from.client.post(`/runs/${r.id}/claim`);
      assert.equal(claim.status, 200, JSON.stringify(claim.json));
      const res = await from.client.post(`/threads/${thread.id}/comments`, { content: `back to ${mention(to.name, to.id)}` });
      assert.equal(res.status, 201, JSON.stringify(res.json));
      await settle();
      await from.client.post(`/runs/${r.id}/finish`, { generation: claim.json.generation, status: 'completed' });
    };
    await hop(a, b);
    assert.equal(runs(b.id).at(-1)?.chain_depth, 1);
    await hop(b, a);
    assert.equal(runs(a.id).length, 2);
    assert.equal(runs(a.id).at(-1)?.chain_depth, 2, 'the depth comes from the author agent\'s run, header or not');
    await hop(a, b);
    assert.equal(runs(b.id).length, 1, 'the third hand-off is refused');
    const notes = all(t.db, "SELECT id FROM comments WHERE thread_id = ? AND json_extract(system_message, '$.type') = 'AGENT_DISPATCH_STOPPED'", thread.id);
    assert.equal(notes.length, 1);
  } finally {
    t.cleanup();
  }
});

test('twenty runs in a conversation within the hour stop dispatch with a note', async () => {
  const { t, w, agent, runs } = await setup();
  try {
    const conv = await w.bob.post(`/workspaces/${w.ws}/conversations`, { userIds: [agent.id] });
    const convId = conv.json.conversation?.id ?? conv.json.id;
    for (let i = 0; i < 20; i++) {
      run(t.db, `INSERT INTO runs (agent_id, workspace_id, trigger, trigger_key, source_type, source_id, conversation_id, status, created_at, updated_at)
        VALUES (?, ?, 'dm', ?, 'message', ?, ?, 'completed', ?, ?)`, agent.id, w.ws, `seed:${i}`, i + 1000, convId, now(), now());
    }
    const res = await w.bob.post(`/conversations/${convId}/messages`, { content: 'again?' });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    await settle();
    assert.equal(runs(agent.id).length, 20, 'no twenty-first run');
    const notes = all<{ system_message: string }>(t.db,
      "SELECT system_message FROM conversation_messages WHERE conversation_id = ? AND json_extract(system_message, '$.type') = 'AGENT_DISPATCH_STOPPED'", convId);
    assert.equal(notes.length, 1);
    assert.equal(JSON.parse(notes[0]!.system_message).reason, 'rate');
  } finally {
    t.cleanup();
  }
});

test("the agent inbox and run list drop runs in a channel the agent can no longer see", async () => {
  const { t, w, runs, bearer } = await setup([]);
  try {
    const created = await w.admin.post(`/workspaces/${w.ws}/agents`, { name: 'Docs Bot', channelIds: [w.pub, w.priv] });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const agentId = created.json.agent.id as number;
    const key = bearer(issueCredential(t.db, { userId: agentId, kind: 'agk', scopes: AGENT_SCOPES, workspaceId: w.ws, channelIds: [w.pub, w.priv] }).token);
    const inPub = await newThread(w.bob, w.pub, { content: `${mention('Docs Bot', agentId)} here` });
    const inPriv = await newThread(w.bob, w.priv, { content: `${mention('Docs Bot', agentId)} there` });
    await settle();
    assert.equal(runs(agentId).length, 2);
    const threadsOf = (j: any) => (j.runs ?? j.data).map((r: { threadId: number }) => r.threadId).sort();
    assert.deepEqual(threadsOf((await key.get('/agents/me/inbox')).json), [inPub.id, inPriv.id].sort(), 'both visible at first');
    run(t.db, 'DELETE FROM channel_members WHERE channel_id = ? AND user_id = ?', w.priv, agentId);
    const inbox = await key.get('/agents/me/inbox');
    assert.deepEqual(threadsOf(inbox.json), [inPub.id], 'inbox hides the run in the channel it left');
    const list = await key.get(`/agents/${agentId}/runs`);
    assert.equal(list.status, 200, JSON.stringify(list.json));
    assert.deepEqual(threadsOf(list.json), [inPub.id], 'run list hides it too');
  } finally {
    t.cleanup();
  }
});

test("the agent inbox keeps to a channel-pinned key's channels", async () => {
  const { t, w, runs, bearer } = await setup([]);
  try {
    const created = await w.admin.post(`/workspaces/${w.ws}/agents`, { name: 'Docs Bot', channelIds: [w.pub, w.priv] });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const agentId = created.json.agent.id as number;
    const pinned = bearer(issueCredential(t.db, { userId: agentId, kind: 'agk', scopes: AGENT_SCOPES, workspaceId: w.ws, channelIds: [w.pub] }).token);
    const inPub = await newThread(w.bob, w.pub, { content: `${mention('Docs Bot', agentId)} here` });
    await newThread(w.bob, w.priv, { content: `${mention('Docs Bot', agentId)} there` });
    const conv = await w.bob.post(`/workspaces/${w.ws}/conversations`, { userIds: [agentId], content: 'and in a DM' });
    assert.ok([200, 201].includes(conv.status), JSON.stringify(conv.json));
    await settle();
    assert.equal(runs(agentId).length, 3, 'three runs in three places');
    const inbox = await pinned.get('/agents/me/inbox');
    assert.equal(inbox.status, 200, JSON.stringify(inbox.json));
    assert.deepEqual(inbox.json.runs.map((r: { threadId: number }) => r.threadId), [inPub.id], 'only the run in the pinned channel');
  } finally {
    t.cleanup();
  }
});
