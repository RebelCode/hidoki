import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { all, one, run } from '../db/db.ts';
import { authorLabel } from '../services/notify.ts';
import { setupAdmin, inviteUser } from '../testing.ts';
import { makeApiApp } from '../api/testkit.ts';
import { configureOAuth } from '../auth/oauth.ts';

// OAuth Phase 2 (API-SPEC 3.2): installing an app as an agent of its own (actor=app) and the
// client credentials grant that lets the installed app get tokens as that agent, never as a person.

const ORIGIN = 'http://localhost:8080';
const API = `${ORIGIN}/api/v1`;
const REDIRECT = 'https://bot.example/callback';

type App = { request(input: string, init?: RequestInit): Response | Promise<Response> };

async function setup() {
  const t = makeApiApp();
  const { admin, user, workspace } = await setupAdmin(t as any);
  const created = await admin.post(`/workspaces/${workspace.id}/apps`, { name: 'Deploy Bot', redirectUris: [REDIRECT], uri: 'https://bot.example' });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const general = (await admin.post(`/workspaces/${workspace.id}/channels`, { name: 'Deploys' })).json.channel;
  const other = (await admin.post(`/workspaces/${workspace.id}/channels`, { name: 'Other' })).json.channel;
  return { t, admin, user, workspace, clientId: created.json.app.clientId as string, appId: created.json.app.id as number, deploys: general, other };
}

type Setup = Awaited<ReturnType<typeof setup>>;

async function form(app: App, path: string, fields: Record<string, string>, headers: Record<string, string> = {}) {
  const res = await app.request(path, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers }, body: new URLSearchParams(fields).toString() });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

const basic = (id: string, secret: string) => ({ authorization: `Basic ${Buffer.from(`${encodeURIComponent(id)}:${encodeURIComponent(secret)}`).toString('base64')}` });

function authorizeParams(s: Setup, over: Record<string, string | null> = {}) {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const base: Record<string, string | null> = {
    response_type: 'code', client_id: s.clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256',
    scope: 'channels:read threads:read threads:write', state: 'st', resource: API, actor: 'app', ...over,
  };
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(base)) if (v !== null) params.set(k, v);
  return { params, verifier };
}

async function decide(s: Setup, as: Setup['admin'], params: URLSearchParams, decision: Record<string, unknown> = {}) {
  const r = await s.t.app.request('/oauth/authorize?' + params);
  assert.equal(r.status, 302, await r.clone().text());
  const location = r.headers.get('location')!;
  assert.ok(location.startsWith('/oauth/consent?'), location);
  return as.post('/oauth/authorization', { request: location.slice('/oauth/consent?'.length), approve: true, workspaceId: s.workspace.id, ...decision });
}

// Installs the app as an agent that joins #Deploys and redeems the code; returns the tokens and the agent.
async function install(s: Setup, as: Setup['admin'] = s.admin, over: Record<string, string | null> = {}) {
  const { params, verifier } = authorizeParams(s, over);
  const res = await decide(s, as, params, { channelIds: [s.deploys.id] });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  const code = new URL(res.json.redirectTo).searchParams.get('code')!;
  const tokens = await form(s.t.app, '/oauth/token', { grant_type: 'authorization_code', code, code_verifier: verifier, client_id: s.clientId, redirect_uri: REDIRECT });
  assert.equal(tokens.status, 200, JSON.stringify(tokens.json));
  const agent = one<{ user_id: number; owner_id: number; client_id: number; status: string }>(s.t.db, 'SELECT * FROM agents WHERE client_id IS NOT NULL ORDER BY user_id DESC LIMIT 1')!;
  return { tokens: tokens.json, agent };
}

async function secretFor(s: Setup) {
  const res = await s.admin.post(`/workspaces/${s.workspace.id}/apps/${s.appId}/secret`);
  assert.equal(res.status, 201, JSON.stringify(res.json));
  return res.json.clientSecret as string;
}

const clientCredentials = (s: Setup, secret: string, over: Record<string, string> = {}) =>
  form(s.t.app, '/oauth/token', { grant_type: 'client_credentials', ...over }, basic(s.clientId, secret));

