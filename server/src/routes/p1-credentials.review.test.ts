import assert from 'node:assert/strict';
import { test } from 'node:test';
import { channelFenced, resolveCredential } from '../auth/credentials.ts';
import { OAuthError, parseScopes } from '../auth/oauth.ts';
import { all, now, one, run, setSetting } from '../db/db.ts';
import { agentCanBeDispatched } from '../permissions.ts';
import { canSeeApproval, type ApprovalRow } from '../services/approvals.ts';
import { eventLogFor, Viewer, type EventRow } from '../services/event-log.ts';
import { configureWebhooks, createWebhookWorker, insertEndpoint, type Sender } from '../services/webhook-delivery.ts';
import { makeTestApp, type Client } from '../testing.ts';
import { newThread, world } from './threads.testkit.ts';

// Phase 1 review fixes for credentials, agents, OAuth and webhooks (SEC2, SEC3, SEC9-SEC11, CODEX5,
// CODEX6, approval webhooks). SEC12 lives in credentials.test.ts beside the test it reverses.

const PUBLIC = [{ address: '93.184.215.14', family: 4 }];

async function setup() {
  const t = makeTestApp();
  configureWebhooks(t.db, { lookup: async () => PUBLIC });
  const w = await world(t);
  const bearer = (token: string) => {
    const c = t.client();
    c.bearer = token;
    c.csrf = false;
    return c;
  };
  return { t, w, bearer };
}

type W = Awaited<ReturnType<typeof setup>>['w'];

async function agentOwnedBy(w: W, ownerId: number, extra: Record<string, unknown> = {}) {
  const res = await w.admin.post(`/workspaces/${w.ws}/agents`, { name: 'Helper', ownerId, channelIds: [w.pub], ...extra });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  return res.json.agent as { id: number; mentionPolicy: string };
}

async function agentKey(as: Client, agentId: number, scopes = ['threads:read', 'channels:read', 'events:read']) {
  const res = await as.post(`/agents/${agentId}/credentials`, { name: 'runtime', scopes });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  return res.json as { token: string; credential: { id: number } };
}

async function endpoint(as: Client, ws: number, body: Record<string, unknown> = {}) {
  const res = await as.post(`/workspaces/${ws}/webhook-endpoints`, { url: 'https://hooks.example.com/a', types: ['thread.created'], ...body });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  return res.json.id as number;
}

const endpointRow = (db: ReturnType<typeof makeTestApp>['db'], id: number) =>
  one<{ status: string; disabled_reason: string | null }>(db, 'SELECT status, disabled_reason FROM webhook_endpoints WHERE id = ?', id)!;
const revokedAt = (db: ReturnType<typeof makeTestApp>['db'], id: number) =>
  one<{ r: number | null }>(db, 'SELECT revoked_at AS r FROM credentials WHERE id = ?', id)!.r;

test('SEC2: removing a member pauses their agents, revokes the agent keys they minted there and disables their endpoints, in one go', async () => {
  const { t, w } = await setup();
  try {
    const agent = await agentOwnedBy(w, w.ids.bob);
    const bobKey = await agentKey(w.bob, agent.id);
    const adminKey = await agentKey(w.admin, agent.id);
    const forAgent = await endpoint(w.bob, w.ws, { ownerId: agent.id });
    const forBob = await endpoint(w.bob, w.ws);
    const byAdmin = await endpoint(w.admin, w.ws);

    assert.equal((await w.admin.del(`/workspaces/${w.ws}/users/${w.ids.bob}`)).status, 200);

    const row = one<{ owner_id: number | null; status: string }>(t.db, 'SELECT owner_id, status FROM agents WHERE user_id = ?', agent.id)!;
    assert.deepEqual({ ...row }, { owner_id: null, status: 'paused' });
    assert.notEqual(revokedAt(t.db, bobKey.credential.id), null, "the key bob minted is revoked");
    assert.equal(resolveCredential(t.db, bobKey.token, 'api')?.status, 'invalid');
    assert.equal(revokedAt(t.db, adminKey.credential.id), null, "the admin's key stays for when the agent resumes");
    assert.equal(endpointRow(t.db, forAgent).status, 'disabled', "the endpoint of bob's agent is disabled");
    assert.equal(endpointRow(t.db, forBob).status, 'disabled', 'the endpoint bob made is disabled');
    assert.equal(endpointRow(t.db, byAdmin).status, 'enabled', "someone else's endpoint stays");
    const agentJson = (await w.admin.get(`/agents/${agent.id}`)).json.agent;
    assert.equal(agentJson.ownerId, null);
    assert.equal(agentJson.status, 'paused');
  } finally {
    t.cleanup();
  }
});

