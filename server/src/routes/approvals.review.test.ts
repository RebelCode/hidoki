import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeApiApp } from '../api/testkit.ts';
import { all, now, one, run } from '../db/db.ts';
import { createAgentRecord } from '../services/agents.ts';
import { pruneApprovals, sweepApprovals } from '../services/approvals.ts';
import { Viewer, type EventRow } from '../services/event-log.ts';
import { thinBody } from '../services/webhook-delivery.ts';
import { Client, inviteUser, setupAdmin } from '../testing.ts';

// Review fixes for approvals (phase 1): reused DMs, conversation edits, execution keys, the
// execution's audit row, custom cards in gated places, move cards, recovery and pruning.

const AGENT_SCOPES = ['threads:read', 'threads:write', 'messages:read', 'messages:write', 'approvals:request', 'events:read'];

async function setup() {
  const t = makeApiApp();
  const { admin, user: adminUser, workspace } = await setupAdmin(t as any);
  const ws = workspace.id as number;
  const channelId = one<{ id: number }>(t.db, 'SELECT id FROM channels WHERE workspace_id = ? ORDER BY id LIMIT 1', ws)!.id;
  const bob = await inviteUser(t as any, admin, ws, 'bob@example.com', 'USER');
  const carol = await inviteUser(t as any, admin, ws, 'carol@example.com', 'USER');
  const agentId = createAgentRecord(t.db, { workspaceId: ws, ownerId: bob.user.id, name: 'Docs Bot', channelIds: [channelId] });
  run(t.db, "UPDATE workspace_users SET role = 'USER' WHERE user_id = ?", agentId);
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
  const fresh = (userId: number) => run(t.db, 'UPDATE sessions SET reauth_at = ? WHERE user_id = ?', now(), userId);
  fresh(adminUser.id);
  const gate = async (body: Record<string, unknown>) => {
    const res = await admin.post('/workspaces/' + ws + '/approval-policies', body);
    assert.equal(res.status, 201, JSON.stringify(res.json));
    return res.json;
  };
  const comments = (threadId: number) => all<{ id: number; content: string; creator: number }>(t.db,
    'SELECT id, content, creator FROM comments WHERE thread_id = ? AND system_message IS NULL ORDER BY id', threadId);
  const approve = (a: { id: number; commandHash: string }, who = admin) => who.post('/approvals/' + a.id + '/decision', { decision: 'approve', commandHash: a.commandHash });
  return { t, admin, adminUser, ws, channelId, bob, carol, agentId, agentKey, agent, bearer, threadId: thread.json.thread.id as number, gate, comments, fresh, approve };
}

// A DM between the admin and the agent, gated by the admin.
async function gatedDm(s: Awaited<ReturnType<typeof setup>>) {
  const dm = await s.admin.post('/workspaces/' + s.ws + '/conversations', { userIds: [s.agentId] });
  assert.equal(dm.status, 201, JSON.stringify(dm.json));
  const conversationId = dm.json.conversation.id as number;
  await s.gate({ conversationId });
  return conversationId;
}

const agentMessages = (s: Awaited<ReturnType<typeof setup>>, conversationId: number) => all<{ content: string }>(s.t.db,
  'SELECT content FROM conversation_messages WHERE conversation_id = ? AND creator = ? AND system_message IS NULL', conversationId, s.agentId);

test('starting a conversation that reuses a gated DM refuses to post its content', async () => {
  const s = await setup();
  try {
    const conversationId = await gatedDm(s);
    const reopen = await s.agent.post('/workspaces/' + s.ws + '/conversations', { userIds: [s.adminUser.id] });
    assert.equal(reopen.status, 200, 'control: reopening the DM without content is fine: ' + JSON.stringify(reopen.json));
    assert.equal(reopen.json.conversation.id, conversationId);

    const res = await s.agent.post('/workspaces/' + s.ws + '/conversations', { userIds: [s.adminUser.id], content: 'Your refund is ready' });
    assert.equal(res.status, 409, JSON.stringify(res.json));
    assert.equal(res.json.code, 'approval_required');
    assert.deepEqual(agentMessages(s, conversationId), [], 'nothing posted');

    const human = await s.admin.post('/workspaces/' + s.ws + '/conversations', { userIds: [s.agentId], content: 'people post as usual' });
    assert.equal(human.status, 200, JSON.stringify(human.json));
  } finally {
    s.t.cleanup();
  }
});

