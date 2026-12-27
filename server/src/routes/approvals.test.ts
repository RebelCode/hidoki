import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, mock, test } from 'node:test';
import { compatStyle, makeApiApp } from '../api/testkit.ts';
import { all, now, one, run } from '../db/db.ts';
import { createAgentRecord } from '../services/agents.ts';
import { createWebhookWorker, enqueuePing, insertEndpoint, READ_SCOPES } from '../services/webhook-delivery.ts';
import { Client, inviteUser, setupAdmin } from '../testing.ts';

const HOUR = 3600_000;
const AGENT_SCOPES = ['threads:read', 'threads:write', 'messages:read', 'messages:write', 'approvals:request', 'events:read'];

// A stand-in push relay: every push the server sends lands here as JSON.
type Push = { title: string; body: string; url: string; tag: string; token: string };
let relay: Server;
let relayUrl = '';
const pushes: Push[] = [];
before(async () => {
  relay = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      pushes.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      res.statusCode = 200;
      res.end();
    });
  });
  await new Promise<void>((r) => relay.listen(0, '127.0.0.1', r));
  relayUrl = 'http://127.0.0.1:' + (relay.address() as AddressInfo).port + '/relay';
});
after(() => new Promise<void>((r) => relay.close(() => r())));

async function waitFor<T>(fn: () => T | undefined, ms = 2000): Promise<T | undefined> {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v !== undefined || Date.now() > end) return v;
    await new Promise((r) => setTimeout(r, 10));
  }
}

function fakeClock() {
  mock.timers.enable({ apis: ['Date'], now: Date.now() });
  return { tick: (ms: number) => mock.timers.tick(ms), reset: () => mock.timers.reset() };
}

async function setup() {
  const t = makeApiApp({ pushRelayUrl: relayUrl });
  const { admin, user: adminUser, workspace } = await setupAdmin(t as any);
  const ws = workspace.id as number;
  const channelId = one<{ id: number }>(t.db, 'SELECT id FROM channels WHERE workspace_id = ? ORDER BY id LIMIT 1', ws)!.id;
  const bob = await inviteUser(t as any, admin, ws, 'bob@example.com', 'USER');
  const carol = await inviteUser(t as any, admin, ws, 'carol@example.com', 'USER');
  const agentId = createAgentRecord(t.db, { workspaceId: ws, ownerId: bob.user.id, name: 'Docs Bot', channelIds: [channelId] });
  const agentKey = t.mint(agentId, { kind: 'agk', workspaceId: ws, scopes: AGENT_SCOPES });
  const bearer = (token: string) => {
    const c = new Client(t.app);
    c.bearer = token;
    c.csrf = false;
    return c;
  };
  const agent = bearer(agentKey);
  const thread = await admin.post('/channels/' + channelId + '/threads', { title: 'Release notes', content: 'Draft below' });
  assert.equal(thread.status, 201, JSON.stringify(thread.json));
  // Deciding needs a session re-authenticated in the last 10 minutes; mark them as if the person just confirmed.
  const fresh = (userId: number) => run(t.db, 'UPDATE sessions SET reauth_at = ? WHERE user_id = ?', now(), userId);
  fresh(adminUser.id);
  const gate = async (body: Record<string, unknown>) => {
    const res = await admin.post('/workspaces/' + ws + '/approval-policies', body);
    assert.equal(res.status, 201, JSON.stringify(res.json));
    return res.json;
  };
  const comments = (threadId: number) => all<{ id: number; content: string; creator: number }>(t.db,
    'SELECT id, content, creator FROM comments WHERE thread_id = ? AND system_message IS NULL ORDER BY id', threadId);
  return { t, admin, adminUser, ws, channelId, bob, carol, agentId, agentKey, agent, bearer, threadId: thread.json.thread.id as number, gate, comments, fresh };
}

const subscribeRelay = (db: Parameters<typeof run>[0], userId: number, token: string) =>
  run(db, "INSERT INTO push_subscriptions (id, user_id, kind, endpoint, keys, platform, created_at) VALUES ((SELECT coalesce(max(id), 0) + 1 FROM push_subscriptions), ?, 'relay', ?, '{}', 'ios', 0)", userId, token);