function bearer(s: Setup, token: string) {
  const c = s.t.client();
  c.bearer = token;
  return c;
}

test('installing as an agent creates an agent the person owns, in the channels they picked, and its tokens act as it', async () => {
  const s = await setup();
  try {
    const { tokens, agent } = await install(s);
    assert.match(tokens.access_token, /^hdk_oat_/);
    assert.match(tokens.refresh_token, /^hdk_ort_/);
    const user = one<{ kind: string; name: string; removed: number }>(s.t.db, 'SELECT kind, name, removed FROM users WHERE id = ?', agent.user_id)!;
    assert.deepEqual({ ...user }, { kind: 'agent', name: 'Deploy Bot', removed: 0 });
    assert.equal(agent.owner_id, s.user.id);
    assert.equal(agent.client_id, s.appId);
    assert.equal(one<{ role: string }>(s.t.db, 'SELECT role FROM workspace_users WHERE workspace_id = ? AND user_id = ?', s.workspace.id, agent.user_id)?.role, 'GUEST');
    const grant = one<{ user_id: number; actor: number; channel_ids: string | null }>(s.t.db, 'SELECT * FROM oauth_grants ORDER BY id DESC LIMIT 1')!;
    assert.equal(grant.user_id, s.user.id, 'the installer consented');
    assert.equal(grant.actor, agent.user_id, 'the tokens act as the agent');

    const bot = bearer(s, tokens.access_token);
    const posted = await bot.post(`/channels/${s.deploys.id}/threads`, { title: 'Build 42', content: 'Green' });
    assert.equal(posted.status, 201, JSON.stringify(posted.json));
    assert.equal(one<{ creator: number }>(s.t.db, "SELECT creator FROM threads WHERE title = 'Build 42'")?.creator, agent.user_id);
    // A guest that wasn't added to #Other can't see it.
    assert.equal((await bot.get(`/channels/${s.other.id}/threads`)).status, 404);

    const consent = await s.admin.get('/me/apps');
    assert.equal(consent.json.data.length, 1);
    assert.deepEqual(consent.json.data[0].agent, { id: agent.user_id, name: 'Deploy Bot', ai: false });
    const ops = all<{ operation_id: string }>(s.t.db, "SELECT operation_id FROM audit_log WHERE operation_id = 'decideOAuthAuthorization'");
    assert.equal(ops.length, 1);
  } finally {
    s.t.cleanup();
  }
});

test('the consent screen says the request is an install and which workspaces the person may add agents to', async () => {
  const s = await setup();
  try {
    const member = await inviteUser(s.t as any, s.admin, s.workspace.id, 'member@example.com');
    const { params } = authorizeParams(s);
    const asAdmin = await s.admin.get('/oauth/authorization?' + params);
    assert.equal(asAdmin.status, 200, JSON.stringify(asAdmin.json));
    assert.equal(asAdmin.json.actor, 'app');
    assert.equal(asAdmin.json.workspaces[0].canInstallAgent, true);
    const asMember = await member.client.get('/oauth/authorization?' + params);
    assert.equal(asMember.json.workspaces[0].canInstallAgent, false);
    const plain = await s.admin.get('/oauth/authorization?' + authorizeParams(s, { actor: null }).params);
    assert.equal(plain.json.actor, 'user');
    const bad = await s.admin.get('/oauth/authorization?' + authorizeParams(s, { actor: 'robot' }).params);
    assert.equal(bad.status, 422);
  } finally {
    s.t.cleanup();
  }
});

// What everyone sees of an installed app, in each place that names it.
async function shownAs(s: Setup, id: number) {
  const member = (await s.admin.get(`/workspaces/${s.workspace.id}/users`)).json.users.find((u: { id: number }) => u.id === id);
  const agent = (await s.admin.get(`/agents/${id}`)).json.agent;
  return { kind: member.kind, bot: member.bot, ai: member.ai, inAgents: agent.user.ai, push: authorLabel(s.t.db, id) };
}