test("renaming a gated DM, or adding people to it, waits for approval", async () => {
  const s = await setup();
  try {
    const conversationId = await gatedDm(s);
    const rename = await s.agent.patch('/conversations/' + conversationId, { title: 'Refunds' });
    assert.equal(rename.status, 202, JSON.stringify(rename.json));
    assert.equal(rename.json.command.operationId, 'updateConversation');
    assert.equal(rename.json.conversationId, conversationId);
    assert.equal(rename.json.title, 'Docs Bot wants to rename a conversation');
    assert.equal(one<{ title: string | null }>(s.t.db, 'SELECT title FROM conversations WHERE id = ?', conversationId)!.title, null, 'not renamed yet');

    const add = await s.agent.post('/conversations/' + conversationId + '/users', { userIds: [s.carol.user.id] });
    assert.equal(add.status, 202, JSON.stringify(add.json));
    assert.equal(add.json.command.operationId, 'addConversationUsers');
    assert.ok(!one(s.t.db, 'SELECT 1 FROM conversation_users WHERE conversation_id = ? AND user_id = ?', conversationId, s.carol.user.id), 'nobody added yet');

    const ok = await s.approve(rename.json);
    assert.equal(ok.json.status, 'executed', JSON.stringify(ok.json));
    assert.equal(one<{ title: string | null }>(s.t.db, 'SELECT title FROM conversations WHERE id = ?', conversationId)!.title, 'Refunds');
    const added = await s.approve(add.json);
    assert.equal(added.json.status, 'executed', JSON.stringify(added.json));
    assert.ok(one(s.t.db, 'SELECT 1 FROM conversation_users WHERE conversation_id = ? AND user_id = ?', conversationId, s.carol.user.id));
  } finally {
    s.t.cleanup();
  }
});

test("a client can't take an approval's execution key as its own Idempotency-Key", async () => {
  const s = await setup();
  try {
    await s.gate({ channelId: s.channelId });
    const req = await s.agent.post('/threads/' + s.threadId + '/comments', { content: 'gated words' });
    assert.equal(req.status, 202);
    const squat = await s.agent.req('POST', '/workspaces/' + s.ws + '/approvals', { title: 'Squat', command: { x: 1 } }, { 'idempotency-key': 'apr_' + req.json.id });
    assert.equal(squat.status, 400, JSON.stringify(squat.json));
    assert.equal(squat.json.code, 'invalid_idempotency_key');
    const control = await s.agent.req('POST', '/workspaces/' + s.ws + '/approvals', { title: 'Fine', command: { x: 1 } }, { 'idempotency-key': 'my-key-1' });
    assert.equal(control.status, 202, 'control: an ordinary key works');
    const before = s.comments(s.threadId).length;
    const ok = await s.approve(req.json);
    assert.equal(ok.json.status, 'executed', JSON.stringify(ok.json));
    assert.equal(s.comments(s.threadId).length, before + 1, 'the approved comment was really posted');
  } finally {
    s.t.cleanup();
  }
});

test("the execution's audit row doesn't carry the approver's connection", async () => {
  const s = await setup();
  try {
    await s.gate({ channelId: s.channelId });
    const req = await s.agent.post('/threads/' + s.threadId + '/comments', { content: 'audited' });
    assert.equal(req.status, 202);
    const ok = await s.admin.req('POST', '/approvals/' + req.json.id + '/decision', { decision: 'approve', commandHash: req.json.commandHash },
      { 'user-agent': 'ApproverBrowser/1.0', 'idempotency-key': 'decide-1' });
    assert.equal(ok.json.status, 'executed', JSON.stringify(ok.json));
    const decision = one<{ user_agent: string | null }>(s.t.db, "SELECT user_agent FROM audit_log WHERE operation_id = 'decideApproval' AND approval_id = ?", req.json.id);
    assert.equal(decision?.user_agent, 'ApproverBrowser/1.0', 'control: the decision row has the approver\'s user agent');
    const exec = one<{ user_agent: string | null; ip: string | null; idempotency_key: string | null; actor_user_id: number }>(s.t.db,
      "SELECT user_agent, ip, idempotency_key, actor_user_id FROM audit_log WHERE operation_id = 'createComment' AND approval_id = ? AND status != 'pending_approval'", req.json.id);
    assert.ok(exec, 'the execution is audited');
    assert.equal(exec.actor_user_id, s.agentId);
    assert.deepEqual([exec.user_agent, exec.ip, exec.idempotency_key], [null, null, null]);
  } finally {
    s.t.cleanup();
  }
});

