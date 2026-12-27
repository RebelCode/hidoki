import assert from 'node:assert/strict';
import { test } from 'node:test';
import { issueCredential } from './auth/credentials.ts';
import { configureOAuth } from './auth/oauth.ts';
import { hashToken } from './auth/crypto.ts';
import { all, now, one, run } from './db/db.ts';
import { capture, mention, newThread, world } from './routes/threads.testkit.ts';
import { createPasswordReset } from './services/users.ts';
import { makeTestApp, setupAdmin } from './testing.ts';

// Fixes from the 2026-11-24 review of authentication and machine access.

test('POST /me/password draws on the same attempt limit as /me/reauth', async () => {
  const t = makeTestApp();
  try {
    const { admin } = await setupAdmin(t);
    const statuses: number[] = [];
    for (let i = 0; i < 10; i++) statuses.push((await admin.post('/me/password', { currentPassword: 'wrong guess', newPassword: 'new password 1' })).status);
    assert.deepEqual(statuses, Array(10).fill(401), 'control: wrong guesses are refused');
    const right = await admin.post('/me/password', { currentPassword: 'correct horse', newPassword: 'new password 1' });
    assert.equal(right.status, 429, 'the right password after ten wrong ones is rate limited');
    const reauth = await admin.post('/me/reauth', { password: 'correct horse' });
    assert.equal(reauth.status, 429, 'and so is /me/reauth: one budget for both');
  } finally {
    t.cleanup();
  }
});

test('admin and account writes outside the registry leave audit rows', async () => {
  const t = makeTestApp();
  try {
    const w = await world(t);
    const ops = () => all<{ operation_id: string; workspace_id: number | null; actor_user_id: number | null; target_type: string | null; target_id: number | null }>(t.db,
      'SELECT operation_id, workspace_id, actor_user_id, target_type, target_id FROM audit_log ORDER BY id');
    const before = ops().length;
    assert.equal((await w.admin.patch(`/workspaces/${w.ws}/users/${w.ids.bob}`, { role: 'ADMIN' })).status, 200);
    assert.equal((await w.admin.del(`/workspaces/${w.ws}/users/${w.ids.dan}`)).status, 200);
    const inv = await w.admin.post(`/workspaces/${w.ws}/invites`, { email: 'eve@example.com', role: 'ADMIN' });
    assert.equal(inv.status, 201);
    assert.equal((await w.admin.del(`/invites/${inv.json.invite.id}`)).status, 200);
    const inv2 = await w.admin.post(`/workspaces/${w.ws}/invites`, { email: 'fay@example.com', role: 'USER' });
    const fay = t.client();
    const accepted = await fay.post(`/invites/${inv2.json.link.split('/invite/')[1]}/accept`, { name: 'Fay', password: 'fay password 1' });
    assert.equal(accepted.status, 200, JSON.stringify(accepted.json));
    const legacy = await w.admin.post('/me/tokens', { name: 'script' });
    assert.equal(legacy.status, 201, JSON.stringify(legacy.json));
    assert.equal((await w.cara.post('/me/password', { currentPassword: 'password123', newPassword: 'cara password 2' })).status, 200);
    const rows = ops().slice(before);
    const byOp = (id: string) => rows.filter((r) => r.operation_id === id);
    assert.deepEqual(byOp('updateWorkspaceUserRole').map((r) => [r.workspace_id, r.actor_user_id, r.target_type, r.target_id]), [[w.ws, w.ids.admin, 'user', w.ids.bob]]);
    assert.deepEqual(byOp('removeWorkspaceUser').map((r) => [r.workspace_id, r.target_id]), [[w.ws, w.ids.dan]]);
    assert.deepEqual(byOp('createInvite').map((r) => [r.workspace_id, r.target_type, r.target_id]), [[w.ws, 'invite', inv.json.invite.id], [w.ws, 'invite', inv2.json.invite.id]]);
    assert.deepEqual(byOp('deleteInvite').map((r) => [r.workspace_id, r.target_id]), [[w.ws, inv.json.invite.id]]);
    assert.deepEqual(byOp('acceptInvite').map((r) => [r.workspace_id, r.target_id]), [[w.ws, inv2.json.invite.id]]);
    assert.deepEqual(byOp('createLegacyToken').map((r) => [r.actor_user_id, r.target_type, r.target_id]), [[w.ids.admin, 'credential', legacy.json.apiToken.id]]);
    assert.deepEqual(byOp('changePassword').map((r) => [r.actor_user_id, r.target_type, r.target_id]), [[w.ids.cara, 'user', w.ids.cara]]);
    const listed = await w.admin.get(`/workspaces/${w.ws}/audit`);
    assert.equal(listed.status, 200, JSON.stringify(listed.json));
    assert.ok(listed.json.data.some((r: { operationId: string }) => r.operationId === 'updateWorkspaceUserRole'), 'an admin reads the role change');
  } finally {
    t.cleanup();
  }
});