test('an installed app shows as an app unless it says it is an agent, and stays an agent to every rule', async () => {
  const app = { kind: 'agent', bot: true, ai: false, inAgents: false, push: 'Deploy Bot (App)' };
  const agent = { kind: 'agent', bot: true, ai: true, inAgents: true, push: 'Deploy Bot (AI)' };
  const s = await setup();
  try {
    const consent = async (over: Record<string, string | null>) => (await s.admin.get('/oauth/authorization?' + authorizeParams(s, over).params)).json.ai;
    assert.equal(await consent({}), false);
    assert.equal(await consent({ scope: 'threads:write runs:write' }), true);
    assert.equal(await consent({ resource: `${ORIGIN}/mcp` }), true);

    const site = await install(s);
    const id = site.agent.user_id;
    assert.deepEqual(await shownAs(s, id), app);
    const posted = await bearer(s, site.tokens.access_token).post(`/channels/${s.deploys.id}/threads`, { title: 'Order 7', content: 'Paid' });
    assert.equal(posted.json.ai, false);
    assert.equal(posted.json.viaClientId, s.appId);
    const read = await s.admin.get(`/threads/${posted.json.id}`);
    assert.deepEqual([read.json.thread.ai, read.json.thread.via], [false, 'Deploy Bot']);
    const transcript = await bearer(s, site.tokens.access_token).get(`/threads/${posted.json.id}/transcript`);
    assert.match(transcript.json.text ?? transcript.json.transcript ?? JSON.stringify(transcript.json), /Deploy Bot(?! \(AI\))/);

    await install(s, s.admin, { scope: 'threads:write runs:write' });
    assert.deepEqual(await shownAs(s, id), agent, 'it now asks to take runs');
    await install(s);
    assert.deepEqual(await shownAs(s, id), app, 'and now it does not');
    await install(s, s.admin, { resource: `${ORIGIN}/mcp` });
    assert.deepEqual(await shownAs(s, id), agent, 'it connects to the tools');
    await install(s);

    const key = (scopes: string[]) => s.admin.post(`/agents/${id}/credentials`, { name: 'k', scopes });
    assert.equal((await key(['threads:read'])).status, 201);
    assert.deepEqual(await shownAs(s, id), app);
    assert.equal((await key(['runs:write'])).status, 201);
    assert.deepEqual(await shownAs(s, id), agent, 'someone here gave it a key that takes runs');
    await install(s);
    assert.deepEqual(await shownAs(s, id), agent, 'connecting again leaves that as it is');

    const made = (await s.admin.post(`/workspaces/${s.workspace.id}/agents`, { name: 'Deploy Bot' })).json.agent;
    assert.deepEqual(await shownAs(s, made.id), agent, 'an agent made in settings');
  } finally {
    s.t.cleanup();
  }
});