test("a custom approval in a gated place shows its text only to the people deciding it", async () => {
  const s = await setup();
  try {
    const ask = (threadId: number) => s.agent.post('/workspaces/' + s.ws + '/approvals', {
      title: 'Announce the launch', body: 'We ship on Friday', command: { post: 'We ship on Friday' }, threadId, approvers: { users: [s.bob.user.id] },
    });
    const open = await ask(s.threadId);
    assert.equal(open.status, 202, JSON.stringify(open.json));
    const seen = await s.carol.client.get('/approvals/' + open.json.id);
    assert.equal(seen.json.body, 'We ship on Friday', 'control: an ungated place shows it');

    await s.gate({ channelId: s.channelId });
    const gated = await ask(s.threadId);
    assert.equal(gated.status, 202, JSON.stringify(gated.json));
    const asCarol = await s.carol.client.get('/approvals/' + gated.json.id);
    assert.equal(asCarol.status, 200);
    assert.equal(asCarol.json.title, 'Docs Bot is asking for approval');
    assert.equal(asCarol.json.body, null);
    assert.equal(asCarol.json.command, null);
    assert.ok(!JSON.stringify(asCarol.json).includes('Friday'), 'nowhere in the body');
    const list = await s.carol.client.get('/workspaces/' + s.ws + '/approvals');
    assert.ok(!JSON.stringify(list.json).includes('Friday'), 'nor in the list');
    const asBob = await s.bob.client.get('/approvals/' + gated.json.id);
    assert.equal(asBob.json.body, 'We ship on Friday', 'the approver reads it');
    assert.equal(gated.json.body, 'We ship on Friday', 'and so does the agent');
  } finally {
    s.t.cleanup();
  }
});

async function moveSetup() {
  const s = await setup();
  const make = async (name: string, isPublic = true) => {
    const res = await s.admin.post('/workspaces/' + s.ws + '/channels', { name, public: isPublic });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    const id = res.json.channel.id as number;
    run(s.t.db, 'INSERT OR IGNORE INTO channel_members (channel_id, user_id, joined_at) VALUES (?, ?, 0)', id, s.agentId);
    return id;
  };
  const drafts = await make('drafts');
  const thread = await s.agent.post('/channels/' + drafts + '/threads', { title: 'Mine', content: 'plain' });
  assert.equal(thread.status, 201);
  return { ...s, make, drafts, moved: thread.json.id as number };
}