test('a gated agent post returns 202 with the approval, through REST and a compat re-dispatch, and writes nothing', async () => {
  const s = await setup();
  try {
    const ungated = await s.agent.post('/threads/' + s.threadId + '/comments', { content: 'before the gate' });
    assert.equal(ungated.status, 201, 'control: no policy, the agent posts');
    await s.gate({ channelId: s.channelId });
    const before = s.comments(s.threadId).length;

    const res = await s.agent.post('/threads/' + s.threadId + '/comments', { content: 'Ship it on Friday' });
    assert.equal(res.status, 202, JSON.stringify(res.json));
    assert.equal(res.json.object, 'approval');
    assert.equal(res.json.status, 'pending');
    assert.equal(res.json.kind, 'gated');
    assert.equal(res.json.threadId, s.threadId);
    assert.equal(res.json.command.operationId, 'createComment');
    assert.equal(res.json.command.body.content, 'Ship it on Friday');
    assert.match(res.json.commandHash, /^sha256:/);
    assert.equal(res.res.headers.get('location'), '/api/v1/approvals/' + res.json.id);
    assert.equal(s.comments(s.threadId).length, before, 'nothing posted yet');

    const viaCompat = await compatStyle(s.t.api).request('/compat/threads/' + s.threadId + '/comments', {
      method: 'POST', headers: { authorization: 'Bearer ' + s.agentKey, 'content-type': 'application/json' }, body: JSON.stringify({ content: 'via compat' }),
    });
    assert.equal(viaCompat.status, 202);
    const compatBody = await viaCompat.json() as { object: string; status: string; command: { body: { content: string } } };
    assert.equal(compatBody.object, 'approval');
    assert.equal(compatBody.command.body.content, 'via compat');

    const thread = await s.agent.post('/channels/' + s.channelId + '/threads', { title: 'New thread', content: 'by the agent' });
    assert.equal(thread.status, 202, 'a new thread in the gated channel waits too');
    assert.equal(thread.json.command.operationId, 'createThread');

    const human = await s.admin.post('/threads/' + s.threadId + '/comments', { content: 'people post as usual' });
    assert.equal(human.status, 201, 'the policy gates agents, not people');
    assert.equal(s.comments(s.threadId).length, before + 1);

    const row = one<{ operation_id: string; status: string; approval_id: number }>(s.t.db,
      'SELECT operation_id, status, approval_id FROM audit_log WHERE approval_id = ? ORDER BY id LIMIT 1', res.json.id);
    assert.deepEqual({ ...row }, { operation_id: 'createComment', status: 'pending_approval', approval_id: res.json.id }, 'the request is audited');
    const ev = one<{ audience: string }>(s.t.db, "SELECT audience FROM events WHERE type = 'approval.requested' AND object_id = ?", res.json.id);
    assert.ok(ev, 'approval.requested is in the event log');
    assert.ok((JSON.parse(ev.audience).users as number[]).includes(s.adminUser.id), 'approvers are in its audience');
  } finally {
    s.t.cleanup();
  }
});

test('a gated DM to a person waits for approval too', async () => {
  const s = await setup();
  try {
    const dm = await s.bob.client.post('/workspaces/' + s.ws + '/conversations', { userIds: [s.agentId, s.adminUser.id] });
    assert.equal(dm.status, 201, JSON.stringify(dm.json));
    const conversationId = dm.json.conversation.id as number;
    await s.gate({ conversationId, approvers: { users: [s.bob.user.id] } });
    const res = await s.agent.post('/conversations/' + conversationId + '/messages', { content: 'Your refund is ready' });
    assert.equal(res.status, 202, JSON.stringify(res.json));
    assert.equal(res.json.conversationId, conversationId);
  } finally {
    s.t.cleanup();
  }
});

test('approving posts the stored command once, even when the approval and a retry race', async () => {
  const s = await setup();
  try {
    await s.gate({ channelId: s.channelId });
    const req = await s.agent.post('/threads/' + s.threadId + '/comments', { content: 'The **exact** words' });
    assert.equal(req.status, 202);
    const approval = req.json;
    const before = s.comments(s.threadId).length;
    const decide = () => s.admin.post('/approvals/' + approval.id + '/decision', { decision: 'approve', commandHash: approval.commandHash });
    const [a, b] = await Promise.all([decide(), decide()]);
    assert.equal(a.status, 200, JSON.stringify(a.json));
    assert.equal(b.status, 200, JSON.stringify(b.json));
    const after = s.comments(s.threadId);
    assert.equal(after.length, before + 1, 'posted exactly once');
    const posted = after.at(-1)!;
    assert.equal(posted.content, approval.command.body.content, 'the posted text is the stored command');
    assert.equal(posted.creator, s.agentId, 'posted as the agent');
    const done = await s.admin.get('/approvals/' + approval.id);
    assert.equal(done.json.status, 'executed');
    assert.equal(done.json.decidedBy, s.adminUser.id);
    assert.equal(done.json.result.id, posted.id);
    assert.equal(one<{ ai: number }>(s.t.db, 'SELECT ai FROM comments WHERE id = ?', posted.id)!.ai, 1, 'with the AI badge');
    const exec = one<{ actor_user_id: number; approval_id: number }>(s.t.db,
      "SELECT actor_user_id, approval_id FROM audit_log WHERE operation_id = 'createComment' AND target_id = ?", posted.id);
    assert.deepEqual({ ...exec }, { actor_user_id: s.agentId, approval_id: approval.id }, 'the execution is audited as the agent, naming the approval');
    assert.equal((await decide()).status, 200, 'a later retry changes nothing');
    assert.equal(s.comments(s.threadId).length, before + 1);
    const types = all<{ type: string }>(s.t.db, "SELECT type FROM events WHERE type LIKE 'approval.%' AND object_id = ? ORDER BY seq", approval.id).map((r) => r.type);
    assert.deepEqual(types, ['approval.requested', 'approval.decided', 'approval.executed']);
  } finally {
    s.t.cleanup();
  }
});