test('only what can take runs is given one, however it is asked, and a plain app still sees the mention', async () => {
  const s = await setup();
  try {
    const settle = async () => {
      for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));
    };
    const scope = 'threads:read threads:write inbox:read approvals:request';
    const runs = (id: number, trigger?: string) =>
      all<{ id: number; trigger: string; status: string }>(s.t.db, 'SELECT id, trigger, status FROM runs WHERE agent_id = ? ORDER BY id', id).filter((r) => !trigger || r.trigger === trigger);
    // Mentions it, messages it, starts a thread it's a default recipient of, and decides on something it asked for.
    const ask = async (id: number, as?: ReturnType<typeof bearer>) => {
      const before = runs(id).length;
      const mention = `[Deploy Bot](mention://user/${id}) can you look?`;
      const thread = (await s.admin.post(`/channels/${s.deploys.id}/threads`, { title: 'T', content: mention })).json.thread;
      await s.admin.post(`/workspaces/${s.workspace.id}/conversations`, { userIds: [id], content: 'hello' });
      await s.admin.patch(`/channels/${s.deploys.id}`, { useDefaultRecipients: true, defaultRecipients: [id] });
      const plain = await s.admin.post(`/channels/${s.deploys.id}/threads`, { title: 'T', content: 'For whoever is on', recipients: [id] });
      assert.equal(plain.status, 201, JSON.stringify(plain.json));
      const asked = as ? await as.post(`/workspaces/${s.workspace.id}/approvals`, { title: 'Refund', command: { refund: 1 }, threadId: plain.json.thread.id }) : undefined;
      if (asked) {
        assert.equal(asked.status, 202, JSON.stringify(asked.json));
        run(s.t.db, "UPDATE runs SET status = 'completed' WHERE agent_id = ?", id);
        const decided = await s.admin.post(`/approvals/${asked.json.id}/decision`, { decision: 'deny', commandHash: asked.json.commandHash });
        assert.equal(decided.status, 200, JSON.stringify(decided.json));
      }
      await settle();
      return { thread, triggers: runs(id).slice(before).map((r) => r.trigger).sort() };
    };

    const site = await install(s, s.admin, { scope });
    const id = site.agent.user_id;
    const asSite = bearer(s, site.tokens.access_token);
    const asked = await ask(id, asSite);
    assert.deepEqual(asked.triggers, [], 'a plain app gets none');
    const inbox = await asSite.get('/agents/me/inbox');
    assert.equal(inbox.status, 200, JSON.stringify(inbox.json));
    assert.deepEqual(inbox.json.runs, []);
    assert.ok(inbox.json.mentions.some((m: { threadId: number }) => m.threadId === asked.thread.id), 'the mention reached it');
    assert.equal(inbox.json.conversations.length, 1, 'and the message');

    const runner = await install(s, s.admin, { scope: scope + ' runs:write' });
    assert.equal(runner.agent.user_id, id);
    assert.deepEqual((await ask(id, bearer(s, runner.tokens.access_token))).triggers, ['approval', 'dm', 'mention', 'thread'], 'an app with runs:write');
    await install(s, s.admin, { scope, resource: `${ORIGIN}/mcp` });
    run(s.t.db, "UPDATE runs SET status = 'completed' WHERE agent_id = ?", id);
    assert.deepEqual((await ask(id)).triggers, ['dm', 'mention', 'thread'], 'an MCP client');

    const waiting = runs(id).filter((r) => r.status === 'pending');
    assert.equal(waiting.length, 3);
    await install(s, s.admin, { scope });
    assert.deepEqual(runs(id).filter((r) => waiting.some((w) => w.id === r.id)).map((r) => r.status), ['cancelled', 'cancelled', 'cancelled'], 'what waited for it ends when it becomes a plain app');

    const made = (await s.admin.post(`/workspaces/${s.workspace.id}/agents`, { name: 'Deploy Bot', channelIds: [s.deploys.id] })).json.agent;
    assert.deepEqual((await ask(made.id)).triggers, ['dm', 'mention', 'thread'], 'an agent made in settings');
  } finally {
    s.t.cleanup();
  }
});

