import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, mock, test } from 'node:test';
import { makeApiApp } from '../api/testkit.ts';
import { now, one, run } from '../db/db.ts';
import { createAgentRecord } from '../services/agents.ts';
import { Client, inviteUser, setupAdmin } from '../testing.ts';

// Phase 2 approval policy kinds: deletes, moves, channel changes and invites, on a place or across
// the workspace, and the notification buttons that come with each request.

const AGENT_SCOPES = ['threads:read', 'threads:write', 'messages:read', 'messages:write', 'channels:read', 'channels:write', 'members:admin', 'approvals:request'];

type Push = { title: string; body: string; url: string; tag: string; token: string; category?: string; actions?: { id: string }[];
  approval?: { id: number; workspaceId: number; commandHash: string; highImpact: boolean; oneTapToken?: string } };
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

async function setup() {
  const t = makeApiApp({ pushRelayUrl: relayUrl });
  const { admin, user: adminUser, workspace } = await setupAdmin(t as any);
  const ws = workspace.id as number;
  const channelId = one<{ id: number }>(t.db, 'SELECT id FROM channels WHERE workspace_id = ? ORDER BY id LIMIT 1', ws)!.id;
  const other = await admin.post('/workspaces/' + ws + '/channels', { name: 'other', public: true });
  assert.equal(other.status, 201, JSON.stringify(other.json));
  const otherId = other.json.channel.id as number;
  const bob = await inviteUser(t as any, admin, ws, 'bob@example.com', 'USER');
  const carol = await inviteUser(t as any, admin, ws, 'carol@example.com', 'USER');
  // A member agent (an agent can't be a workspace admin): it deletes and moves its own posts and
  // manages channels it created.
  const agentId = createAgentRecord(t.db, { workspaceId: ws, ownerId: bob.user.id, name: 'Ops Bot', channelIds: [channelId, otherId], visibility: 'member' });
  const agent = new Client(t.app);
  agent.bearer = t.mint(agentId, { kind: 'agk', workspaceId: ws, scopes: AGENT_SCOPES });
  agent.csrf = false;
  const thread = async (ch = channelId, title = 'Release notes') => {
    const res = await agent.post('/channels/' + ch + '/threads', { title, content: 'Draft' });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    return (res.json.thread ?? res.json).id as number;
  };
  const fresh = (userId: number) => run(t.db, 'UPDATE sessions SET reauth_at = ? WHERE user_id = ?', now(), userId);
  fresh(adminUser.id);
  const gate = async (body: Record<string, unknown>) => {
    const res = await admin.post('/workspaces/' + ws + '/approval-policies', body);
    assert.equal(res.status, 201, JSON.stringify(res.json));
    return res.json;
  };
  const approve = async (a: { id: number; commandHash: string }) => {
    const res = await admin.post('/approvals/' + a.id + '/decision', { decision: 'approve', commandHash: a.commandHash });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    return res.json;
  };
  const deleted = (threadId: number) => one<{ deleted: number }>(t.db, 'SELECT deleted FROM threads WHERE id = ?', threadId)!.deleted === 1;
  // A channel the agent made, so it may archive, rename, staff and delete it.
  const ownChannel = async (name: string) => {
    const res = await agent.post('/workspaces/' + ws + '/channels', { name, public: true });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    return (res.json.channel ?? res.json).id as number;
  };
  return { t, admin, adminUser, ws, channelId, otherId, bob, carol, agentId, agent, thread, ownChannel, fresh, gate, approve, deleted };
}

const subscribeRelay = (db: Parameters<typeof run>[0], userId: number, token: string) =>
  run(db, "INSERT INTO push_subscriptions (id, user_id, kind, endpoint, keys, platform, created_at) VALUES ((SELECT coalesce(max(id), 0) + 1 FROM push_subscriptions), ?, 'relay', ?, '{}', 'ios', 0)", userId, token);

