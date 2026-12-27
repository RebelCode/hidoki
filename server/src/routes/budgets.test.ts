import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeApiApp } from '../api/testkit.ts';
import { all, one } from '../db/db.ts';
import { createAgentRecord } from '../services/agents.ts';
import { periodOf } from '../services/budgets.ts';
import { Client, inviteUser, setupAdmin } from '../testing.ts';

const AGENT_SCOPES = ['threads:read', 'threads:write', 'users:read', 'events:read'];

async function setup() {
  const t = makeApiApp();
  const { admin, workspace } = await setupAdmin(t as any);
  const ws = workspace.id as number;
  const channelId = one<{ id: number }>(t.db, 'SELECT id FROM channels WHERE workspace_id = ? ORDER BY id LIMIT 1', ws)!.id;
  const bob = await inviteUser(t as any, admin, ws, 'bob@example.com', 'USER');
  const carol = await inviteUser(t as any, admin, ws, 'carol@example.com', 'USER');
  const makeAgent = (name: string) => {
    const id = createAgentRecord(t.db, { workspaceId: ws, ownerId: bob.user.id, name, channelIds: [channelId] });
    const c = new Client(t.app);
    c.bearer = t.mint(id, { kind: 'agk', workspaceId: ws, scopes: AGENT_SCOPES });
    c.csrf = false;
    return { id, c };
  };
  const thread = await admin.post('/channels/' + channelId + '/threads', { title: 'Budgets', content: 'Spend carefully' });
  const threadId = thread.json.thread.id as number;
  const comment = (c: Client, content = 'hello') => c.post('/threads/' + threadId + '/comments', { content });
  const count = () => one<{ n: number }>(t.db, 'SELECT count(*) AS n FROM comments WHERE thread_id = ?', threadId)!.n;
  const warnings = () => all<{ audience: string; payload: string }>(t.db, "SELECT audience, payload FROM events WHERE type = 'agent.budget_warning' ORDER BY seq")
    .map((r) => ({ users: JSON.parse(r.audience).users as number[], ...JSON.parse(r.payload) }));
  return { t, admin, bob, carol, ws, channelId, threadId, makeAgent, comment, count, warnings };
}

test("an agent's daily post budget: a warning at 80%, another when reached, then 429 with nothing written; reads still work", async () => {
  const s = await setup();
  try {
    const a = s.makeAgent('Chatty Bot');
    const set = await s.bob.client.req('PATCH', '/agents/' + a.id, { budget: { daily: { posts: 5 } } });
    assert.equal(set.status, 200, JSON.stringify(set.json));
    for (let i = 0; i < 5; i++) assert.equal((await s.comment(a.c)).status, 201, `post ${i + 1} fits`);
    const before = s.count();
    const refused = await s.comment(a.c);
    assert.equal(refused.status, 429, JSON.stringify(refused.json));
    assert.equal(refused.json.code, 'budget_exhausted');
    assert.equal(refused.json.type, '/problems/budget-exhausted');
    assert.deepEqual({ ...refused.json.budget, resetsAt: 0 }, { subject: 'agent', period: 'day', measure: 'posts', limit: 5, used: 5, resetsAt: 0 });
    assert.ok(Number(refused.res.headers.get('retry-after')) > 0, 'Retry-After until the day resets');
    assert.equal(s.count(), before, 'the refused post wrote nothing');
    assert.equal((await a.c.get('/threads/' + s.threadId + '/comments')).status, 200, 'reads still work');
    const paused = await s.bob.client.get('/agents/' + a.id + '/usage');
    assert.deepEqual([paused.json.exhausted?.measure, paused.json.exhausted?.period], ['posts', 'day'], 'usage says which ceiling paused it');

    const w = s.warnings();
    assert.deepEqual(w.map((x) => [x.level, x.subject, x.period, x.object]), [['warning', 'agent', 'day', { object: 'agent', id: a.id }], ['reached', 'agent', 'day', { object: 'agent', id: a.id }]]);
    assert.deepEqual(w[0]!.users, [s.bob.user.id], 'the owner hears of it');

    const raised = await s.bob.client.req('PATCH', '/agents/' + a.id, { budget: { daily: { posts: 10 } } });
    assert.equal(raised.status, 200);
    assert.equal((await s.comment(a.c)).status, 201, 'raising the ceiling lets the agent write again');
  } finally {
    s.t.cleanup();
  }
});