test('connecting again shows the channels the app is in to whoever may install it, and never takes one away', async () => {
  const s = await setup();
  try {
    const joined = async (as: Setup['admin'], over: Record<string, string | null> = {}) => {
      const res = await as.get('/oauth/authorization?' + authorizeParams(s, over).params);
      return res.json.workspaces[0].channels.filter((c: { joined: boolean }) => c.joined).map((c: { name: string }) => c.name);
    };
    const boss = await inviteUser(s.t as any, s.admin, s.workspace.id, 'boss@example.com', 'ADMIN');
    const member = await inviteUser(s.t as any, s.admin, s.workspace.id, 'member@example.com');
    await s.admin.put(`/workspaces/${s.workspace.id}/agent-settings`, { membersCanCreateAgents: true });
    assert.deepEqual(await joined(s.admin), [], 'nothing is installed yet');
    const { agent, tokens } = await install(s);
    const secret = (await s.admin.post(`/workspaces/${s.workspace.id}/channels`, { name: 'Secret', public: false })).json.channel;
    run(s.t.db, 'INSERT INTO channel_members (channel_id, user_id, joined_at) VALUES (?, ?, 0)', secret.id, agent.user_id);

    assert.deepEqual(await joined(s.admin), ['Deploys', 'Secret']);
    assert.deepEqual(await joined(boss.client), ['Deploys'], "an admin hears nothing of a channel they can't see");
    assert.deepEqual(await joined(member.client), [], "someone who can't install it over the owner's install isn't told");
    assert.deepEqual(await joined(s.admin, { actor: null }), [], 'an app that acts as the person is another thing');
    const asked = await bearer(s, tokens.access_token).get('/oauth/authorization?' + authorizeParams(s).params);
    assert.equal(asked.status, 403, 'the app itself never gets the answer');

    const member0 = () => all<{ channel_id: number }>(s.t.db, 'SELECT channel_id FROM channel_members WHERE user_id = ? ORDER BY channel_id', agent.user_id).map((c) => c.channel_id);
    const before = member0();
    assert.equal((await decide(s, s.admin, authorizeParams(s).params, { channelIds: [s.other.id] })).status, 200);
    assert.deepEqual(member0(), [...before, s.other.id].sort((a, b) => a - b), 'picking only the new one adds it');
    assert.equal((await decide(s, s.admin, authorizeParams(s).params, { channelIds: null })).status, 200);
    assert.equal(member0().length, 3, 'picking none removes none');
  } finally {
    s.t.cleanup();
  }
});

test('only people who may create agents can install one; installing again reuses the agent and ends the old install', async () => {
  const s = await setup();
  try {
    const member = await inviteUser(s.t as any, s.admin, s.workspace.id, 'member@example.com');
    const guest = await inviteUser(s.t as any, s.admin, s.workspace.id, 'guest@example.com', 'GUEST');
    const refused = await decide(s, member.client, authorizeParams(s).params);
    assert.equal(refused.status, 403);
    assert.equal(refused.json.code, 'admins_only');
    const guestRefused = await decide(s, guest.client, authorizeParams(s).params, { channelIds: null });
    assert.equal(guestRefused.status, 403);
    assert.equal(all(s.t.db, 'SELECT user_id FROM agents').length, 0, 'a refused install creates nothing');

    const first = await install(s);
    assert.equal((await bearer(s, first.tokens.access_token).get(`/channels/${s.deploys.id}/threads`)).status, 200);
    // Members may install once the workspace allows it, but not over an install someone else manages.
    assert.equal((await s.admin.put(`/workspaces/${s.workspace.id}/agent-settings`, { membersCanCreateAgents: true })).status, 200);
    const taken = await decide(s, member.client, authorizeParams(s).params);
    assert.equal(taken.status, 403);
    assert.equal(taken.json.code, 'already_installed');

    const second = await install(s);
    assert.equal(second.agent.user_id, first.agent.user_id, 'the same agent');
    assert.equal(all(s.t.db, 'SELECT user_id FROM agents').length, 1);
    assert.equal((await bearer(s, first.tokens.access_token).get(`/channels/${s.deploys.id}/threads`)).status, 401, 'the earlier install ended');
    assert.equal((await bearer(s, second.tokens.access_token).get(`/channels/${s.deploys.id}/threads`)).status, 200);
  } finally {
    s.t.cleanup();
  }
});