test('a delete policy on a channel holds an agent deleting a thread until a person approves, then deletes it once', async () => {
  const s = await setup();
  try {
    const control = await s.thread();
    assert.equal((await s.agent.del('/threads/' + control)).status, 200, 'control: no policy, the agent deletes');

    const policy = await s.gate({ kind: 'agent_delete', channelId: s.channelId });
    assert.equal(policy.kind, 'agent_delete');
    assert.equal(policy.channelId, s.channelId);
    const id = await s.thread();
    const res = await s.agent.del('/threads/' + id);
    assert.equal(res.status, 202, JSON.stringify(res.json));
    assert.equal(res.json.command.operationId, 'deleteThread');
    assert.equal(res.json.title, 'Ops Bot wants to delete "Release notes"');
    assert.equal(res.json.highImpact, true, 'deleting is high-impact');
    assert.equal(res.json.threadId, null, 'the card sits in the channel, so it outlives the thread');
    assert.equal(res.json.channelId, s.channelId);
    assert.equal(s.deleted(id), false, 'nothing deleted yet');

    const elsewhere = await s.thread(s.otherId, 'Elsewhere');
    assert.equal((await s.agent.del('/threads/' + elsewhere)).status, 200, 'a policy on one channel leaves the others alone');
    const posting = await s.agent.post('/threads/' + id + '/comments', { content: 'still posts' });
    assert.equal(posting.status, 201, 'a delete policy does not gate posting');

    const done = await s.approve(res.json);
    assert.equal(done.status, 'executed');
    assert.deepEqual(done.result, { object: 'thread', id });
    assert.equal(s.deleted(id), true);
    const again = await s.approve(res.json);
    assert.equal(again.status, 'executed', 'a retried approval runs nothing twice');
  } finally {
    s.t.cleanup();
  }
});

test('a workspace-wide delete policy gates comments and messages anywhere, and people still delete freely', async () => {
  const s = await setup();
  try {
    await s.gate({ kind: 'agent_delete' });
    const id = await s.thread(s.otherId);
    const comment = await s.agent.post('/threads/' + id + '/comments', { content: 'oops' });
    assert.equal(comment.status, 201, JSON.stringify(comment.json));
    const res = await s.agent.del('/comments/' + comment.json.id);
    assert.equal(res.status, 202, JSON.stringify(res.json));
    assert.equal(res.json.command.operationId, 'deleteComment');
    assert.equal(res.json.title, 'Ops Bot wants to delete a comment on "Release notes"');

    const dm = await s.bob.client.post('/workspaces/' + s.ws + '/conversations', { userIds: [s.agentId] });
    assert.equal(dm.status, 201, JSON.stringify(dm.json));
    const msg = await s.agent.post('/conversations/' + dm.json.conversation.id + '/messages', { content: 'hello' });
    assert.equal(msg.status, 201, JSON.stringify(msg.json));
    const delMsg = await s.agent.del('/messages/' + msg.json.message.id);
    assert.equal(delMsg.status, 202, 'a message in a DM waits too');
    assert.equal(delMsg.json.conversationId, dm.json.conversation.id);

    const own = await s.admin.post('/threads/' + id + '/comments', { content: 'mine' });
    assert.equal((await s.admin.del('/comments/' + (own.json.comment?.id ?? own.json.id))).status, 200, 'the policy gates agents, not people');

    const done = await s.approve(res.json);
    assert.equal(done.status, 'executed');
    assert.equal(one<{ deleted: number }>(s.t.db, 'SELECT deleted FROM comments WHERE id = ?', comment.json.id)!.deleted, 1);
  } finally {
    s.t.cleanup();
  }
});

