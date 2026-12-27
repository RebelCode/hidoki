import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { z } from 'zod';
import { defineRoute } from '../api/registry.ts';
import { createApp } from '../app.ts';
import { issueCredential, resolveCredential, SCOPES, type Credential } from '../auth/credentials.ts';
import { all, one, openDb, run } from '../db/db.ts';
import { migrate } from '../db/migrate.ts';
import type { Mailer } from '../mailer.ts';
import { agentCanBeDispatched, canSeeChannel } from '../permissions.ts';
import { Hub } from '../realtime/hub.ts';
import { authorStamp } from '../services/agents.ts';
import { eventLogFor } from '../services/event-log.ts';
import { configureWebhooks, createWebhookWorker, enqueuePing, insertEndpoint } from '../services/webhook-delivery.ts';
import { prepareSetupCode } from '../services/setup.ts';
import { inviteUser, setupAdmin, testConfig, Client } from '../testing.ts';
import { commentJson, createCommentRecord } from './comments.ts';
import { requireThread } from './threads.ts';

const MINUTE = 60_000;
const DAY_S = 86400;

// Thread routes move into the registry with P7; until then this stands in for a scoped post.
const postAsCaller = defineRoute({
  operationId: 'testAgentComment',
  method: 'POST',
  path: '/test/threads/:id/comments',
  summary: 'Post a comment as the caller',
  scopes: ['threads:write'],
  params: z.object({ id: z.coerce.number().int().positive() }),
  body: z.object({ content: z.string().min(1) }),
  handler: ({ deps, input, user, credential, mutate }) => {
    const thread = requireThread(deps.db, user!.id, input.params.id);
    const row = mutate({ type: 'thread', id: thread.id, channelId: thread.channel_id, workspaceId: thread.workspace_id }, () =>
      createCommentRecord(deps, { thread, content: input.body.content, creatorId: user!.id, creatorName: user!.name }));
    return { status: 201, body: { comment: commentJson(deps.db, row, user!.id), stamp: authorStamp(user!, credential) } };
  },
});

function makeApp() {
  const config = testConfig();
  const db = openDb(':memory:');
  migrate(db);
  prepareSetupCode(db, config.setupCode);
  const mailer: Mailer = { enabled: false, send: async () => undefined };
  const { app, deps } = createApp({ db, config, hub: new Hub(db), mailer, operations: [postAsCaller] });
  return { app, deps, db, config, client: () => new Client(app), cleanup: () => db.close() };
}

async function setup() {
  const t = makeApp();
  const { admin, user, workspace } = await setupAdmin(t as any);
  const bearer = (token: string) => {
    const c = t.client();
    c.bearer = token;
    c.csrf = false;
    return c;
  };
  const channel = one<{ id: number }>(t.db, 'SELECT id FROM channels WHERE workspace_id = ? ORDER BY id LIMIT 1', workspace.id)!;
  return { t, admin, user, ws: workspace.id as number, channelId: channel.id, bearer };
}

function fakeClock() {
  mock.timers.enable({ apis: ['Date'], now: Date.now() });
  return { tick: (ms: number) => mock.timers.tick(ms), reset: () => mock.timers.reset() };
}

const codeOf = (json: any) => json?.code ?? json?.error?.code;