test('an agent removed from the channel before approval leaves the approval failed, with nothing posted', async () => {
  const s = await setup();
  try {
    await s.gate({ channelId: s.channelId });
    const req = await s.agent.post('/threads/' + s.threadId + '/comments', { content: 'too late' });
    assert.equal(req.status, 202);
    const before = s.comments(s.threadId).length;
    run(s.t.db, 'DELETE FROM channel_members WHERE channel_id = ? AND user_id = ?', s.channelId, s.agentId);
    const res = await s.admin.post('/approvals/' + req.json.id + '/decision', { decision: 'approve', commandHash: req.json.commandHash });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(res.json.status, 'failed');
    assert.equal(res.json.result.problem.status, 404);
    assert.equal(s.comments(s.threadId).length, before, 'nothing posted');
  } finally {
    s.t.cleanup();
  }
});

test('a stale commandHash is refused and the approval stays pending', async () => {
  const s = await setup();
  try {
    await s.gate({ channelId: s.channelId });
    const req = await s.agent.post('/threads/' + s.threadId + '/comments', { content: 'v1' });
    const res = await s.admin.post('/approvals/' + req.json.id + '/decision', { decision: 'approve', commandHash: 'sha256:stale' });
    assert.equal(res.status, 409);
    assert.equal(res.json.code, 'command_changed');
    assert.equal((await s.admin.get('/approvals/' + req.json.id)).json.status, 'pending');
    const deny = await s.admin.post('/approvals/' + req.json.id + '/decision', { decision: 'deny', commandHash: req.json.commandHash, note: 'not yet' });
    assert.equal(deny.status, 200, 'control: the right hash is accepted');
    assert.equal(deny.json.status, 'denied');
  } finally {
    s.t.cleanup();
  }
});

test('only a fresh human session that is an approver, and not the requester, may decide', async () => {
  const s = await setup();
  try {
    await s.gate({ channelId: s.channelId });
    const req = await s.agent.post('/threads/' + s.threadId + '/comments', { content: 'decide me' });
    const url = '/approvals/' + req.json.id + '/decision';
    const body = { decision: 'approve', commandHash: req.json.commandHash };
    const legacy = (await s.admin.post('/me/tokens', { name: 'script' })).json.token as string;
    const tokens = {
      pat: s.t.mint(s.adminUser.id, { kind: 'pat', scopes: ['threads:read', 'threads:write', 'approvals:request'] }),
      agk: s.agentKey,
      oat: s.t.mint(s.adminUser.id, { kind: 'oat', scopes: ['threads:read', 'threads:write', 'approvals:request'] }),
      legacy,
    };
    for (const [kind, token] of Object.entries(tokens)) {
      const res = await s.bearer(token).post(url, body);
      assert.equal(res.status, 403, kind + ': ' + JSON.stringify(res.json));
    }
    const notApprover = await s.carol.client.post(url, body);
    assert.equal(notApprover.status, 403, 'a member who is not an approver');
    assert.equal(notApprover.json.code, 'not_an_approver');
    assert.equal((await s.admin.get('/approvals/' + req.json.id)).json.status, 'pending');

    const custom = await s.bob.client.post('/workspaces/' + s.ws + '/approvals', {
      title: 'Refund order 1042', command: { refund: 1042 }, approvers: { users: [s.bob.user.id, s.adminUser.id] },
    });
    assert.equal(custom.status, 202, JSON.stringify(custom.json));
    s.fresh(s.bob.user.id);
    const self = await s.bob.client.post('/approvals/' + custom.json.id + '/decision', { decision: 'approve', commandHash: custom.json.commandHash });
    assert.equal(self.status, 403, 'the requester');
    assert.equal(self.json.code, 'requester_cannot_decide');

    const clock = fakeClock();
    try {
      clock.tick(11 * 60_000);
      const stale = await s.admin.post(url, body);
      assert.equal(stale.status, 403, 'a session not re-authenticated in 10 minutes');
      assert.equal(stale.json.code, 'reauth_required');
      s.fresh(s.adminUser.id);
      const ok = await s.admin.post(url, body);
      assert.equal(ok.status, 200, 'control: the fresh admin session decides');
      assert.equal(ok.json.status, 'executed');
    } finally {
      clock.reset();
    }
  } finally {
    s.t.cleanup();
  }
});