test("a move card names its source only to someone who can see it, and the stored title names none", async () => {
  const s = await moveSetup();
  try {
    const hidden = await s.make('hidden-source', false);
    const t = await s.agent.post('/channels/' + hidden + '/threads', { title: 'Covert plan', content: 'x' });
    assert.equal(t.status, 201, JSON.stringify(t.json));
    await s.gate({ channelId: hidden });
    const req = await s.agent.post('/threads/' + t.json.id + '/move', { channelId: s.channelId });
    assert.equal(req.status, 202, JSON.stringify(req.json));
    assert.match(req.json.title, /from #hidden-source/, 'control: the agent sees its source');
    const stored = one<{ title: string }>(s.t.db, 'SELECT title FROM approvals WHERE id = ?', req.json.id)!.title;
    assert.ok(!stored.includes('hidden-source'), 'the stored title names no source: ' + stored);
    const asOwner = await s.bob.client.get('/approvals/' + req.json.id);
    assert.equal(asOwner.status, 200, 'the agent\'s owner sees the request');
    assert.ok(!JSON.stringify(asOwner.json).includes('hidden-source'), 'but not the source it can\'t see: ' + asOwner.json.title);
    assert.ok(!JSON.stringify(asOwner.json).includes('Covert plan'), 'nor the thread in it');
  } finally {
    s.t.cleanup();
  }
});

test("someone who sees only a move's destination gets the card without the thread, its place, the note or the result", async () => {
  const s = await moveSetup();
  try {
    const hidden = await s.make('hidden-source', false);
    const t = await s.agent.post('/channels/' + hidden + '/threads', { title: 'Covert plan', content: 'x' });
    assert.equal(t.status, 201, JSON.stringify(t.json));
    await s.gate({ channelId: hidden });
    const req = await s.agent.post('/threads/' + t.json.id + '/move', { channelId: s.channelId });
    assert.equal(req.status, 202, JSON.stringify(req.json));
    assert.equal(req.json.threadId, t.json.id, 'control: the agent gets the full card');
    const denied = await s.admin.post('/approvals/' + req.json.id + '/decision', { decision: 'deny', commandHash: req.json.commandHash, note: 'not into general' });
    assert.equal(denied.status, 200, JSON.stringify(denied.json));
    assert.equal(denied.json.note, 'not into general', 'control: the approver reads the note');

    const redacted = (a: any, where: string) => {
      assert.equal(a.id, req.json.id, where);
      for (const field of ['command', 'threadId', 'channelId', 'note', 'result']) assert.equal(a[field], null, where + ': ' + field);
      for (const secret of ['hidden-source', 'Covert plan', 'not into general', String(hidden)]) {
        assert.ok(!JSON.stringify({ ...a, id: 0, workspaceId: 0, requestedBy: 0, createdAt: 0, expiresAt: 0, decidedAt: 0, decidedBy: 0, commandHash: '' }).includes(secret), where + ' leaks ' + secret);
      }
    };
    const asOwner = await s.bob.client.get('/approvals/' + req.json.id);
    assert.equal(asOwner.status, 200);
    redacted(asOwner.json, 'GET');
    const listed = (await s.bob.client.get('/workspaces/' + s.ws + '/approvals')).json.data.find((a: any) => a.id === req.json.id);
    redacted(listed, 'list');

    const viewer = new Viewer(s.t.db, { userId: s.bob.user.id, credential: { id: null, kind: 'session', userId: s.bob.user.id, workspaceId: null, clientId: null,
      grantId: null, scopes: [], channelIds: null, resources: ['api'], legacy: false, apiVersion: null, tokenHash: '' } });
    const seen = all<EventRow>(s.t.db, "SELECT * FROM events WHERE type LIKE 'approval.%' AND object_id = ? ORDER BY seq", req.json.id).filter((r) => viewer.allows(r));
    assert.deepEqual(seen.map((r) => r.type), ['approval.requested', 'approval.decided'], 'the owner still hears about it');
    for (const r of seen) {
      assert.equal(r.thread_id, null, r.type);
      assert.equal(r.channel_id, null, r.type);
      const hook = JSON.parse(thinBody(r));
      assert.deepEqual(Object.keys(hook.data), ['object'], 'the webhook body names only the approval');
    }
  } finally {
    s.t.cleanup();
  }
});

test('an approved move is refused if the source policy changed, even with the destination policy unchanged', async () => {
  const s = await moveSetup();
  try {
    await s.gate({ channelId: s.channelId });
    const req = await s.agent.post('/threads/' + s.moved + '/move', { channelId: s.channelId });
    assert.equal(req.status, 202);
    await s.gate({ channelId: s.drafts });
    const res = await s.approve(req.json);
    assert.equal(res.json.status, 'failed', 'a source gated after the request: ' + JSON.stringify(res.json));
    assert.equal(res.json.result.problem.code, 'policy_changed');
    assert.equal(one<{ channel_id: number }>(s.t.db, 'SELECT channel_id FROM threads WHERE id = ?', s.moved)!.channel_id, s.drafts, 'not moved');

    const again = await s.agent.post('/threads/' + s.moved + '/move', { channelId: s.channelId });
    assert.equal(again.status, 202);
    const src = one<{ id: number }>(s.t.db, 'SELECT id FROM approval_policies WHERE channel_id = ?', s.drafts)!;
    assert.equal((await s.admin.del('/approval-policies/' + src.id)).status, 200);
    const res2 = await s.approve(again.json);
    assert.equal(res2.json.status, 'failed', 'a source policy removed after the request: ' + JSON.stringify(res2.json));
    assert.equal(res2.json.result.problem.code, 'policy_changed');

    const third = await s.agent.post('/threads/' + s.moved + '/move', { channelId: s.channelId });
    const res3 = await s.approve(third.json);
    assert.equal(res3.json.status, 'executed', 'control: unchanged policies run: ' + JSON.stringify(res3.json));
  } finally {
    s.t.cleanup();
  }
});

test('approved and stuck gated approvals are run by the sweep, once', async () => {
  const s = await setup();
  try {
    await s.gate({ channelId: s.channelId });
    const a = await s.agent.post('/threads/' + s.threadId + '/comments', { content: 'approved before a crash' });
    const b = await s.agent.post('/threads/' + s.threadId + '/comments', { content: 'stuck mid-execution' });
    const c = await s.agent.post('/threads/' + s.threadId + '/comments', { content: 'still pending' });
    const t0 = now();
    run(s.t.db, "UPDATE approvals SET status = 'approved', decided_by = ?, decided_at = ? WHERE id = ?", s.adminUser.id, t0, a.json.id);
    run(s.t.db, "UPDATE approvals SET status = 'executing', decided_by = ?, decided_at = ?, executing_at = ? WHERE id = ?", s.adminUser.id, t0, t0 - 600, b.json.id);
    const before = s.comments(s.threadId).length;
    await sweepApprovals(s.t.deps);
    await sweepApprovals(s.t.deps);
    const status = (id: number) => one<{ status: string }>(s.t.db, 'SELECT status FROM approvals WHERE id = ?', id)!.status;
    assert.deepEqual([status(a.json.id), status(b.json.id), status(c.json.id)], ['executed', 'executed', 'pending']);
    assert.deepEqual(s.comments(s.threadId).slice(before).map((x) => x.content).sort(), ['approved before a crash', 'stuck mid-execution']);
  } finally {
    s.t.cleanup();
  }
});

test('finished approvals are pruned in indexed batches; open ones stay', async () => {
  const s = await setup();
  try {
    const t0 = now();
    const insert = (status: string, finishedAt: number | null) => Number(run(s.t.db,
      "INSERT INTO approvals (workspace_id, requested_by, kind, title, command, command_hash, approvers, status, expires_at, finished_at, created_at, updated_at) VALUES (?, ?, 'custom', 'x', '{}', 'h', '{}', ?, ?, ?, ?, ?)",
      s.ws, s.agentId, status, t0, finishedAt, t0 - 90 * 86400, t0).lastInsertRowid);
    const old = ['executed', 'denied', 'expired', 'cancelled', 'failed'].map((st) => insert(st, t0 - 40 * 86400));
    const recent = insert('executed', t0 - 86400);
    const open = [insert('pending', null), insert('approved', null)];
    const removed = pruneApprovals(s.t.db, t0, { batchSize: 2 });
    assert.equal(removed, old.length);
    const left = all<{ id: number }>(s.t.db, 'SELECT id FROM approvals ORDER BY id').map((r) => r.id);
    assert.deepEqual(left, [recent, ...open]);
    const plan = all<{ detail: string }>(s.t.db, 'EXPLAIN QUERY PLAN SELECT id FROM approvals WHERE finished_at IS NOT NULL AND finished_at < ? ORDER BY finished_at LIMIT 10', t0)
      .map((r) => r.detail).join(' ');
    assert.match(plan, /USING (COVERING )?INDEX approvals_finished/);
  } finally {
    s.t.cleanup();
  }
});

test("an agent's bulk move waits for approval when a policy gates the destination or a source, and needs every policy's approvers", async () => {
  const s = await moveSetup();
  try {
    const channelOf = (id: number) => one<{ channel_id: number }>(s.t.db, 'SELECT channel_id FROM threads WHERE id = ?', id)!.channel_id;
    const open = await s.make('open');
    const loose = await s.agent.post('/threads/bulk-move', { threadIds: [s.moved], channelId: open });
    assert.equal(loose.status, 200, 'control: no policy, the batch moves: ' + JSON.stringify(loose.json));
    assert.equal(channelOf(s.moved), open);

    await s.gate({ channelId: s.channelId });
    const single = await s.agent.post('/threads/' + s.moved + '/move', { channelId: s.channelId });
    assert.equal(single.status, 202, 'control: the single move waits for approval');
    assert.equal(channelOf(s.moved), open, 'and stays put');
    const into = await s.agent.post('/threads/bulk-move', { threadIds: [s.moved], channelId: s.channelId });
    assert.equal(into.status, 202, JSON.stringify(into.json));
    assert.equal(into.json.command.operationId, 'bulkMoveThreads');
    assert.equal(channelOf(s.moved), open, 'not moved into the gated channel');

    const inside = await s.agent.post('/channels/' + s.drafts + '/threads', { title: 'Gated source', content: 'x' });
    await s.gate({ channelId: s.drafts });
    const out = await s.agent.post('/threads/bulk-move', { threadIds: [inside.json.id, s.moved], channelId: open });
    assert.equal(out.status, 202, 'out of a gated channel: ' + JSON.stringify(out.json));
    assert.equal(channelOf(inside.json.id), s.drafts, 'still in its gated channel');
    const both = await s.agent.post('/threads/bulk-move', { threadIds: [inside.json.id], channelId: s.channelId });
    assert.equal(both.status, 202, JSON.stringify(both.json));
    assert.equal(both.json.approverRules.length, 2, "the destination's and the source's approvers both have to agree");

    const person = await s.admin.post('/threads/bulk-move', { threadIds: [inside.json.id], channelId: open });
    assert.equal(person.status, 200, 'policies gate agents, not people');
  } finally {
    s.t.cleanup();
  }
});