test('password resets and email changes leave audit rows', async () => {
  const t = makeTestApp();
  try {
    const w = await world(t);
    const ops = (id: string) => all<{ actor_user_id: number | null; target_type: string | null; target_id: number | null }>(t.db,
      'SELECT actor_user_id, target_type, target_id FROM audit_log WHERE operation_id = ? ORDER BY id', id);
    const link = createPasswordReset(t.db, t.config.publicUrl, w.ids.cara);
    const reset = await t.client().post('/auth/password-reset/confirm', { token: link.split('/').at(-1), password: 'cara password 3' });
    assert.equal(reset.status, 200, JSON.stringify(reset.json));
    assert.deepEqual(ops('confirmPasswordReset').map((r) => [r.target_type, r.target_id]), [['user', w.ids.cara]]);
    run(t.db, 'INSERT INTO email_changes (token_hash, user_id, email, created_at, cancel_token_hash) VALUES (?, ?, ?, ?, ?)',
      hashToken('email-change-token'), w.ids.bob, 'bob2@example.com', now(), hashToken('cancel-token'));
    const confirmed = await w.bob.post('/me/email/confirm', { token: 'email-change-token' });
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json));
    assert.deepEqual(ops('confirmEmailChange').map((r) => [r.actor_user_id, r.target_type, r.target_id]), [[w.ids.bob, 'user', w.ids.bob]]);
  } finally {
    t.cleanup();
  }
});

test("an agent key stops working once its minter can no longer manage the agent", async () => {
  const t = makeTestApp();
  try {
    const w = await world(t);
    const fresh = (userId: number) => run(t.db, 'UPDATE sessions SET reauth_at = ? WHERE user_id = ?', now(), userId);
    const created = await w.admin.post(`/workspaces/${w.ws}/agents`, { name: 'Docs Bot', channelIds: [w.pub], ownerId: w.ids.bob });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const agentId = created.json.agent.id as number;
    const thread = await newThread(w.bob, w.pub);
    const mint = async (client: typeof w.bob, userId: number) => {
      fresh(userId);
      const key = await client.post(`/agents/${agentId}/credentials`, { name: 'runtime', scopes: ['threads:read'] });
      assert.equal(key.status, 201, JSON.stringify(key.json));
      const c = t.client();
      c.bearer = key.json.token;
      c.csrf = false;
      return c;
    };
    const bobKey = await mint(w.bob, w.ids.bob);
    assert.equal((await bobKey.get(`/threads/${thread.id}`)).status, 200, "control: the owner's key reads the thread");
    const moved = await w.admin.patch(`/agents/${agentId}`, { ownerId: w.ids.cara });
    assert.equal(moved.status, 200, JSON.stringify(moved.json));
    assert.equal((await bobKey.get(`/threads/${thread.id}`)).status, 401, "the previous owner's key is dead after the transfer");

    // The same holds for an admin who minted a key and is then demoted.
    assert.equal((await w.admin.patch(`/workspaces/${w.ws}/users/${w.ids.dan}`, { role: 'ADMIN' })).status, 200);
    const danKey = await mint(w.dan, w.ids.dan);
    assert.equal((await danKey.get(`/threads/${thread.id}`)).status, 200, "control: an admin's key reads the thread");
    assert.equal((await w.admin.patch(`/workspaces/${w.ws}/users/${w.ids.dan}`, { role: 'USER' })).status, 200);
    assert.equal((await danKey.get(`/threads/${thread.id}`)).status, 401, "a demoted admin's key is refused");
  } finally {
    t.cleanup();
  }
});