test('the workspace budget caps all agents together; people are never charged; only admins set it, and it is audited', async () => {
  const s = await setup();
  try {
    const a = s.makeAgent('Bot A');
    const b = s.makeAgent('Bot B');
    assert.equal((await s.bob.client.req('PUT', '/workspaces/' + s.ws + '/budget', { daily: { units: 4 } })).status, 403, 'members cannot set it');
    const set = await s.admin.req('PUT', '/workspaces/' + s.ws + '/budget', { daily: { units: 4 }, monthly: { units: 100, posts: null } });
    assert.equal(set.status, 200, JSON.stringify(set.json));
    assert.deepEqual(set.json.budget, { daily: { units: 4, posts: null }, monthly: { units: 100, posts: null } });

    assert.equal((await s.comment(a.c)).status, 201);
    assert.equal((await s.comment(a.c)).status, 201);
    assert.equal((await s.comment(b.c)).status, 201);
    assert.equal((await s.comment(b.c)).status, 201);
    const refused = await s.comment(a.c);
    assert.equal(refused.status, 429);
    assert.equal(refused.json.budget.subject, 'workspace');
    for (let i = 0; i < 6; i++) assert.equal((await s.comment(s.admin)).status, 201, 'a person is never charged');

    const read = await s.bob.client.get('/workspaces/' + s.ws + '/budget');
    assert.equal(read.status, 200);
    assert.deepEqual([read.json.usage.day.units, read.json.usage.day.posts], [4, 4]);
    const reached = s.warnings().filter((w) => w.subject === 'workspace' && w.level === 'reached');
    assert.equal(reached.length, 1);
    assert.ok(reached[0]!.users.includes(s.bob.user.id), 'the owner of the agent that reached it');

    const audit = all<{ operation_id: string; changed_fields: string | null }>(s.t.db, "SELECT operation_id, changed_fields FROM audit_log WHERE operation_id = 'updateWorkspaceBudget'");
    assert.equal(audit.length, 1, 'only the admin write is in the trail');
    assert.match(audit[0]!.changed_fields ?? '', /budget/);

    const cleared = await s.admin.req('PUT', '/workspaces/' + s.ws + '/budget', { daily: null, monthly: null });
    assert.equal(cleared.json.budget, null);
    assert.equal((await s.comment(a.c)).status, 201, 'with no ceiling the agent writes again');
  } finally {
    s.t.cleanup();
  }
});

test('usage is reported to the owner, an admin and the agent itself; a refused or failed write is not charged', async () => {
  const s = await setup();
  try {
    const a = s.makeAgent('Usage Bot');
    await s.bob.client.req('PATCH', '/agents/' + a.id, { budget: { daily: { units: 3 }, monthly: { posts: 50 } } });
    assert.equal((await s.comment(a.c)).status, 201);
    assert.equal((await a.c.post('/threads/999999/comments', { content: 'nowhere' })).status, 404);
    const own = await s.bob.client.get('/agents/' + a.id + '/usage?period=day');
    assert.equal(own.status, 200, JSON.stringify(own.json));
    assert.deepEqual([own.json.agent.units, own.json.agent.posts], [1, 1], 'the 404 cost nothing');
    assert.deepEqual(own.json.agent.limits, { units: 3, posts: null });
    assert.deepEqual(own.json.budget, { daily: { units: 3, posts: null }, monthly: { units: null, posts: 50 } });
    assert.equal(own.json.exhausted, null);
    assert.equal((await s.admin.get('/agents/' + a.id + '/usage?period=month')).json.agent.limits.posts, 50);
    assert.equal((await a.c.get('/agents/' + a.id + '/usage')).status, 200, 'the agent reads its own');
    assert.equal((await s.carol.client.get('/agents/' + a.id + '/usage')).status, 404, 'another member does not');

    assert.equal((await s.comment(a.c)).status, 201);
    assert.equal((await s.comment(a.c)).status, 201);
    assert.equal((await s.comment(a.c)).status, 429);
    const spent = await s.bob.client.get('/agents/' + a.id + '/usage');
    assert.equal(spent.json.agent.units, 3, 'the refused write was not charged');
    assert.equal(spent.json.exhausted.measure, 'units');
  } finally {
    s.t.cleanup();
  }
});

test('periods are UTC days and months', () => {
  const at = Date.UTC(2026, 11, 31, 23, 59, 59) / 1000;
  assert.deepEqual(periodOf('day', at), { key: 'day:2026-12-31', resetsAt: Date.UTC(2027, 0, 1) / 1000 });
  assert.deepEqual(periodOf('month', at), { key: 'month:2026-12', resetsAt: Date.UTC(2027, 0, 1) / 1000 });
});