test('an admin creates an agent and its key from a fresh session', async () => {
  const clock = fakeClock();
  const { t, admin, user, ws, bearer } = await setup();
  try {
    const created = await admin.post(`/workspaces/${ws}/agents`, { name: 'Docs Bot', description: 'Answers docs questions', modelLabel: 'Claude Opus 5.5' });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const agent = created.json.agent;
    assert.equal(agent.object, 'agent');
    assert.equal(agent.name, 'Docs Bot');
    assert.equal(agent.ownerId, user.id);
    assert.equal(agent.workspaceId, ws);
    assert.equal(agent.modelLabel, 'Claude Opus 5.5');
    assert.equal(agent.visibility, 'guest');
    assert.equal(agent.status, 'active');
    assert.equal(agent.user.kind, 'agent');
    assert.equal(agent.user.bot, true);
    const row = one<{ kind: string; bot: number; email: string; password_hash: string | null }>(t.db, 'SELECT kind, bot, email, password_hash FROM users WHERE id = ?', agent.id)!;
    assert.deepEqual({ ...row }, { kind: 'agent', bot: 1, email: `agent-${agent.id}@agents.invalid`, password_hash: null });
    assert.equal(one<{ role: string }>(t.db, 'SELECT role FROM workspace_users WHERE workspace_id = ? AND user_id = ?', ws, agent.id)?.role, 'GUEST');

    const key = await admin.post(`/agents/${agent.id}/credentials`, { name: 'runtime', scopes: ['threads:read', 'threads:write'] });
    assert.equal(key.status, 201, JSON.stringify(key.json));
    assert.match(key.json.token, /^hdk_agk_/);
    assert.equal(key.json.credential.kind, 'agk');
    assert.equal(key.json.credential.workspaceId, ws);
    assert.deepEqual(key.json.credential.scopes, ['threads:read', 'threads:write']);
    assert.ok(Math.abs(key.json.credential.expiresAt - (Date.now() / 1000 + 90 * DAY_S)) < 5, 'agent keys default to 90 days');
    const resolved = resolveCredential(t.db, key.json.token, 'api');
    assert.equal(resolved?.status, 'ok');
    assert.equal(resolved?.user?.id, agent.id, 'the key acts as the agent, not as the person who made it');
    assert.equal((await admin.get(`/agents/${agent.id}/credentials`)).json.data.length, 1);

    const agentClient = bearer(key.json.token);
    const selfMint = await agentClient.post(`/agents/${agent.id}/credentials`, { name: 'more', scopes: ['threads:read'] });
    assert.equal(selfMint.status, 403);
    assert.equal(codeOf(selfMint.json), 'session_required');
    const agentMakesAgent = await agentClient.post(`/workspaces/${ws}/agents`, { name: 'Child' });
    assert.equal(agentMakesAgent.status, 403);

    const pat = issueCredential(t.db, { userId: user.id, kind: 'pat', scopes: [...SCOPES] }).token;
    const patMint = await bearer(pat).post(`/agents/${agent.id}/credentials`, { name: 'via pat', scopes: ['threads:read'] });
    assert.equal(patMint.status, 403);
    assert.equal(codeOf(patMint.json), 'session_required');

    const rotated = await admin.post(`/agents/${agent.id}/credentials/${key.json.credential.id}/rotate`);
    assert.equal(rotated.status, 201, JSON.stringify(rotated.json));
    assert.match(rotated.json.token, /^hdk_agk_/);
    clock.tick(23 * 60 * MINUTE);
    assert.equal(resolveCredential(t.db, key.json.token, 'api')?.status, 'ok', 'the old key works for a day after rotation');
    clock.tick(2 * 60 * MINUTE);
    assert.equal(resolveCredential(t.db, key.json.token, 'api')?.status, 'invalid');

    const stale = await admin.post(`/agents/${agent.id}/credentials`, { name: 'stale', scopes: ['threads:read'] });
    assert.equal(stale.status, 403);
    assert.equal(stale.json.code, 'reauth_required');
    assert.equal(all(t.db, "SELECT id FROM credentials WHERE kind = 'agk' AND name = 'stale'").length, 0);

    const revoked = await admin.del(`/agents/${agent.id}/credentials/${rotated.json.credential.id}`);
    assert.equal(revoked.status, 200, JSON.stringify(revoked.json));
    assert.equal(resolveCredential(t.db, rotated.json.token, 'api')?.status, 'invalid');
  } finally {
    clock.reset();
    t.cleanup();
  }
});