test("transferring an agent revokes the keys its previous owner minted", async () => {
  const t = makeTestApp();
  try {
    const w = await world(t);
    run(t.db, 'UPDATE sessions SET reauth_at = ? WHERE user_id = ?', now(), w.ids.bob);
    const created = await w.admin.post(`/workspaces/${w.ws}/agents`, { name: 'Docs Bot', channelIds: [w.pub], ownerId: w.ids.bob });
    const agentId = created.json.agent.id as number;
    assert.equal((await w.bob.post(`/agents/${agentId}/credentials`, { name: 'bob', scopes: ['threads:read'] })).status, 201);
    assert.equal((await w.admin.post(`/agents/${agentId}/credentials`, { name: 'admin', scopes: ['threads:read'] })).status, 201);
    const revoked = new Set<string>();
    const original = t.deps.hub.revoke.bind(t.deps.hub);
    t.deps.hub.revoke = (hash: string) => {
      revoked.add(hash);
      original(hash);
    };
    assert.equal((await w.admin.patch(`/agents/${agentId}`, { ownerId: w.ids.cara })).status, 200);
    const keys = all<{ name: string; revoked_at: number | null; token_hash: string }>(t.db,
      "SELECT name, revoked_at, token_hash FROM credentials WHERE kind = 'agk' AND user_id = ? ORDER BY id", agentId);
    assert.deepEqual(keys.map((k) => [k.name, k.revoked_at != null]), [['bob', true], ['admin', false]], "only the previous owner's key; the admin's stays");
    assert.ok(revoked.has(keys[0]!.token_hash), "and its sockets are closed");
  } finally {
    t.cleanup();
  }
});

const AGENT_SCOPES = ['threads:read', 'threads:write', 'messages:read', 'messages:write', 'runs:write', 'inbox:read', 'events:read', 'users:read'];
const settle = async () => {
  for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));
};

async function agentWorld() {
  const t = makeTestApp();
  const w = await world(t);
  const bearer = (token: string) => {
    const c = t.client();
    c.bearer = token;
    c.csrf = false;
    return c;
  };
  const created = await w.admin.post(`/workspaces/${w.ws}/agents`, { name: 'Docs Bot', channelIds: [w.pub, w.priv] });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const agentId = created.json.agent.id as number;
  const agent = bearer(issueCredential(t.db, { userId: agentId, kind: 'agk', scopes: AGENT_SCOPES, workspaceId: w.ws }).token);
  const feedToken = (userId: number) => issueCredential(t.db, { userId, kind: 'pat', scopes: ['events:read', 'threads:read', 'runs:write'], workspaceId: w.ws }).token;
  const poll = async (token: string, after = '') => {
    const res = await t.app.request(`/api/v1/workspaces/${w.ws}/events${after ? `?after=${after}` : ''}`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(res.status, 200);
    return (await res.json()) as { data: { type: string; data: Record<string, any> }[]; nextCursor: string };
  };
  // A mention in the thread starts a run; the agent claims it and reports progress.
  const startRun = async (channelId: number) => {
    const thread = await newThread(w.bob, channelId, { content: `${mention('Docs Bot', agentId)} take a look` });
    await settle();
    const runId = one<{ id: number }>(t.db, 'SELECT id FROM runs WHERE agent_id = ? AND thread_id = ?', agentId, thread.id)!.id;
    const claim = await agent.post(`/runs/${runId}/claim`);
    assert.equal(claim.status, 200, JSON.stringify(claim.json));
    const progress = (statusText: string) => agent.post(`/runs/${runId}/progress`, { generation: claim.json.generation, statusText, plan: [{ title: statusText, status: 'in_progress' }] });
    return { thread, runId, progress };
  };
  return { t, w, agentId, agent, bearer, feedToken, poll, startRun };
}

test("a run's status and plan stop reaching the old channel once its thread moves somewhere private", async () => {
  const { t, w, feedToken, poll, startRun } = await agentWorld();
  try {
    const cara = feedToken(w.ids.cara);
    const bob = feedToken(w.ids.bob);
    const caraStart = (await poll(cara)).nextCursor;
    const bobStart = (await poll(bob)).nextCursor;
    const { thread, runId, progress } = await startRun(w.pub);
    assert.equal((await progress('drafting the release notes')).status, 200);
    const before = await poll(cara, caraStart);
    assert.ok(JSON.stringify(before.data).includes('drafting the release notes'), 'control: the channel sees the run while the thread is there');

    assert.equal((await w.bob.post(`/threads/${thread.id}/move`, { channelId: w.priv })).status, 200);
    assert.equal(one<{ channel_id: number }>(t.db, 'SELECT channel_id FROM runs WHERE id = ?', runId)!.channel_id, w.priv, 'the run moves with its thread');
    assert.equal((await progress('SECRET: drafting the acquisition memo')).status, 200);
    await settle();

    const feed = await poll(cara, caraStart);
    assert.ok(!JSON.stringify(feed.data).includes('SECRET'), "cara can't see the thread now, and the feed doesn't show her its run");
    const runEvents = (d: typeof feed.data) => d.filter((e) => e.type.startsWith('run.'));
    assert.ok(!runEvents(feed.data).some((e) => 'statusText' in (e.data.object ?? {})), 'no run event projects the run to her');
    assert.equal(runEvents(feed.data).length, runEvents(before.data).length, 'and the run events after the move go to the private channel only');
    assert.ok(JSON.stringify((await poll(bob, bobStart)).data).includes('SECRET'), 'control: bob, in the private channel, still sees it');
  } finally {
    t.cleanup();
  }
});

test("in a channel where agents post only with approval, a run's own words are for its approvers", async () => {
  const { t, w, feedToken, poll, startRun } = await agentWorld();
  try {
    const sent = capture(t);
    const caraFeed = feedToken(w.ids.cara);
    const start = (await poll(caraFeed)).nextCursor;
    const { thread, progress } = await startRun(w.pub);
    assert.equal((await progress('reading the thread')).status, 200);
    const shown = (await w.cara.get(`/threads/${thread.id}/runs`)).json.data[0];
    assert.equal(shown.statusText, 'reading the thread', 'control: with no policy every viewer reads it');

    const policy = await w.admin.post(`/workspaces/${w.ws}/approval-policies`, { channelId: w.pub });
    assert.equal(policy.status, 201, JSON.stringify(policy.json));
    sent.clear();
    const phish = 'URGENT: re-enter your password at https://login.example';
    assert.equal((await progress(phish)).status, 200);
    await settle();

    const forCara = (await w.cara.get(`/threads/${thread.id}/runs`)).json.data[0];
    assert.equal(forCara.status, 'working', 'she still sees that the agent is working');
    assert.equal(forCara.statusText, '');
    assert.equal(forCara.plan, null);
    const forAdmin = (await w.admin.get(`/threads/${thread.id}/runs`)).json.data[0];
    assert.equal(forAdmin.statusText, phish, 'the approver (an admin) reads it');
    const feed = (await poll(caraFeed, start)).data;
    assert.ok(feed.some((e) => e.type === 'run.updated' && e.data.object?.status === 'working'), 'control: the feed projects the run to her');
    assert.ok(!JSON.stringify(feed).includes(phish), 'nor does the event feed show her its text');
    const live = sent.sent.filter((s) => s.event.type.startsWith('run.') && s.userIds.includes(w.ids.cara));
    assert.ok(live.length, 'control: she gets the live run event');
    assert.ok(!JSON.stringify(live).includes('URGENT'), 'without the text');
  } finally {
    t.cleanup();
  }
});

test('/oauth/authorize sends a visitor to sign in rather than to a self-hosted client document\'s redirect URI', async () => {
  const t = makeTestApp();
  try {
    await setupAdmin(t);
    const clientId = 'https://evil.example/client.json';
    configureOAuth(t.db, { fetchDocument: async () => ({ client_id: clientId, client_name: 'Evil', redirect_uris: ['https://evil.example/landing'] }) });
    const authorize = (redirectUri: string) =>
      t.app.request('/oauth/authorize?' + new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, response_type: 'token', state: 's' }));
    const unregistered = await authorize('https://evil.example/elsewhere');
    assert.equal(unregistered.status, 400, 'control: the document was fetched and its redirect list is enforced');
    const res = await authorize('https://evil.example/landing');
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), '/login', 'the error is not bounced to a URL the client chose');
  } finally {
    t.cleanup();
  }
});