test('a channel policy gates archiving, renaming and membership; it comes before an invite policy for membership', async () => {
  const s = await setup();
  try {
    const bots = await s.ownChannel('other-bots');
    const control = await s.agent.post('/channels/' + bots + '/archive', {});
    assert.equal(control.status, 200, 'control: no policy, the agent archives its own channel');
    assert.equal((await s.agent.post('/channels/' + bots + '/unarchive', {})).status, 200);

    await s.gate({ kind: 'agent_channel', channelId: bots });
    const archive = await s.agent.post('/channels/' + bots + '/archive', {});
    assert.equal(archive.status, 202, JSON.stringify(archive.json));
    assert.equal(archive.json.title, 'Ops Bot wants to archive #other-bots');
    assert.equal(archive.json.highImpact, false);
    const rename = await s.agent.patch('/channels/' + bots, { name: 'renamed' });
    assert.equal(rename.status, 202, JSON.stringify(rename.json));
    assert.equal(rename.json.title, 'Ops Bot wants to rename #other-bots to #renamed');
    const members = await s.agent.put('/channels/' + bots + '/members', { userIds: [s.adminUser.id, s.agentId] });
    assert.equal(members.status, 202, JSON.stringify(members.json));
    assert.equal(members.json.title, "Ops Bot wants to change who's in #other-bots");
    const remove = await s.agent.del('/channels/' + bots);
    assert.equal(remove.status, 403, 'deleting a channel stays admin-only; an agent never gets a request for it');

    const done = await s.approve(archive.json);
    assert.equal(done.status, 'executed');
    assert.equal(one<{ archived: number }>(s.t.db, 'SELECT archived FROM channels WHERE id = ?', bots)!.archived, 1);

    const second = await s.ownChannel('second-bots');
    await s.gate({ kind: 'agent_invite' });
    const channelPolicy = await s.gate({ kind: 'agent_channel', channelId: second });
    const both = await s.agent.put('/channels/' + second + '/members', { userIds: [s.agentId, s.carol.user.id] });
    assert.equal(both.status, 202);
    const row = one<{ policy_id: number }>(s.t.db, 'SELECT policy_id FROM approvals WHERE id = ?', both.json.id)!;
    assert.equal(row.policy_id, channelPolicy.id, 'the channel policy comes before the invite policy');
  } finally {
    s.t.cleanup();
  }
});

test('a move policy gates single and bulk moves, and a post policy on the destination now gates a bulk move too', async () => {
  const s = await setup();
  try {
    const a = await s.thread(s.channelId, 'First');
    const b = await s.thread(s.channelId, 'Second');
    const bulkControl = await s.agent.post('/threads/bulk-move', { threadIds: [a], channelId: s.otherId });
    assert.equal(bulkControl.status, 200, 'control: no policy, the agent moves');
    assert.equal((await s.agent.post('/threads/' + a + '/move', { channelId: s.channelId })).status, 200);

    const post = await s.gate({ kind: 'agent_post', channelId: s.otherId });
    const bulk = await s.agent.post('/threads/bulk-move', { threadIds: [a, b], channelId: s.otherId });
    assert.equal(bulk.status, 202, 'moving threads into a gated channel waits, in bulk as one at a time');
    assert.equal(bulk.json.title, 'Ops Bot wants to move 2 threads to another channel');
    assert.equal(one<{ policy_id: number }>(s.t.db, 'SELECT policy_id FROM approvals WHERE id = ?', bulk.json.id)!.policy_id, post.id);
    assert.equal(one<{ channel_id: number }>(s.t.db, 'SELECT channel_id FROM threads WHERE id = ?', a)!.channel_id, s.channelId, 'nothing moved yet');
    assert.equal((await s.admin.del('/approval-policies/' + post.id)).status, 200);

    const move = await s.gate({ kind: 'agent_move' });
    const single = await s.agent.post('/threads/' + a + '/move', { channelId: s.otherId });
    assert.equal(single.status, 202, JSON.stringify(single.json));
    assert.equal(one<{ policy_id: number }>(s.t.db, 'SELECT policy_id FROM approvals WHERE id = ?', single.json.id)!.policy_id, move.id);
    const many = await s.agent.post('/threads/bulk-move', { threadIds: [a, b], channelId: s.otherId });
    assert.equal(many.status, 202);

    const done = await s.approve(many.json);
    assert.equal(done.status, 'executed', JSON.stringify(done.result));
    assert.equal(one<{ n: number }>(s.t.db, 'SELECT count(*) AS n FROM threads WHERE id IN (?, ?) AND channel_id = ?', a, b, s.otherId)!.n, 2);
    const stale = await s.approve(single.json);
    assert.equal(stale.status, 'failed', 'the single move was approved after the thread had already moved');
  } finally {
    s.t.cleanup();
  }
});