test("a member can't create an agent unless the workspace allows it, and a guest never can", async () => {
  const { t, admin, ws } = await setup();
  try {
    const { client: member, user: memberUser } = await inviteUser(t as any, admin, ws, 'mia@example.com', 'USER');
    const { client: guest } = await inviteUser(t as any, admin, ws, 'gus@example.com', 'GUEST');
    const refused = await member.post(`/workspaces/${ws}/agents`, { name: 'Mia Bot' });
    assert.equal(refused.status, 403, JSON.stringify(refused.json));
    assert.equal(all(t.db, "SELECT id FROM users WHERE kind = 'agent'").length, 0);
    assert.equal((await member.put(`/workspaces/${ws}/agent-settings`, { membersCanCreateAgents: true })).status, 403);
    assert.equal((await admin.get(`/workspaces/${ws}/agent-settings`)).json.membersCanCreateAgents, false);

    const allowed = await admin.put(`/workspaces/${ws}/agent-settings`, { membersCanCreateAgents: true });
    assert.equal(allowed.status, 200, JSON.stringify(allowed.json));
    assert.equal(allowed.json.membersCanCreateAgents, true);
    const mine = await member.post(`/workspaces/${ws}/agents`, { name: 'Mia Bot' });
    assert.equal(mine.status, 201, JSON.stringify(mine.json));
    assert.equal(mine.json.agent.ownerId, memberUser.id);
    const key = await member.post(`/agents/${mine.json.agent.id}/credentials`, { name: 'runtime', scopes: ['threads:read'] });
    assert.equal(key.status, 201, JSON.stringify(key.json));
    assert.equal((await guest.post(`/workspaces/${ws}/agents`, { name: 'Gus Bot' })).status, 403);

    const adminsAgent = (await admin.post(`/workspaces/${ws}/agents`, { name: 'Ops Bot' })).json.agent;
    const notTheirs = await member.post(`/agents/${adminsAgent.id}/credentials`, { name: 'x', scopes: ['threads:read'] });
    assert.equal(notTheirs.status, 404);
    assert.equal((await admin.post(`/agents/${mine.json.agent.id}/credentials`, { name: 'admin', scopes: ['threads:read'] })).status, 201, 'an admin manages any agent');
    const raise = await member.patch(`/agents/${mine.json.agent.id}`, { visibility: 'member' });
    assert.equal(raise.status, 403, 'only an admin raises an agent to member visibility');
    assert.equal((await member.patch(`/agents/${mine.json.agent.id}`, { description: 'Helps Mia' })).status, 200);
  } finally {
    t.cleanup();
  }
});

test('the agent posts as itself, and only in channels it was added to', async () => {
  const { t, admin, ws, channelId, bearer } = await setup();
  try {
    const { user: memberUser } = await inviteUser(t as any, admin, ws, 'mia@example.com', 'USER');
    const agent = (await admin.post(`/workspaces/${ws}/agents`, { name: 'Docs Bot' })).json.agent;
    const token = (await admin.post(`/agents/${agent.id}/credentials`, { name: 'runtime', scopes: ['threads:read', 'threads:write'] })).json.token as string;
    const thread = (await admin.post(`/channels/${channelId}/threads`, { title: 'Docs question', content: 'Where is the API guide?' })).json.thread;

    assert.equal(canSeeChannel(t.db, agent.id, channelId), false, 'a new agent sees only channels it was added to, public or not');
    assert.equal(agentCanBeDispatched(t.db, agent.id, { channelId }), false);
    assert.equal(agentCanBeDispatched(t.db, agent.id, { threadId: thread.id }), false);
    const hidden = await bearer(token).post(`/test/threads/${thread.id}/comments`, { content: 'hello' });
    assert.equal(hidden.status, 404, JSON.stringify(hidden.json));
    assert.equal(all(t.db, 'SELECT id FROM comments WHERE creator = ?', agent.id).length, 0);

    const members = (await admin.get(`/channels/${channelId}`)).json.channel.memberIds as number[];
    assert.equal((await admin.put(`/channels/${channelId}/members`, { userIds: [...members, agent.id] })).status, 200);
    assert.equal(canSeeChannel(t.db, agent.id, channelId), true);
    assert.equal(agentCanBeDispatched(t.db, agent.id, { threadId: thread.id }, memberUser.id), true);

    const posted = await bearer(token).post(`/test/threads/${thread.id}/comments`, { content: 'The guide is in docs/api.' });
    assert.equal(posted.status, 201, JSON.stringify(posted.json));
    assert.equal(posted.json.comment.creator, agent.id, 'the agent is the author of record');
    assert.equal(posted.json.comment.mask, null, 'no webhook mask');
    const listed = (await admin.get(`/threads/${thread.id}/comments`)).json.comments as { creator: number; content: string }[];
    assert.equal(listed.find((c) => c.content === 'The guide is in docs/api.')?.creator, agent.id);
    const users = (await admin.get(`/workspaces/${ws}/users`)).json.users as { id: number; kind: string; bot: boolean }[];
    assert.deepEqual(users.filter((u) => u.id === agent.id).map((u) => [u.kind, u.bot]), [['agent', true]]);
    assert.ok(users.filter((u) => u.id !== agent.id).every((u) => u.kind === 'human'));

    assert.equal((await admin.patch(`/agents/${agent.id}`, { mentionPolicy: 'owner' })).status, 200);
    assert.equal(agentCanBeDispatched(t.db, agent.id, { threadId: thread.id }, memberUser.id), false, 'owner-only agents ignore other people');
    assert.equal(agentCanBeDispatched(t.db, agent.id, { threadId: thread.id }, agent.ownerId), true);

    const { id: dmChannel } = (await admin.post(`/workspaces/${ws}/channels`, { name: 'private', public: false })).json.channel;
    assert.equal(agentCanBeDispatched(t.db, agent.id, { threadId: thread.id, channelId: dmChannel }), false, 'every place named must be visible');

    const agentCredential = resolveCredential(t.db, token, 'api')!.credential;
    assert.equal(eventLogFor(t.db).stillValid(agentCredential), true);
    assert.equal((await admin.patch(`/agents/${agent.id}`, { status: 'paused' })).status, 200);
    assert.equal(eventLogFor(t.db).stillValid(agentCredential), false, "a paused agent's sockets and streams close and can't reopen");
    assert.equal(agentCanBeDispatched(t.db, agent.id, { threadId: thread.id }, agent.ownerId), false, 'a paused agent is never dispatched');
    const paused = await bearer(token).post(`/test/threads/${thread.id}/comments`, { content: 'still here' });
    assert.equal(paused.status, 403);
    assert.equal(paused.json.code, 'agent_paused');
    assert.equal((await admin.patch(`/agents/${agent.id}`, { status: 'active' })).status, 200);
    assert.equal((await bearer(token).post(`/test/threads/${thread.id}/comments`, { content: 'back' })).status, 201);
  } finally {
    t.cleanup();
  }
});