test('client credentials get a token as the installed agent, bound to its workspace and within its scopes', async () => {
  const s = await setup();
  try {
    const secret = await secretFor(s);
    assert.match(secret, /^hdk_ocs_/);
    assert.equal(one<{ n: number }>(s.t.db, 'SELECT count(*) AS n FROM oauth_clients WHERE secret_hash = ?', secret)!.n, 0, 'only the hash is stored');
    const before = await clientCredentials(s, secret);
    assert.equal(before.status, 400);
    assert.equal(before.json.error, 'unauthorized_client', 'nothing to act as until someone installs it');

    const { agent } = await install(s);
    const res = await clientCredentials(s, secret);
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.match(res.json.access_token, /^hdk_oat_/);
    assert.equal(res.json.refresh_token, undefined, 'no refresh token for client credentials');
    assert.equal(res.json.scope, 'channels:read threads:read threads:write');
    const cred = one<{ user_id: number; workspace_id: number; client_id: number; resource: string }>(s.t.db,
      "SELECT * FROM credentials WHERE kind = 'oat' ORDER BY id DESC LIMIT 1")!;
    assert.equal(cred.user_id, agent.user_id);
    assert.equal(cred.workspace_id, s.workspace.id);
    assert.equal(cred.resource, 'api');
    const bot = bearer(s, res.json.access_token);
    const posted = await bot.post(`/channels/${s.deploys.id}/threads`, { title: 'From CI', content: 'ok' });
    assert.equal(posted.status, 201, JSON.stringify(posted.json));
    assert.equal(one<{ creator: number }>(s.t.db, "SELECT creator FROM threads WHERE title = 'From CI'")?.creator, agent.user_id);

    // Workspace binding: another workspace's channel is out of reach even for its admin's app.
    const ws2 = (await s.admin.post('/workspaces', { name: 'Second' })).json.workspace;
    const elsewhere = (await s.admin.post(`/workspaces/${ws2.id}/channels`, { name: 'Far' })).json.channel;
    assert.equal((await bot.post(`/channels/${elsewhere.id}/threads`, { title: 'Far post', content: 'y' })).status, 404);
    assert.equal(one(s.t.db, "SELECT id FROM threads WHERE title = 'Far post'"), undefined);
    assert.equal((await bot.get(`/workspaces/${ws2.id}/channels`)).status, 404);

    // Scopes only narrow.
    const narrow = await clientCredentials(s, secret, { scope: 'threads:read' });
    assert.equal(narrow.status, 200, JSON.stringify(narrow.json));
    assert.equal((await bearer(s, narrow.json.access_token).post(`/channels/${s.deploys.id}/threads`, { title: 'x', content: 'y' })).status, 403);
    const wider = await clientCredentials(s, secret, { scope: 'threads:read messages:write' });
    assert.equal(wider.status, 400);
    assert.equal(wider.json.error, 'invalid_scope');
    const admin = await clientCredentials(s, secret, { scope: 'members:admin' });
    assert.equal(admin.json.error, 'invalid_scope');
    const mcp = await clientCredentials(s, secret, { resource: `${ORIGIN}/mcp` });
    assert.equal(mcp.json.error, 'invalid_target');
    // client_secret_post works too.
    const post = await form(s.t.app, '/oauth/token', { grant_type: 'client_credentials', client_id: s.clientId, client_secret: secret });
    assert.equal(post.status, 200, JSON.stringify(post.json));
  } finally {
    s.t.cleanup();
  }
});

test("client credentials can't act as a person", async () => {
  const s = await setup();
  try {
    const secret = await secretFor(s);
    // An act-as-me grant for the same app gives client credentials nothing to use.
    const { params } = authorizeParams(s, { actor: null });
    assert.equal((await decide(s, s.admin, params)).status, 200);
    const res = await clientCredentials(s, secret);
    assert.equal(res.status, 400);
    assert.equal(res.json.error, 'unauthorized_client');
    assert.equal(all(s.t.db, "SELECT id FROM credentials WHERE kind = 'oat'").length, 0);

    // No secret, a wrong one, or a secret from a public client fails client authentication.
    const none = await form(s.t.app, '/oauth/token', { grant_type: 'client_credentials', client_id: s.clientId });
    assert.equal(none.status, 401);
    assert.equal(none.json.error, 'invalid_client');
    const wrong = await clientCredentials(s, 'hdk_ocs_wrong');
    assert.equal(wrong.status, 401);
    const publicApp = (await s.admin.post(`/workspaces/${s.workspace.id}/apps`, { name: 'Public', redirectUris: [REDIRECT] })).json.app;
    const pub = await form(s.t.app, '/oauth/token', { grant_type: 'client_credentials' }, basic(publicApp.clientId, secret));
    assert.equal(pub.status, 401);
    assert.equal(pub.json.error, 'invalid_client');

    // Once installed, the token acts as the agent, never as the installer.
    await install(s);
    const ok = await clientCredentials(s, secret);
    assert.equal(ok.status, 200);
    const cred = one<{ user_id: number }>(s.t.db, "SELECT user_id FROM credentials WHERE kind = 'oat' ORDER BY id DESC LIMIT 1")!;
    assert.notEqual(cred.user_id, s.user.id);
    assert.equal(one<{ kind: string }>(s.t.db, 'SELECT kind FROM users WHERE id = ?', cred.user_id)?.kind, 'agent');
    // A secret from a workspace admin's session only, and a fresh one.
    const viaToken = bearer(s, ok.json.access_token);
    assert.equal((await viaToken.post(`/workspaces/${s.workspace.id}/apps/${s.appId}/secret`)).status, 403);
  } finally {
    s.t.cleanup();
  }
});