test('SEC3: an endpoint stops with the credential that created it, but survives that credential being rotated', async () => {
  const { t, w, bearer } = await setup();
  try {
    const scopes = ['agents:admin', 'events:read', 'threads:read'];
    const make = async () => (await w.bob.post('/me/credentials', { name: 'hooks', scopes, workspaceId: w.ws })).json as { token: string; credential: { id: number } };

    const revoked = await make();
    const ep1 = await endpoint(bearer(revoked.token), w.ws);
    assert.equal(one<{ c: number }>(t.db, 'SELECT credential_id AS c FROM webhook_endpoints WHERE id = ?', ep1)!.c, revoked.credential.id);
    assert.equal((await w.bob.del(`/me/credentials/${revoked.credential.id}`)).status, 200);
    assert.deepEqual({ ...endpointRow(t.db, ep1) }, { status: 'disabled', disabled_reason: 'credential_revoked' });

    const rotated = await make();
    const ep2 = await endpoint(bearer(rotated.token), w.ws);
    const next = await w.bob.post(`/me/credentials/${rotated.credential.id}/rotate`);
    assert.equal(next.status, 201);
    assert.equal(endpointRow(t.db, ep2).status, 'enabled', 'a rotation carries the endpoint over');
    assert.equal((await w.bob.del(`/me/credentials/${next.json.credential.id}`)).status, 200);
    assert.equal(endpointRow(t.db, ep2).status, 'disabled', 'revoking the rotated key stops it');

    const expiring = await make();
    const ep3 = await endpoint(bearer(expiring.token), w.ws);
    run(t.db, 'UPDATE credentials SET expires_at = ? WHERE id = ?', now() - 1, expiring.credential.id);
    await newThread(w.bob, w.pub);
    const sent: unknown[] = [];
    const send: Sender = async (req) => (sent.push(req), { status: 200, headers: {} });
    await createWebhookWorker(t.deps, { send }).tick();
    assert.equal(sent.length, 0, 'nothing goes out once the creating credential expired');
    assert.deepEqual({ ...endpointRow(t.db, ep3) }, { status: 'disabled', disabled_reason: 'credential_expired' });
  } finally {
    t.cleanup();
  }
});

test('approval.* webhooks reach an endpoint whose creator holds approvals:request', async () => {
  const { t, w } = await setup();
  try {
    const ep = insertEndpoint(t.db, t.config, {
      workspaceId: w.ws, ownerUserId: w.ids.admin, url: 'https://hooks.example.com/a', types: ['approval.*'], createdBy: w.ids.admin,
      reach: { scopes: ['events:read', 'approvals:request'], channelIds: null },
    });
    eventLogFor(t.db).record({ type: 'approval.created', workspaceId: w.ws, data: { id: 1 }, audience: { users: [w.ids.admin] } });
    const sent: { body: string }[] = [];
    const send: Sender = async (req) => (sent.push(req), { status: 200, headers: {} });
    await createWebhookWorker(t.deps, { send }).tick();
    const statuses = all<{ status: string; last_error: string | null }>(t.db, 'SELECT status, last_error FROM webhook_deliveries WHERE endpoint_id = ?', ep.id);
    assert.deepEqual(statuses.map((d) => d.status), ['delivered'], JSON.stringify(statuses));
    assert.equal(JSON.parse(sent[0]!.body).type, 'approval.created');
  } finally {
    t.cleanup();
  }
});

test("SEC9: OAuth grants can't carry administrative scopes, and apps are registered from a session only", async () => {
  const { t, w, bearer } = await setup();
  try {
    for (const scope of ['agents:admin', 'apps:admin', 'members:admin', 'webhooks:admin', 'export:admin', 'audit:read']) {
      const parsed = parseScopes(`threads:read ${scope}`);
      assert.ok(parsed instanceof OAuthError, scope);
      assert.equal(parsed.error, 'invalid_scope');
    }
    assert.deepEqual(parseScopes('threads:read threads:write'), ['threads:read', 'threads:write']);
    const pat = (await w.admin.post('/me/credentials', { name: 'apps', scopes: ['apps:admin'] })).json.token as string;
    const viaToken = await bearer(pat).post(`/workspaces/${w.ws}/apps`, { name: 'Robot', redirectUris: ['https://robot.example.com/cb'] });
    assert.equal(viaToken.status, 403);
    assert.equal(viaToken.json.code, 'session_required');
    const viaSession = await w.admin.post(`/workspaces/${w.ws}/apps`, { name: 'Robot', redirectUris: ['https://robot.example.com/cb'] });
    assert.equal(viaSession.status, 201, JSON.stringify(viaSession.json));
  } finally {
    t.cleanup();
  }
});