test('an admin can raise an agent to member visibility', async () => {
  const { t, admin, ws, channelId } = await setup();
  try {
    const agent = (await admin.post(`/workspaces/${ws}/agents`, { name: 'Docs Bot' })).json.agent;
    assert.equal(canSeeChannel(t.db, agent.id, channelId), false);
    const raised = await admin.patch(`/agents/${agent.id}`, { visibility: 'member' });
    assert.equal(raised.status, 200, JSON.stringify(raised.json));
    assert.equal(raised.json.agent.visibility, 'member');
    assert.equal(canSeeChannel(t.db, agent.id, channelId), true, 'member visibility sees public channels');
    run(t.db, 'UPDATE workspace_users SET role = ? WHERE user_id = ?', 'ADMIN', agent.id);
    assert.equal((await admin.get(`/agents/${agent.id}`)).json.agent.visibility, 'admin', 'an admin agent is reported as one, not as a member');
  } finally {
    t.cleanup();
  }
});

test('authorStamp marks MCP writes, apps that take runs and agents as AI, and plain apps and a REST PAT as neither', () => {
  const person = { kind: 'human', app: 0 } as const;
  const agent = { kind: 'agent', app: 0 } as const;
  const site = { kind: 'agent', app: 1 } as const;
  const base: Credential = {
    id: 1, kind: 'pat', userId: 1, workspaceId: null, clientId: null, grantId: null, scopes: [], channelIds: null,
    resources: ['api', 'mcp'], legacy: false, apiVersion: null, tokenHash: 'x',
  };
  assert.deepEqual(authorStamp(person, base), { ai: false, viaClientId: null });
  assert.deepEqual(authorStamp(person, base, 'api'), { ai: false, viaClientId: null });
  assert.deepEqual(authorStamp(person, { ...base, kind: 'session' }), { ai: false, viaClientId: null });
  assert.deepEqual(authorStamp(person, { ...base, legacy: true }), { ai: false, viaClientId: null });
  assert.deepEqual(authorStamp(person, null), { ai: false, viaClientId: null });
  const oat: Credential = { ...base, kind: 'oat', clientId: 7, grantId: 3, resources: ['api'], scopes: ['threads:write'] };
  assert.deepEqual(authorStamp(person, oat), { ai: false, viaClientId: 7 });
  assert.deepEqual(authorStamp(person, { ...oat, scopes: ['threads:write', 'runs:write'] }), { ai: true, viaClientId: 7 });
  assert.deepEqual(authorStamp(person, { ...oat, resources: ['mcp'] }, 'mcp'), { ai: true, viaClientId: 7 });
  assert.deepEqual(authorStamp(agent, oat), { ai: true, viaClientId: 7 });
  assert.deepEqual(authorStamp(site, oat), { ai: false, viaClientId: 7 });
  assert.deepEqual(authorStamp(person, base, 'mcp'), { ai: true, viaClientId: null });
  assert.deepEqual(authorStamp(agent, { ...base, kind: 'agk' }), { ai: true, viaClientId: null });
});