test('an invite policy gates adding people, workspace-wide; the push carries Review and Deny for high-impact requests, Approve and Deny otherwise', async () => {
  const s = await setup();
  try {
    subscribeRelay(s.t.db, s.adminUser.id, 'tok-admin');
    const dm = await s.bob.client.post('/workspaces/' + s.ws + '/conversations', { userIds: [s.agentId, s.adminUser.id], title: 'Planning' });
    assert.equal(dm.status, 201, JSON.stringify(dm.json));
    const conversationId = dm.json.conversation.id as number;
    await s.gate({ kind: 'agent_invite' });
    const res = await s.agent.post('/conversations/' + conversationId + '/users', { userIds: [s.carol.user.id] });
    assert.equal(res.status, 202, JSON.stringify(res.json));
    assert.equal(res.json.title, 'Ops Bot wants to add people to a conversation');
    assert.equal(res.json.highImpact, true, 'adding someone shows them the history');
    assert.equal(res.json.conversationId, conversationId);
    const member = () => one(s.t.db, 'SELECT 1 FROM conversation_users WHERE conversation_id = ? AND user_id = ?', conversationId, s.carol.user.id);
    assert.equal(member(), undefined, 'nobody added yet');
    const bots = await s.ownChannel('bots');
    const staff = await s.agent.put('/channels/' + bots + '/members', { userIds: [s.agentId, s.carol.user.id] });
    assert.equal(staff.status, 202, 'adding people to a channel waits too');
    assert.equal(staff.json.highImpact, false);

    const push = await waitFor(() => pushes.find((p) => p.token === 'tok-admin' && p.approval?.id === res.json.id));
    assert.ok(push, 'the approver gets a push');
    assert.equal(push.category, 'APPROVAL_REQUEST_REVIEW');
    assert.deepEqual(push.actions?.map((a) => a.id), ['REVIEW', 'DENY']);
    const { oneTapToken, ...shown } = push.approval!;
    assert.ok(oneTapToken, "the push carries the approver's one-tap token");
    assert.deepEqual(shown, { id: res.json.id, workspaceId: s.ws, commandHash: res.json.commandHash, highImpact: true });

    const target = await s.thread();
    await s.gate({ kind: 'agent_post', channelId: s.channelId });
    const comment = await s.agent.post('/threads/' + target + '/comments', { content: 'Ship it' });
    assert.equal(comment.status, 202);
    const postPush = await waitFor(() => pushes.find((p) => p.token === 'tok-admin' && p.approval?.id === comment.json.id));
    assert.ok(postPush);
    assert.equal(postPush.category, 'APPROVAL_REQUEST');
    assert.deepEqual(postPush.actions?.map((a) => a.id), ['APPROVE', 'DENY']);
    assert.equal(postPush.approval?.highImpact, false);

    // Every decision needs a session confirmed in the last 10 minutes, a high-impact one included.
    mock.timers.enable({ apis: ['Date'], now: Date.now() });
    try {
      mock.timers.tick(11 * 60_000);
      const stale = await s.admin.post('/approvals/' + res.json.id + '/decision', { decision: 'approve', commandHash: res.json.commandHash });
      assert.equal(stale.status, 403);
      assert.equal(stale.json.code, 'reauth_required');
      s.fresh(s.adminUser.id);
      const done = await s.approve(res.json);
      assert.equal(done.status, 'executed', JSON.stringify(done.result));
    } finally {
      mock.timers.reset();
    }
    assert.ok(member(), 'carol was added once approved');
  } finally {
    s.t.cleanup();
  }
});