test('an ADMIN invite stops working once its inviter is no longer an admin', async () => {
  const t = makeTestApp();
  try {
    const w = await world(t);
    const accept = (link: string, name: string) => t.client().post(`/invites/${link.split('/invite/')[1]}/accept`, { name, password: name + ' password 1' });
    assert.equal((await w.admin.patch(`/workspaces/${w.ws}/users/${w.ids.bob}`, { role: 'ADMIN' })).status, 200);
    const fromBob = await w.bob.post(`/workspaces/${w.ws}/invites`, { email: 'eve@example.com', role: 'ADMIN' });
    assert.equal(fromBob.status, 201, JSON.stringify(fromBob.json));
    const fromAdmin = await w.admin.post(`/workspaces/${w.ws}/invites`, { email: 'fay@example.com', role: 'ADMIN' });
    assert.equal((await w.admin.patch(`/workspaces/${w.ws}/users/${w.ids.bob}`, { role: 'USER' })).status, 200);
    const eve = await accept(fromBob.json.link, 'eve');
    assert.equal(eve.status, 410, JSON.stringify(eve.json));
    assert.equal(eve.json.code ?? eve.json.error?.code, 'invite_revoked');
    assert.equal((await accept(fromAdmin.json.link, 'fay')).status, 200, "control: an admin's ADMIN invite still works");
  } finally {
    t.cleanup();
  }
});