test('migration 38 adds the agent columns, marks imported bots as integrations, and reruns cleanly', () => {
  const db = openDb(':memory:');
  try {
    migrate(db);
    const cols = (table: string) => all<{ name: string }>(db, `PRAGMA table_info(${table})`).map((c) => c.name);
    assert.ok(cols('users').includes('kind'));
    for (const table of ['threads', 'comments', 'conversation_messages']) {
      assert.ok(cols(table).includes('ai'), `${table}.ai`);
      assert.ok(cols(table).includes('via_client_id'), `${table}.via_client_id`);
    }
    assert.ok(cols('agents').includes('owner_id'));
    run(db, "INSERT INTO users (id, email, name, bot, created_at) VALUES (900, 'hook@import.invalid', 'GitHub', 1, 0)");
    run(db, "INSERT INTO users (id, email, name, created_at) VALUES (901, 'p@example.com', 'Pat', 0)");
    assert.equal(one<{ kind: string }>(db, 'SELECT kind FROM users WHERE id = 900')?.kind, 'integration');
    assert.equal(one<{ kind: string }>(db, 'SELECT kind FROM users WHERE id = 901')?.kind, 'human');
    run(db, "INSERT INTO users (id, email, name, kind, created_at) VALUES (902, 'a@agents.invalid', 'Agent', 'agent', 0)");
    assert.equal(one<{ bot: number }>(db, 'SELECT bot FROM users WHERE id = 902')?.bot, 1, 'bot follows kind for the Twist wire format');
    run(db, "UPDATE settings SET value = '37' WHERE key = 'schema_version'");
    assert.doesNotThrow(() => migrate(db));
    assert.equal(one<{ kind: string }>(db, 'SELECT kind FROM users WHERE id = 900')?.kind, 'integration');
  } finally {
    db.close();
  }
});

test("the members list can't make an agent a workspace admin", async () => {
  const { t, admin, ws } = await setup();
  try {
    const agent = (await admin.post(`/workspaces/${ws}/agents`, { name: 'Docs Bot' })).json.agent;
    const promote = await admin.patch(`/workspaces/${ws}/users/${agent.id}`, { role: 'ADMIN' });
    assert.equal(promote.status, 403, JSON.stringify(promote.json));
    assert.equal(promote.json.error.code, 'agent_not_admin');
    assert.equal(one<{ role: string }>(t.db, 'SELECT role FROM workspace_users WHERE workspace_id = ? AND user_id = ?', ws, agent.id)?.role, 'GUEST');
    assert.equal((await admin.patch(`/workspaces/${ws}/users/${agent.id}`, { role: 'USER' })).status, 200, 'member visibility is still an admin choice');
    assert.equal((await admin.get(`/agents/${agent.id}`)).json.agent.visibility, 'member');
    const { user: person } = await inviteUser(t as any, admin, ws, 'mia@example.com', 'USER');
    assert.equal((await admin.patch(`/workspaces/${ws}/users/${person.id}`, { role: 'ADMIN' })).status, 200, 'people are unaffected');
  } finally {
    t.cleanup();
  }
});

test('an admin picks the owner and avatar, and the list shows when the agent was last active', async () => {
  const { t, admin, ws, bearer } = await setup();
  try {
    const { client: member, user: mia } = await inviteUser(t as any, admin, ws, 'mia@example.com', 'USER');
    const { user: gus } = await inviteUser(t as any, admin, ws, 'gus@example.com', 'GUEST');
    const form = new FormData();
    form.append('workspaceId', String(ws));
    form.append('file', new File([Buffer.from('89504e470d0a1a0a', 'hex')], 'bot.png', { type: 'image/png' }));
    const file = await admin.req('POST', '/files', form);
    assert.equal(file.status, 201, JSON.stringify(file.json));
    const created = await admin.post(`/workspaces/${ws}/agents`, { name: 'Docs Bot', ownerId: mia.id, avatarFileId: file.json.fileId });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    assert.equal(created.json.agent.ownerId, mia.id);
    assert.ok(created.json.agent.avatarUrl, 'the avatar is set');
    assert.equal((await member.get(created.json.agent.avatarUrl.replace('/api/v1', ''))).status, 200, 'members can load it');
    assert.equal((await admin.post(`/workspaces/${ws}/agents`, { name: 'Guest Bot', ownerId: gus.id })).status, 422, 'a guest cannot own an agent');
    await admin.put(`/workspaces/${ws}/agent-settings`, { membersCanCreateAgents: true });
    assert.equal((await member.post(`/workspaces/${ws}/agents`, { name: 'Mine', ownerId: 1 })).status, 403, 'members only create agents they own');

    assert.equal(created.json.agent.lastActiveAt, null);
    const token = (await admin.post(`/agents/${created.json.agent.id}/credentials`, { name: 'k', scopes: ['users:read'] })).json.token;
    assert.equal((await bearer(token).get(`/agents/${created.json.agent.id}`)).status, 200);
    assert.ok((await admin.get(`/workspaces/${ws}/agents`)).json.data[0].lastActiveAt > 0);
  } finally {
    t.cleanup();
  }
});

