import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeApiApp } from '../api/testkit.ts';
import { now, one, run } from '../db/db.ts';
import { createAgentRecord } from '../services/agents.ts';
import { getApproval, oneTapToken, spendOneTap } from '../services/approvals.ts';
import { Client, inviteUser, setupAdmin } from '../testing.ts';

// A decision from a notification carries the notification's own token: short-lived, single-use,
// and bound to the approval, its command and the person it was sent to. The card needs none.

type Shown = { userIds: number[]; data: { approval?: { id: number; commandHash: string; oneTapToken?: string } } };

async function setup() {
  const t = makeApiApp();
  const { admin, user: adminUser, workspace } = await setupAdmin(t as any);
  const ws = workspace.id as number;
  const channelId = one<{ id: number }>(t.db, 'SELECT id FROM channels WHERE workspace_id = ? ORDER BY id LIMIT 1', ws)!.id;
  const bob = await inviteUser(t as any, admin, ws, 'bob@example.com', 'USER');
  const agentId = createAgentRecord(t.db, { workspaceId: ws, ownerId: bob.user.id, name: 'Ops Bot', channelIds: [channelId], visibility: 'member' });
  const agent = new Client(t.app);
  agent.bearer = t.mint(agentId, { kind: 'agk', workspaceId: ws, scopes: ['threads:read', 'threads:write'] });
  agent.csrf = false;
  for (const id of [adminUser.id, bob.user.id]) run(t.db, 'UPDATE sessions SET reauth_at = ? WHERE user_id = ?', now(), id);
  const shown: Shown[] = [];
  const publish = t.deps.hub.publish.bind(t.deps.hub);
  t.deps.hub.publish = ((userIds: number[], event: any) => {
    if (event?.type === 'notification') shown.push({ userIds: [...userIds], data: event.data });
    return publish(userIds, event);
  }) as typeof t.deps.hub.publish;
  const thread = (await admin.post('/channels/' + channelId + '/threads', { title: 'Release', content: 'Notes' })).json.thread.id as number;
  const policy = await admin.post('/workspaces/' + ws + '/approval-policies', { kind: 'agent_post', channelId, approvers: { users: [adminUser.id, bob.user.id] } });
  assert.equal(policy.status, 201, JSON.stringify(policy.json));
  // A short post: the notification shows it in full, so it may be approved from there.
  const ask = async () => {
    const held = await agent.post('/threads/' + thread + '/comments', { content: 'Ship it on Friday' });
    assert.equal(held.status, 202, JSON.stringify(held.json));
    for (let i = 0; i < 50 && !shown.some((s) => s.data.approval?.id === held.json.id); i++) await new Promise((r) => setTimeout(r, 5));
    const tokenFor = (userId: number) => shown.find((s) => s.data.approval?.id === held.json.id && s.userIds.includes(userId))?.data.approval?.oneTapToken;
    return { approval: held.json as { id: number; commandHash: string }, tokenFor };
  };
  const decide = (c: Client, a: { id: number; commandHash: string }, extra: Record<string, unknown>) =>
    c.post('/approvals/' + a.id + '/decision', { decision: 'approve', commandHash: a.commandHash, ...extra });
  return { t, admin, adminId: adminUser.id as number, bob: bob.client, bobId: bob.user.id as number, ask, decide, shown };
}

test("each approver's notification carries its own token, and a notification decision needs it", async () => {
  const s = await setup();
  try {
    const { approval, tokenFor } = await s.ask();
    const mine = tokenFor(s.adminId);
    const bobs = tokenFor(s.bobId);
    assert.ok(mine && bobs, 'both approvers got a token');
    assert.notEqual(mine, bobs, 'one per person');
    const status = () => getApproval(s.t.db, approval.id)!.status;

    for (const [what, extra] of [
      ['no token', { source: 'notification' }],
      ["someone else's token", { source: 'notification', token: bobs }],
      ['a forged token', { source: 'notification', token: mine!.slice(0, -4) + 'AAAA' }],
    ] as const) {
      const res = await s.decide(s.admin, approval, extra);
      assert.equal(res.status, 409, what + ' ' + JSON.stringify(res.json));
      assert.equal(res.json.code, 'review_required', what);
      assert.equal(status(), 'pending', what + ': nothing decided');
    }
    const ok = await s.decide(s.admin, approval, { source: 'notification', token: mine });
    assert.equal(ok.status, 200, JSON.stringify(ok.json));
    assert.equal(ok.json.status, 'executed');
  } finally {
    s.t.cleanup();
  }
});

test('a token is bound to its approval and command, expires, and is spent once', async () => {
  const s = await setup();
  try {
    const first = await s.ask();
    const second = await s.ask();
    const a = getApproval(s.t.db, first.approval.id)!;
    const onOther = await s.decide(s.admin, second.approval, { source: 'notification', token: first.tokenFor(s.adminId) });
    assert.equal(onOther.status, 409, "one approval's token can't decide another");
    const stale = oneTapToken(s.t.db, a, s.adminId, now() - 1);
    assert.equal((await s.decide(s.admin, first.approval, { source: 'notification', token: stale })).status, 409, 'an expired token is refused');
    const changed = oneTapToken(s.t.db, { ...a, command_hash: 'sha256:other' }, s.adminId);
    assert.equal((await s.decide(s.admin, first.approval, { source: 'notification', token: changed })).status, 409, 'a token for another command is refused');
    assert.equal(spendOneTap(s.t.db, 'n-test', now() + 60), true);
    assert.equal(spendOneTap(s.t.db, 'n-test', now() + 60), false, 'a nonce spends once');

    const deny = await s.decide(s.admin, second.approval, { decision: 'deny', source: 'notification' });
    assert.equal(deny.status, 409, 'denying from a notification needs the token too');
    const card = await s.decide(s.bob, second.approval, { source: 'card' });
    assert.equal(card.status, 200, 'control: the card needs no token');
    const plain = await s.decide(s.admin, first.approval, {});
    assert.equal(plain.status, 200, 'control: nor does a decision that names no source');
  } finally {
    s.t.cleanup();
  }
});