test("SEC10: an agent key reaches only what its minter can see now; DMs stay; an owner doesn't see approvals in hidden places", async () => {
  const { t, w, bearer } = await setup();
  try {
    const agent = await agentOwnedBy(w, w.ids.bob);
    const board = (await w.admin.post(`/workspaces/${w.ws}/channels`, { name: 'Board', public: false, userIds: [w.ids.cara, agent.id] })).json.channel.id as number;
    const boardThread = await newThread(w.admin, board);
    const pubThread = await newThread(w.admin, w.pub);
    const key = await agentKey(w.bob, agent.id);
    const k = bearer(key.token);

    assert.equal((await k.get(`/threads/${pubThread.id}`)).status, 200);
    assert.equal((await k.get(`/threads/${boardThread.id}`)).status, 404, "bob can't see Board, so his key for the agent can't either");
    const resolved = resolveCredential(t.db, key.token, 'api')!;
    assert.equal(resolved.status, 'ok');
    assert.ok(!resolved.credential.channelIds!.includes(board));
    assert.equal(channelFenced(resolved.credential), false, "the agent's conversations stay reachable");

    const ev = { type: 'thread.created', workspaceId: w.ws, data: { id: boardThread.id, channelId: board }, audience: { channel: board }, channelId: board };
    eventLogFor(t.db).record(ev);
    const row = one<EventRow>(t.db, 'SELECT * FROM events ORDER BY seq DESC LIMIT 1')!;
    assert.equal(new Viewer(t.db, { userId: agent.id, credential: resolved.credential }).allows(row), false);

    assert.equal((await w.admin.put(`/channels/${board}/members`, { userIds: [w.ids.cara, agent.id, w.ids.bob] })).status, 200);
    assert.equal((await k.get(`/threads/${boardThread.id}`)).status, 200, 'checked at use time: once bob sees Board, so does the key');

    const approval = { requested_by: agent.id, workspace_id: w.ws, thread_id: pubThread.id, channel_id: w.pub, conversation_id: null, approvers: '[]' } as unknown as ApprovalRow;
    assert.equal(canSeeApproval(t.db, approval, w.ids.bob), true);
    assert.equal(canSeeApproval(t.db, { ...approval, thread_id: null, channel_id: w.guestRoom }, w.ids.bob), false, "the owner can't read a request sitting where they can't see");
    assert.equal(canSeeApproval(t.db, { ...approval, thread_id: null, channel_id: null }, w.ids.bob), true, 'a request with no place is the owner\'s');
  } finally {
    t.cleanup();
  }
});

test("SEC10: an agent key stops when its minter leaves the workspace, even before revocation", async () => {
  const { t, w } = await setup();
  try {
    const agent = await agentOwnedBy(w, w.ids.bob);
    const key = await agentKey(w.admin, agent.id);
    assert.equal(resolveCredential(t.db, key.token, 'api')?.status, 'ok');
    run(t.db, 'UPDATE workspace_users SET removed = 1 WHERE workspace_id = ? AND user_id = ?', w.ws, w.ids.admin);
    assert.equal(resolveCredential(t.db, key.token, 'api')?.status, 'invalid');
  } finally {
    t.cleanup();
  }
});

test("SEC11: a new agent's mention policy defaults to members, so a guest can't wake it", async () => {
  const { t, w } = await setup();
  try {
    const agent = await agentOwnedBy(w, w.ids.admin, { channelIds: [w.guestRoom] });
    assert.equal(agent.mentionPolicy, 'members');
    assert.equal(agentCanBeDispatched(t.db, agent.id, { channelId: w.guestRoom }, w.ids.guest), false);
    assert.equal(agentCanBeDispatched(t.db, agent.id, { channelId: w.guestRoom }, w.ids.bob), true);
    const other = await agentOwnedBy(w, w.ids.admin);
    assert.equal(agentCanBeDispatched(t.db, agent.id, { channelId: w.guestRoom }, other.id), true, 'another agent still hands work over');
  } finally {
    t.cleanup();
  }
});

test('CODEX5: DELETE /me/tokens/:id still takes the id a token had before credentials existed', async () => {
  const { t, w } = await setup();
  try {
    const res = await w.bob.post('/me/tokens', { name: 'old script' });
    const id = res.json.apiToken.id as number;
    const hash = one<{ h: string }>(t.db, 'SELECT token_hash AS h FROM credentials WHERE id = ?', id)!.h;
    run(t.db, 'INSERT INTO api_tokens (id, user_id, name, token_hash, created_at) VALUES (?, ?, ?, ?, ?)', id + 500, w.ids.bob, 'old script', hash, now());
    assert.equal((await w.bob.del(`/me/tokens/${id + 500}`)).status, 200);
    assert.notEqual(revokedAt(t.db, id), null);
    assert.equal((await w.bob.del(`/me/tokens/${id + 501}`)).status, 404);
  } finally {
    t.cleanup();
  }
});

test('CODEX6: the shared stream validity check honours the legacy cut-off', async () => {
  const { t, w } = await setup();
  try {
    const token = (await w.bob.post('/me/tokens', { name: 'stream' })).json.token as string;
    const credential = resolveCredential(t.db, token, 'api')!.credential;
    const log = eventLogFor(t.db);
    assert.equal(log.stillValid(credential), true);
    setSetting(t.db, 'legacy_token_cutoff', String(now() - 1));
    assert.equal(log.stillValid(credential), false, 'a socket or stream opened before the cut-off closes at the next sweep');
  } finally {
    t.cleanup();
  }
});