test('a custom approval can be claimed once, after approval, by its requester', async () => {
  const s = await setup();
  try {
    const command = { action: 'deploy', service: 'docs', ref: 'abc123' };
    const req = await s.agent.post('/workspaces/' + s.ws + '/approvals', { title: 'Deploy docs', body: 'Ships the new search', command, threadId: s.threadId });
    assert.equal(req.status, 202, JSON.stringify(req.json));
    assert.equal(req.json.kind, 'custom');
    assert.deepEqual(req.json.command, command);
    const early = await s.agent.post('/approvals/' + req.json.id + '/claim');
    assert.equal(early.status, 409, 'not before it is approved');
    const ok = await s.admin.post('/approvals/' + req.json.id + '/decision', { decision: 'approve', commandHash: req.json.commandHash });
    assert.equal(ok.json.status, 'approved', 'a custom approval waits for its agent');
    const other = createAgentRecord(s.t.db, { workspaceId: s.ws, ownerId: s.bob.user.id, name: 'Other Bot', channelIds: [s.channelId] });
    const otherKey = s.t.mint(other, { kind: 'agk', workspaceId: s.ws, scopes: AGENT_SCOPES });
    assert.equal((await s.bearer(otherKey).post('/approvals/' + req.json.id + '/claim')).status, 404, 'another agent');
    const [a, b] = await Promise.all([s.agent.post('/approvals/' + req.json.id + '/claim'), s.agent.post('/approvals/' + req.json.id + '/claim')]);
    const statuses = [a.status, b.status].sort();
    assert.deepEqual(statuses, [200, 409], 'claimed exactly once');
    const won = a.status === 200 ? a : b;
    assert.deepEqual(won.json.command, command);
    assert.equal(won.json.executionKey, 'apr_' + req.json.id);
    assert.equal(won.json.approval.status, 'executing');
    const done = await s.agent.post('/approvals/' + req.json.id + '/result', { status: 'executed', result: { deployId: 7 } });
    assert.equal(done.status, 200, JSON.stringify(done.json));
    assert.equal(done.json.status, 'executed');
  } finally {
    s.t.cleanup();
  }
});

test('a pending approval expires after 24 hours', async () => {
  const clock = fakeClock();
  const s = await setup();
  try {
    await s.gate({ channelId: s.channelId });
    const req = await s.agent.post('/threads/' + s.threadId + '/comments', { content: 'expiring' });
    assert.equal(req.json.expiresAt - req.json.createdAt, 24 * 3600);
    clock.tick(23 * HOUR);
    assert.equal((await s.admin.get('/approvals/' + req.json.id)).json.status, 'pending', 'still pending at 23 h');
    clock.tick(HOUR + 1000);
    assert.equal((await s.admin.get('/approvals/' + req.json.id)).json.status, 'expired');
    s.fresh(s.adminUser.id);
    const late = await s.admin.post('/approvals/' + req.json.id + '/decision', { decision: 'approve', commandHash: req.json.commandHash });
    assert.equal(late.status, 409);
    assert.equal(late.json.code, 'approval_expired');
    assert.equal(s.comments(s.threadId).length, 0);
  } finally {
    clock.reset();
    s.t.cleanup();
  }
});

test('approvers get a push that opens the approval card', async () => {
  const s = await setup();
  try {
    pushes.splice(0);
    subscribeRelay(s.t.db, s.adminUser.id, 'admin-device');
    subscribeRelay(s.t.db, s.carol.user.id, 'carol-device');
    await s.gate({ channelId: s.channelId });
    const req = await s.agent.post('/threads/' + s.threadId + '/comments', { content: 'please look' });
    const push = await waitFor(() => pushes.find((p) => p.token === 'admin-device'));
    assert.ok(push, 'the approver got a push');
    assert.equal(push.url, s.t.config.publicUrl + '/w/' + s.ws + '/approvals/' + req.json.id);
    assert.equal(push.tag, 'approval-' + req.json.id);
    assert.match(push.title, /Docs Bot/);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(pushes.filter((p) => p.token === 'carol-device').length, 0, 'not to someone who is not an approver');
  } finally {
    s.t.cleanup();
  }
});