test('revoking the install, pausing the agent or removing it from the workspace stops client credentials and its tokens', async () => {
  const s = await setup();
  try {
    const secret = await secretFor(s);
    const { agent } = await install(s);
    const token = (await clientCredentials(s, secret)).json.access_token as string;
    const probe = () => bearer(s, token).get(`/channels/${s.deploys.id}/threads`).then((r) => r.status);
    assert.equal(await probe(), 200);

    // Paused: the token is refused and no new one is issued.
    assert.equal((await s.admin.patch(`/agents/${agent.user_id}`, { status: 'paused' })).status, 200);
    assert.equal(await probe(), 403);
    const paused = await clientCredentials(s, secret);
    assert.equal(paused.json.error, 'invalid_grant');
    assert.equal((await s.admin.patch(`/agents/${agent.user_id}`, { status: 'active' })).status, 200);
    assert.equal(await probe(), 200);

    // Disconnected from Connected apps: the grant and its tokens end.
    const grantId = (await s.admin.get('/me/apps')).json.data[0].id;
    assert.equal((await s.admin.del(`/me/apps/${grantId}`)).status, 200);
    assert.equal(await probe(), 401);
    assert.equal((await clientCredentials(s, secret)).json.error, 'unauthorized_client');

    // Installed again, then the agent is removed from the workspace: same outcome.
    await install(s);
    const again = (await clientCredentials(s, secret)).json.access_token as string;
    assert.equal((await s.admin.del(`/workspaces/${s.workspace.id}/users/${agent.user_id}`)).status, 200);
    assert.equal(await bearer(s, again).get(`/channels/${s.deploys.id}/threads`).then((r) => r.status), 401);
    assert.equal((await clientCredentials(s, secret)).json.error, 'unauthorized_client');
  } finally {
    s.t.cleanup();
  }
});

test('an app secret needs a workspace admin and is replaced, not added, when issued again', async () => {
  const s = await setup();
  try {
    const member = await inviteUser(s.t as any, s.admin, s.workspace.id, 'member@example.com');
    assert.equal((await member.client.post(`/workspaces/${s.workspace.id}/apps/${s.appId}/secret`)).status, 403);
    assert.equal((await s.admin.post(`/workspaces/${s.workspace.id}/apps/9999/secret`)).status, 404);
    const first = await secretFor(s);
    const second = await secretFor(s);
    assert.notEqual(first, second);
    await install(s);
    assert.equal((await clientCredentials(s, first)).status, 401, 'the replaced secret stops working');
    assert.equal((await clientCredentials(s, second)).status, 200);
    const list = await s.admin.get(`/workspaces/${s.workspace.id}/apps`);
    assert.equal(list.json.data[0].hasSecret, true);
  } finally {
    s.t.cleanup();
  }
});