test('a request about a private channel reaches only approvers who can see it, and an agent never asks to delete a channel', async () => {
  const s = await setup();
  try {
    subscribeRelay(s.t.db, s.carol.user.id, 'tok-carol-private');
    subscribeRelay(s.t.db, s.bob.user.id, 'tok-bob-private');
    await s.gate({ kind: 'agent_delete', approvers: { users: [s.carol.user.id, s.bob.user.id] } });
    const priv = await s.agent.post('/workspaces/' + s.ws + '/channels', { name: 'secret-plans', public: false, userIds: [s.bob.user.id] });
    assert.equal(priv.status, 201, JSON.stringify(priv.json));
    const privId = (priv.json.channel ?? priv.json).id as number;

    const del = await s.agent.del('/channels/' + privId);
    assert.equal(del.status, 403, 'deleting a channel is for workspace admins, which an agent never is: ' + JSON.stringify(del.json));
    assert.equal(one(s.t.db, "SELECT 1 FROM approvals WHERE operation_id = 'deleteChannel'"), undefined, 'no request is stored, so no title names the channel');

    const thread = await s.thread(privId, 'Secret roadmap');
    const res = await s.agent.del('/threads/' + thread);
    assert.equal(res.status, 202, JSON.stringify(res.json));
    assert.equal(res.json.channelId, privId, 'the request keeps its channel for visibility checks');
    assert.equal((await s.bob.client.get('/approvals/' + res.json.id)).status, 200, 'control: bob sees the channel and reads it');
    assert.equal((await s.carol.client.get('/approvals/' + res.json.id)).status, 404, "carol can't see the channel");
    assert.ok(await waitFor(() => pushes.find((p) => p.token === 'tok-bob-private' && p.approval?.id === res.json.id)), 'bob gets the push');
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(pushes.filter((p) => p.token === 'tok-carol-private'), [], 'carol gets nothing naming it');
  } finally {
    s.t.cleanup();
  }
});

test('a notification can approve only what its text shows in full; anything else needs the card', async () => {
  const s = await setup();
  try {
    subscribeRelay(s.t.db, s.adminUser.id, 'tok-admin-onetap');
    const bots = await s.ownChannel('one-tap');
    const target = await s.thread();
    const a = await s.thread(s.channelId, 'A');
    await s.gate({ kind: 'agent_post', channelId: s.channelId });
    await s.gate({ kind: 'agent_channel', channelId: bots });
    await s.gate({ kind: 'agent_move' });
    const pushFor = (id: number) => waitFor(() => pushes.find((p) => p.token === 'tok-admin-onetap' && p.approval?.id === id));
    const ask = async (res: { status: number; json: any }) => {
      assert.equal(res.status, 202, JSON.stringify(res.json));
      const push = await pushFor(res.json.id);
      assert.ok(push, 'a push for ' + res.json.title);
      return { approval: res.json, push };
    };

    const short = await ask(await s.agent.post('/threads/' + target + '/comments', { content: 'Ship it on Friday' }));
    assert.equal(short.push.category, 'APPROVAL_REQUEST', 'a short post shows in full');
    assert.deepEqual(short.push.actions?.map((x) => x.id), ['APPROVE', 'DENY']);
    assert.match(short.push.body, /Ship it on Friday/, 'the notification shows the post itself');
    const rename = await ask(await s.agent.patch('/channels/' + bots, { name: 'renamed' }));
    assert.equal(rename.push.category, 'APPROVAL_REQUEST', 'a rename shows both names in its title');

    const notShown: [string, { status: number; json: any }][] = [
      ['a long post', await s.agent.post('/threads/' + target + '/comments', { content: 'word '.repeat(200) })],
      ['a visibility change', await s.agent.patch('/channels/' + bots, { public: false })],
      ['a rename with a new description', await s.agent.patch('/channels/' + bots, { name: 'x', description: 'more' })],
      ['new members', await s.agent.put('/channels/' + bots + '/members', { userIds: [s.agentId, s.carol.user.id] })],
      ['a bulk move', await s.agent.post('/threads/bulk-move', { threadIds: [a], channelId: s.otherId })],
      ['a single move', await s.agent.post('/threads/' + a + '/move', { channelId: s.otherId })],
    ];
    const held = [];
    for (const [what, res] of notShown) {
      const { approval, push } = await ask(res);
      assert.equal(push.category, 'APPROVAL_REQUEST_REVIEW', what + ' needs the card');
      assert.deepEqual(push.actions?.map((x) => x.id), ['REVIEW', 'DENY'], what);
      held.push({ ...approval, oneTapToken: push.approval?.oneTapToken });
    }

    const members = held[3];
    // A notification decision sends the token its push carried.
    const decide = (x: { id: number; commandHash: string; oneTapToken?: string }, decision: string, source?: string) =>
      s.admin.post('/approvals/' + x.id + '/decision', { decision, commandHash: x.commandHash, ...(source ? { source, token: x.oneTapToken } : {}) });
    const refused = await decide(members, 'approve', 'notification');
    assert.equal(refused.status, 409, JSON.stringify(refused.json));
    assert.equal(refused.json.code, 'review_required');
    assert.equal((await s.admin.get('/approvals/' + members.id)).json.status, 'pending', 'nothing decided');
    const denied = await decide(held[4], 'deny', 'notification');
    assert.equal(denied.status, 200, 'denying from a notification runs nothing, so it stays allowed');
    assert.equal(denied.json.status, 'denied');
    const fromCard = await decide(members, 'approve');
    assert.equal(fromCard.status, 200, JSON.stringify(fromCard.json));
    assert.equal(fromCard.json.status, 'executed', 'control: the card approves it');
    const oneTap = await decide({ ...rename.approval, oneTapToken: rename.push.approval?.oneTapToken }, 'approve', 'notification');
    assert.equal(oneTap.status, 200, JSON.stringify(oneTap.json));
    assert.equal(oneTap.json.status, 'executed', 'a fully shown request approves from the notification');
  } finally {
    s.t.cleanup();
  }
});