test("a webhook endpoint disabled after failures notifies its agent's owner", async () => {
  const s = await setup();
  try {
    pushes.splice(0);
    subscribeRelay(s.t.db, s.bob.user.id, 'bob-device');
    const ep = insertEndpoint(s.t.db, s.t.config, {
      workspaceId: s.ws, ownerUserId: s.agentId, url: 'https://93.184.215.14/hook', types: ['comment.created'], createdBy: s.bob.user.id,
      reach: { scopes: READ_SCOPES, channelIds: null },
    });
    enqueuePing(s.t.db, { id: ep.id, workspace_id: s.ws });
    const worker = createWebhookWorker(s.t.deps, { send: async () => ({ status: 410, headers: {} }), lookup: async () => [{ address: '93.184.215.14', family: 4 }] });
    assert.equal(await worker.tick(), 1);
    assert.equal(one<{ status: string }>(s.t.db, 'SELECT status FROM webhook_endpoints WHERE id = ?', ep.id)!.status, 'disabled');
    const push = await waitFor(() => pushes.find((p) => p.token === 'bob-device'));
    assert.ok(push, "the agent's owner got a push");
    assert.match(push.title, /Docs Bot/);
    assert.equal(push.url, s.t.config.publicUrl + '/w/' + s.ws + '/settings/agents');
  } finally {
    s.t.cleanup();
  }
});

test('approval policies are admin-only and session-only', async () => {
  const s = await setup();
  try {
    const member = await s.bob.client.post('/workspaces/' + s.ws + '/approval-policies', { channelId: s.channelId });
    assert.equal(member.status, 403, 'a member');
    const pat = s.t.mint(s.adminUser.id, { kind: 'pat', scopes: ['threads:write', 'approvals:request'] });
    assert.equal((await s.bearer(pat).post('/workspaces/' + s.ws + '/approval-policies', { channelId: s.channelId })).status, 403, 'a PAT');
    assert.equal((await s.agent.del('/approval-policies/1')).status, 403, 'an agent key');
    const policy = await s.gate({ channelId: s.channelId });
    const list = await s.admin.get('/workspaces/' + s.ws + '/approval-policies');
    assert.deepEqual(list.json.data.map((p: { id: number }) => p.id), [policy.id]);
    assert.equal((await s.admin.del('/approval-policies/' + policy.id)).status, 200);
    assert.equal((await s.agent.post('/threads/' + s.threadId + '/comments', { content: 'ungated again' })).status, 201);
  } finally {
    s.t.cleanup();
  }
});

const insertRun = (s: Awaited<ReturnType<typeof setup>>, status = 'working') => Number(run(s.t.db,
  "INSERT INTO runs (agent_id, workspace_id, trigger, trigger_key, source_type, source_id, thread_id, channel_id, status, generation, lease_until, created_at, updated_at) VALUES (?, ?, 'mention', ?, 'thread', ?, ?, ?, ?, 1, ?, ?, ?)",
  s.agentId, s.ws, 'test:' + Math.random(), s.threadId, s.threadId, s.channelId, status, now() + 600, now(), now()).lastInsertRowid);
const runOf = (s: Awaited<ReturnType<typeof setup>>, id: number) => one<{ status: string; trigger: string }>(s.t.db, 'SELECT status, trigger FROM runs WHERE id = ?', id)!;

test('a gated post inside a run leaves the run awaiting input, and the decision hands it back to the agent', async () => {
  const clock = fakeClock();
  const s = await setup();
  try {
    await s.gate({ channelId: s.channelId });
    const runId = insertRun(s);
    const req = await s.agent.req('POST', '/threads/' + s.threadId + '/comments', { content: 'in a run' }, { 'hidoki-run': runId + ';gen=1' });
    assert.equal(req.status, 202, JSON.stringify(req.json));
    assert.equal(runOf(s, runId).status, 'awaiting_input');
    clock.tick(2 * HOUR);
    s.fresh(s.adminUser.id);
    const ok = await s.admin.post('/approvals/' + req.json.id + '/decision', { decision: 'approve', commandHash: req.json.commandHash });
    assert.equal(ok.json.status, 'executed', 'a lease that lapsed while a person decided does not block the approved post: ' + JSON.stringify(ok.json));
    assert.equal(s.comments(s.threadId).at(-1)!.content, 'in a run');
    assert.equal(runOf(s, runId).status, 'pending', 'the run is back for the agent to claim');
    const input = all<{ type: string }>(s.t.db, "SELECT type FROM events WHERE type = 'run.input' AND object_id = ?", runId);
    assert.equal(input.length, 1, 'the decision arrives as input on that run');
  } finally {
    clock.reset();
    s.t.cleanup();
  }
});