test('a public client (auth method none) can\'t use the client credentials grant, even once installed as an agent', async () => {
  const s = await setup();
  try {
    await install(s);
    const app = one<{ secret_hash: string | null }>(s.t.db, 'SELECT secret_hash FROM oauth_clients WHERE client_id = ?', s.clientId)!;
    assert.equal(app.secret_hash, null, 'the app never got a secret, so it is a public client');
    for (const res of [
      await form(s.t.app, '/oauth/token', { grant_type: 'client_credentials', client_id: s.clientId }),
      await form(s.t.app, '/oauth/token', { grant_type: 'client_credentials' }, basic(s.clientId, '')),
      await form(s.t.app, '/oauth/token', { grant_type: 'client_credentials', client_id: s.clientId, client_secret: 'hdk_ocs_guess' }),
    ]) {
      assert.equal(res.status, 401, JSON.stringify(res.json));
      assert.equal(res.json.error, 'invalid_client');
    }
    assert.equal(one<{ n: number }>(s.t.db, "SELECT count(*) AS n FROM credentials WHERE kind = 'oat' AND grant_id IS NOT NULL AND family_id IS NULL")!.n, 0,
      'no client-credentials token was issued');
  } finally {
    s.t.cleanup();
  }
});

test('an app installed as an agent in two workspaces gets one agent in each; neither install touches the other', async () => {
  const s = await setup();
  try {
    const clientId = 'https://mcp.example/client.json';
    configureOAuth(s.t.db, { fetchDocument: async () => ({ client_id: clientId, client_name: 'MCP Bot', redirect_uris: [REDIRECT] }) });
    const side = (await s.admin.post('/workspaces', { name: 'Side' })).json.workspace;
    const sideChannel = (await s.admin.post(`/workspaces/${side.id}/channels`, { name: 'Side ops' })).json.channel;
    const bob = await inviteUser(s.t as any, s.admin, side.id, 'bob@example.com', 'ADMIN');
    const installIn = async (as: Setup['admin'], workspaceId: number, channelId: number) => {
      const { params, verifier } = authorizeParams({ ...s, clientId });
      const res = await decide({ ...s, workspace: { ...s.workspace, id: workspaceId } }, as, params, { channelIds: [channelId] });
      assert.equal(res.status, 200, JSON.stringify(res.json));
      const code = new URL(res.json.redirectTo).searchParams.get('code')!;
      const tokens = await form(s.t.app, '/oauth/token', { grant_type: 'authorization_code', code, code_verifier: verifier, client_id: clientId, redirect_uri: REDIRECT });
      assert.equal(tokens.status, 200, JSON.stringify(tokens.json));
      return tokens.json.access_token as string;
    };
    const agents = () => all<{ user_id: number; workspace_id: number; owner_id: number }>(s.t.db, 'SELECT user_id, workspace_id, owner_id FROM agents WHERE client_id IS NOT NULL ORDER BY user_id');

    const acmeToken = await installIn(s.admin, s.workspace.id, s.deploys.id);
    const [acmeAgent] = agents();
    assert.equal(acmeAgent!.owner_id, s.user.id);
    const sideToken = await installIn(bob.client, side.id, sideChannel.id);
    const after = agents();
    assert.equal(after.length, 2, 'a second workspace gets its own agent');
    assert.deepEqual({ ...after[0] }, { ...acmeAgent }, 'the first agent keeps its workspace and owner');
    assert.equal(after[1]!.workspace_id, side.id);
    assert.equal(after[1]!.owner_id, bob.user.id);
    assert.equal((await bearer(s, acmeToken).get(`/channels/${s.deploys.id}/threads`)).status, 200, 'the first install is still live');
    assert.equal((await bearer(s, sideToken).get(`/channels/${sideChannel.id}/threads`)).status, 200);
    assert.equal((await bearer(s, sideToken).get(`/channels/${s.deploys.id}/threads`)).status, 404, "the second install can't reach the first workspace");

    // Installing again in the first workspace reuses that workspace's agent only.
    await installIn(s.admin, s.workspace.id, s.deploys.id);
    assert.deepEqual(agents().map((a) => a.user_id), after.map((a) => a.user_id));
    assert.equal((await bearer(s, sideToken).get(`/channels/${sideChannel.id}/threads`)).status, 200, 'reinstalling elsewhere leaves this install alone');
    assert.equal((await bearer(s, acmeToken).get(`/channels/${s.deploys.id}/threads`)).status, 401, 'the reinstall ended the same-workspace install');
  } finally {
    s.t.cleanup();
  }
});