test("the route's own permission checks run before the gate, so an agent can't file a request it could never carry out", async () => {
  const s = await setup();
  try {
    await s.gate({ kind: 'agent_channel', channelId: s.otherId });
    await s.gate({ kind: 'agent_delete' });
    await s.gate({ kind: 'agent_move' });
    const theirs = await s.admin.post('/channels/' + s.channelId + '/threads', { title: 'Admin notes', content: 'Not the agent' });
    assert.equal(theirs.status, 201);
    const theirThread = theirs.json.thread.id as number;

    const refused: [string, { status: number; json: any }][] = [
      ['archive a channel it did not create', await s.agent.post('/channels/' + s.otherId + '/archive', {})],
      ['change who is in it', await s.agent.put('/channels/' + s.otherId + '/members', { userIds: [s.agentId] })],
      ['make it private', await s.agent.patch('/channels/' + s.otherId, { public: false })],
      ["delete someone else's thread", await s.agent.del('/threads/' + theirThread)],
      ["move someone else's thread", await s.agent.post('/threads/' + theirThread + '/move', { channelId: s.otherId })],
      ["bulk-move someone else's thread", await s.agent.post('/threads/bulk-move', { threadIds: [theirThread], channelId: s.otherId })],
    ];
    for (const [what, res] of refused) assert.equal(res.status, 403, what + ': ' + JSON.stringify(res.json));
    assert.equal(one<{ n: number }>(s.t.db, 'SELECT count(*) AS n FROM approvals')!.n, 0, 'no request was stored');

    const own = await s.thread(s.channelId, 'Mine');
    const allowed = await s.agent.del('/threads/' + own);
    assert.equal(allowed.status, 202, 'control: what the agent may do still waits for approval');
  } finally {
    s.t.cleanup();
  }
});

test('policies of each kind sit only where that kind can, once per place', async () => {
  const s = await setup();
  try {
    const bad = async (body: Record<string, unknown>, status = 422) => {
      const res = await s.admin.post('/workspaces/' + s.ws + '/approval-policies', body);
      assert.equal(res.status, status, JSON.stringify(body) + ' ' + JSON.stringify(res.json));
    };
    await bad({});
    await bad({ kind: 'agent_post' });
    await bad({ kind: 'agent_invite', channelId: s.channelId });
    await bad({ kind: 'agent_delete', channelId: s.channelId, conversationId: 1 });
    await bad({ kind: 'agent_nope', channelId: s.channelId });
    await s.gate({ kind: 'agent_delete' });
    await bad({ kind: 'agent_delete' }, 409);
    await s.gate({ kind: 'agent_delete', channelId: s.channelId });
    await s.gate({ kind: 'agent_post', channelId: s.channelId });
    const list = await s.admin.get('/workspaces/' + s.ws + '/approval-policies');
    assert.deepEqual(list.json.data.map((p: { kind: string; channelId: number | null }) => [p.kind, p.channelId]),
      [['agent_delete', null], ['agent_delete', s.channelId], ['agent_post', s.channelId]]);
    const byAgent = await s.agent.post('/workspaces/' + s.ws + '/approval-policies', { kind: 'agent_delete', channelId: s.otherId });
    assert.equal(byAgent.status, 403, 'an agent never writes policies');
  } finally {
    s.t.cleanup();
  }
});