test("an approval from a run someone stopped fails instead of posting", async () => {
  const s = await setup();
  try {
    await s.gate({ channelId: s.channelId });
    const runId = insertRun(s);
    const req = await s.agent.req('POST', '/threads/' + s.threadId + '/comments', { content: 'stopped' }, { 'hidoki-run': runId + ';gen=1' });
    assert.equal(req.status, 202);
    run(s.t.db, 'UPDATE runs SET cancel_requested_at = ? WHERE id = ?', now(), runId);
    const res = await s.admin.post('/approvals/' + req.json.id + '/decision', { decision: 'approve', commandHash: req.json.commandHash });
    assert.equal(res.json.status, 'failed');
    assert.equal(res.json.result.problem.code, 'stale_run');
    assert.equal(s.comments(s.threadId).length, 0);
  } finally {
    s.t.cleanup();
  }
});

test('deciding a custom approval made outside a run starts one approval run for the agent', async () => {
  const s = await setup();
  try {
    const req = await s.agent.post('/workspaces/' + s.ws + '/approvals', { title: 'Refund', command: { refund: 1 }, threadId: s.threadId });
    const decide = () => s.admin.post('/approvals/' + req.json.id + '/decision', { decision: 'approve', commandHash: req.json.commandHash });
    assert.equal((await decide()).json.status, 'approved');
    await decide();
    const runs = all<{ trigger: string; source_type: string; source_id: number }>(s.t.db, 'SELECT trigger, source_type, source_id FROM runs WHERE agent_id = ?', s.agentId);
    assert.deepEqual(runs.map((r) => ({ ...r })), [{ trigger: 'approval', source_type: 'approval', source_id: req.json.id }]);
  } finally {
    s.t.cleanup();
  }
});

test('edits and moves into a gated place wait for approval too, and run as approved', async () => {
  const s = await setup();
  try {
    run(s.t.db, "UPDATE workspace_users SET role = 'USER' WHERE user_id = ?", s.agentId);
    const other = await s.admin.post('/workspaces/' + s.ws + '/channels', { name: 'drafts' });
    const draftsId = other.json.channel.id as number;
    run(s.t.db, 'INSERT INTO channel_members (channel_id, user_id, joined_at) VALUES (?, ?, 0)', draftsId, s.agentId);
    const comment = await s.agent.post('/threads/' + s.threadId + '/comments', { content: 'innocuous' });
    assert.equal(comment.status, 201);
    const own = await s.agent.post('/channels/' + draftsId + '/threads', { title: 'Mine', content: 'plain' });
    assert.equal(own.status, 201);
    const ownThreadInGated = await s.agent.post('/channels/' + s.channelId + '/threads', { title: 'Gated later', content: 'old' });
    assert.equal(ownThreadInGated.status, 201);
    await s.gate({ channelId: s.channelId });

    const edit = await s.agent.patch('/comments/' + comment.json.id, { content: 'something else entirely' });
    assert.equal(edit.status, 202, 'an edit in a gated channel waits: ' + JSON.stringify(edit.json));
    assert.equal(edit.json.command.operationId, 'updateComment');
    assert.equal(one<{ content: string }>(s.t.db, 'SELECT content FROM comments WHERE id = ?', comment.json.id)!.content, 'innocuous');
    const retitle = await s.agent.patch('/threads/' + ownThreadInGated.json.id, { content: 'new body' });
    assert.equal(retitle.status, 202, 'a thread edit waits');
    const move = await s.agent.post('/threads/' + own.json.id + '/move', { channelId: s.channelId });
    assert.equal(move.status, 202, 'a move into a gated channel waits: ' + JSON.stringify(move.json));
    assert.equal(one<{ channel_id: number }>(s.t.db, 'SELECT channel_id FROM threads WHERE id = ?', own.json.id)!.channel_id, draftsId);

    const ok = await s.admin.post('/approvals/' + edit.json.id + '/decision', { decision: 'approve', commandHash: edit.json.commandHash });
    assert.equal(ok.json.status, 'executed', JSON.stringify(ok.json));
    assert.equal(one<{ content: string }>(s.t.db, 'SELECT content FROM comments WHERE id = ?', comment.json.id)!.content, 'something else entirely');
    const moved = await s.admin.post('/approvals/' + move.json.id + '/decision', { decision: 'approve', commandHash: move.json.commandHash });
    assert.equal(moved.json.status, 'executed', JSON.stringify(moved.json));
    assert.equal(one<{ channel_id: number }>(s.t.db, 'SELECT channel_id FROM threads WHERE id = ?', own.json.id)!.channel_id, s.channelId);
    const reader = s.bearer(s.t.mint(s.agentId, { kind: 'agk', workspaceId: s.ws, scopes: [...AGENT_SCOPES, 'inbox:write'] }));
    const read = await reader.post('/threads/' + s.threadId + '/read', {});
    assert.ok(read.status < 300, 'marking a thread read in a gated channel is not gated: ' + read.status + ' ' + JSON.stringify(read.json));
  } finally {
    s.t.cleanup();
  }
});