test('a paused agent stops getting webhooks', async () => {
  const { t, admin, ws } = await setup();
  try {
    configureWebhooks(t.db, { lookup: async () => [{ address: '93.184.215.14', family: 4 }] });
    const agent = (await admin.post(`/workspaces/${ws}/agents`, { name: 'Hook Bot' })).json.agent;
    const ep = insertEndpoint(t.db, t.config, { workspaceId: ws, ownerUserId: agent.id, url: 'https://hooks.example.com/a', types: ['thread.created'], createdBy: agent.ownerId,
      reach: { scopes: ['threads:read', 'workspace:read'], channelIds: null } });
    const sent: unknown[] = [];
    const worker = createWebhookWorker(t.deps, { send: async (req) => (sent.push(req), { status: 200, headers: {} }) });
    enqueuePing(t.db, { id: ep.id, workspace_id: ws });
    await worker.tick();
    assert.equal(sent.length, 1, 'an active agent gets its webhook');
    assert.equal((await admin.patch(`/agents/${agent.id}`, { status: 'paused' })).status, 200);
    const { deliveryId } = enqueuePing(t.db, { id: ep.id, workspace_id: ws });
    await worker.tick();
    assert.equal(sent.length, 1, 'nothing goes out while it is paused');
    assert.equal(one<{ status: string }>(t.db, 'SELECT status FROM webhook_deliveries WHERE id = ?', deliveryId)?.status, 'dropped');
  } finally {
    t.cleanup();
  }
});

test('posts carry ai and via in their JSON: an agent key, an OAuth app, and a person', async () => {
  const { t, admin, ws, channelId, user, bearer } = await setup();
  try {
    const agent = (await admin.post(`/workspaces/${ws}/agents`, { name: 'Docs Bot', channelIds: [channelId] })).json.agent;
    const token = (await admin.post(`/agents/${agent.id}/credentials`, { name: 'k', scopes: ['threads:read', 'threads:write'] })).json.token;
    const thread = (await admin.post(`/channels/${channelId}/threads`, { title: 'Q', content: 'hi' })).json.thread;
    assert.deepEqual([thread.ai, thread.via], [false, null], 'a person writing in the web app');
    const byAgent = await bearer(token).post(`/threads/${thread.id}/comments`, { content: 'from the agent' });
    assert.equal(byAgent.status, 201, JSON.stringify(byAgent.json));
    const agentComment = byAgent.json.comment ?? byAgent.json;
    assert.equal(agentComment.ai, true);
    assert.equal(agentComment.creator ?? agentComment.author?.id, agent.id);
    run(t.db, "INSERT INTO oauth_clients (client_id, kind, workspace_id, name, redirect_uris, created_at) VALUES ('https://claude.example/app', 'registered', ?, 'Claude', '[]', 0)", ws);
    const clientId = one<{ id: number }>(t.db, "SELECT id FROM oauth_clients WHERE name = 'Claude'")!.id;
    const oat = issueCredential(t.db, { userId: user.id, kind: 'oat', clientId, scopes: ['threads:read', 'threads:write', 'runs:write'], workspaceId: ws }).token;
    const viaApp = await bearer(oat).post(`/threads/${thread.id}/comments`, { content: 'drafted by my assistant' });
    assert.equal(viaApp.status, 201, JSON.stringify(viaApp.json));
    const legacyList = (await admin.get(`/threads/${thread.id}/comments`)).json.comments as { content: string; ai: boolean; via: string | null; viaClientId: number | null }[];
    const mine = legacyList.find((c) => c.content === 'drafted by my assistant')!;
    assert.deepEqual([mine.ai, mine.via, mine.viaClientId], [true, 'Claude', clientId], 'the legacy shape the web reads carries the badge and the app');
    assert.deepEqual(legacyList.filter((c) => c.content === 'from the agent').map((c) => [c.ai, c.via]), [[true, null]]);
  } finally {
    t.cleanup();
  }
});