test("listing as an approver keeps to what the caller can see and the credential's channels", async () => {
  const s = await setup();
  try {
    await s.gate({ channelId: s.channelId });
    const req = await s.agent.post('/threads/' + s.threadId + '/comments', { content: 'listed' });
    assert.equal(req.status, 202);
    const other = await s.admin.post('/workspaces/' + s.ws + '/channels', { name: 'elsewhere' });
    const open = s.t.mint(s.adminUser.id, { kind: 'pat', scopes: ['approvals:request'] });
    const narrow = s.t.mint(s.adminUser.id, { kind: 'pat', scopes: ['approvals:request'], channelIds: [other.json.channel.id] });
    const url = '/workspaces/' + s.ws + '/approvals?role=approver&status=pending';
    assert.deepEqual((await s.bearer(open).get(url)).json.data.map((a: { id: number }) => a.id), [req.json.id], 'control');
    assert.deepEqual((await s.bearer(narrow).get(url)).json.data, [], 'a channel-limited credential');
  } finally {
    s.t.cleanup();
  }
});

test("policies and approvals don't reach places the admin or the approvers can't see", async () => {
  const s = await setup();
  try {
    const dm = await s.bob.client.post('/workspaces/' + s.ws + '/conversations', { userIds: [s.agentId] });
    const hidden = await s.admin.post('/workspaces/' + s.ws + '/approval-policies', { conversationId: dm.json.conversation.id });
    assert.equal(hidden.status, 404, "an admin can't gate a DM they aren't in");
    const custom = await s.agent.post('/workspaces/' + s.ws + '/approvals', { title: 'Private', command: { x: 1 }, conversationId: dm.json.conversation.id, approvers: { users: [s.bob.user.id] } });
    assert.equal(custom.status, 202, JSON.stringify(custom.json));
    assert.equal((await s.admin.get('/approvals/' + custom.json.id)).status, 404, "an admin doesn't see an approval in a DM they aren't in");
    assert.equal((await s.bob.client.get('/approvals/' + custom.json.id)).status, 200, 'control: the approver in the DM does');
    const blind = await s.agent.post('/workspaces/' + s.ws + '/approvals', { title: 'Private', command: { x: 1 }, conversationId: dm.json.conversation.id, approvers: { users: [s.carol.user.id] } });
    assert.equal(blind.status, 422, "a named approver who can't see the conversation");
    const priv = await s.admin.post('/workspaces/' + s.ws + '/channels', { name: 'secret', public: false });
    const named = await s.admin.post('/workspaces/' + s.ws + '/approval-policies', { channelId: priv.json.channel.id, approvers: { users: [s.carol.user.id] } });
    assert.equal(named.status, 422, "a policy naming someone who can't see the channel");
  } finally {
    s.t.cleanup();
  }
});

async function moveSetup() {
  const s = await setup();
  run(s.t.db, "UPDATE workspace_users SET role = 'USER' WHERE user_id = ?", s.agentId);
  const make = async (name: string, isPublic = true) => {
    const res = await s.admin.post('/workspaces/' + s.ws + '/channels', { name, public: isPublic });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    const id = res.json.channel.id as number;
    run(s.t.db, 'INSERT OR IGNORE INTO channel_members (channel_id, user_id, joined_at) VALUES (?, ?, 0)', id, s.agentId);
    return id;
  };
  const drafts = await make('drafts');
  const general = one<{ name: string }>(s.t.db, 'SELECT name FROM channels WHERE id = ?', s.channelId)!.name;
  const thread = await s.agent.post('/channels/' + drafts + '/threads', { title: 'Mine', content: 'plain' });
  assert.equal(thread.status, 201);
  return { ...s, make, drafts, general, moved: thread.json.id as number };
}

test('a move between two gated channels is keyed on the destination and needs an approver of both', async () => {
  const s = await moveSetup();
  try {
    await s.gate({ channelId: s.drafts, approvers: { users: [s.bob.user.id] } });
    const dest = await s.gate({ channelId: s.channelId, approvers: { users: [s.bob.user.id, s.carol.user.id] } });
    const req = await s.agent.post('/threads/' + s.moved + '/move', { channelId: s.channelId });
    assert.equal(req.status, 202, JSON.stringify(req.json));
    assert.equal(one<{ policy_id: number }>(s.t.db, 'SELECT policy_id FROM approvals WHERE id = ?', req.json.id)!.policy_id, dest.id, 'keyed on the destination');
    assert.equal(req.json.title, 'Docs Bot wants to move "Mine" from #drafts to #' + s.general);
    assert.equal(req.json.channelId, s.drafts, 'the card sits where the thread is now');
    s.fresh(s.carol.user.id);
    s.fresh(s.bob.user.id);
    const carol = await s.carol.client.post('/approvals/' + req.json.id + '/decision', { decision: 'approve', commandHash: req.json.commandHash });
    assert.equal(carol.status, 403, "an approver of the destination only can't approve a move out of a gated channel");
    const bob = await s.bob.client.post('/approvals/' + req.json.id + '/decision', { decision: 'approve', commandHash: req.json.commandHash });
    assert.equal(bob.json.status, 'executed', JSON.stringify(bob.json));
    assert.equal(one<{ channel_id: number }>(s.t.db, 'SELECT channel_id FROM threads WHERE id = ?', s.moved)!.channel_id, s.channelId);
  } finally {
    s.t.cleanup();
  }
});

test('a move out of a gated channel names its real source and destination', async () => {
  const s = await moveSetup();
  try {
    const policy = await s.gate({ channelId: s.drafts });
    const req = await s.agent.post('/threads/' + s.moved + '/move', { channelId: s.channelId });
    assert.equal(req.status, 202, JSON.stringify(req.json));
    assert.equal(one<{ policy_id: number }>(s.t.db, 'SELECT policy_id FROM approvals WHERE id = ?', req.json.id)!.policy_id, policy.id);
    assert.equal(req.json.title, 'Docs Bot wants to move "Mine" from #drafts to #' + s.general);
    assert.equal(req.json.command.body.channelId, s.channelId);
  } finally {
    s.t.cleanup();
  }
});

test("a move's destination is named only to approvers who can see it", async () => {
  const s = await moveSetup();
  try {
    const secret = await s.make('secret-plans', false);
    await s.gate({ channelId: s.drafts, approvers: { users: [s.bob.user.id], admins: true } });
    const req = await s.agent.post('/threads/' + s.moved + '/move', { channelId: secret });
    assert.equal(req.status, 202, JSON.stringify(req.json));
    const asAdmin = await s.admin.get('/approvals/' + req.json.id);
    assert.equal(asAdmin.json.title, 'Docs Bot wants to move "Mine" from #drafts to #secret-plans', 'control: the admin is in the channel');
    const asBob = await s.bob.client.get('/approvals/' + req.json.id);
    assert.equal(asBob.status, 200);
    assert.equal(asBob.json.title, 'Docs Bot wants to move "Mine" from #drafts to a channel you can\'t see');
    assert.ok(!JSON.stringify(asBob.json).includes('secret-plans'), 'nowhere in the body');
    const listed = await s.bob.client.get('/workspaces/' + s.ws + '/approvals?role=approver');
    assert.ok(!JSON.stringify(listed.json).includes('secret-plans'), 'nor in the list');
  } finally {
    s.t.cleanup();
  }
});

test('an approved command is refused if the policy that gated it changed before it ran', async () => {
  const s = await moveSetup();
  try {
    const dest = await s.gate({ channelId: s.channelId });
    const req = await s.agent.post('/threads/' + s.moved + '/move', { channelId: s.channelId });
    assert.equal(req.status, 202);
    assert.equal((await s.admin.del('/approval-policies/' + dest.id)).status, 200);
    await s.gate({ channelId: s.channelId, approvers: { users: [s.bob.user.id] } });
    const res = await s.admin.post('/approvals/' + req.json.id + '/decision', { decision: 'approve', commandHash: req.json.commandHash });
    assert.equal(res.json.status, 'failed', JSON.stringify(res.json));
    assert.equal(res.json.result.problem.code, 'policy_changed');
    assert.equal(one<{ channel_id: number }>(s.t.db, 'SELECT channel_id FROM threads WHERE id = ?', s.moved)!.channel_id, s.drafts, 'not moved');
  } finally {
    s.t.cleanup();
  }
});
