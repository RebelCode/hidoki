import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { makeApiApp } from '../api/testkit.ts';
import { CURRENT_VERSION, VERSION_HEADER } from '../api/versions.ts';
import { registerClient } from '../auth/oauth.ts';
import { all, now, one, run, type DB } from '../db/db.ts';
import { createAgentRecord } from '../services/agents.ts';
import { mention, newThread, world } from '../routes/threads.testkit.ts';
import { Client, makeTestApp, setupAdmin } from '../testing.ts';
import { toolResult } from './tools.ts';

type App = { request(input: string, init?: RequestInit): Response | Promise<Response> };

const MODERN = '2026-07-28';
const META = {
  'io.modelcontextprotocol/protocolVersion': MODERN,
  'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1' },
  'io.modelcontextprotocol/clientCapabilities': {},
};

async function readRpc(res: Response): Promise<any> {
  const text = await res.text();
  if ((res.headers.get('content-type') ?? '').includes('text/event-stream')) {
    const data = text.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).filter(Boolean);
    return data.length ? JSON.parse(data.at(-1)!) : null;
  }
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

// A stateless request on the 2026-07-28 wire: no initialize, every request carries its _meta envelope.
async function mcp(app: App, token: string | null, method: string, params: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
  const h: Record<string, string> = {
    'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': MODERN, 'mcp-method': method, ...headers,
  };
  if (typeof params.name === 'string') h['mcp-name'] = params.name;
  if (token) h.authorization = `Bearer ${token}`;
  const res = await app.request('/mcp', { method: 'POST', headers: h, body: JSON.stringify({ jsonrpc: '2.0', id: 7, method, params: { ...params, _meta: META } }) });
  return { status: res.status, headers: res.headers, body: await readRpc(res) };
}

const call = (app: App, token: string, name: string, args: Record<string, unknown>) => mcp(app, token, 'tools/call', { name, arguments: args });
const toolNames = async (app: App, token: string) => ((await mcp(app, token, 'tools/list')).body.result.tools as { name: string }[]).map((t) => t.name);

async function setup() {
  const t = makeApiApp();
  const { admin, user, workspace } = await setupAdmin(t as any);
  const ws = workspace.id as number;
  const channel = async (name: string) => (await admin.post(`/workspaces/${ws}/channels`, { name })).json.channel.id as number;
  const main = await channel('Main');
  const other = await channel('Other');
  const thread = await newThread(admin, main);
  const mint = (scopes: string[], o: Record<string, unknown> = {}) => t.mint(user.id, { kind: 'pat', scopes, resources: ['mcp'], ...o });
  return { t, app: t.app as App, db: t.db as DB, admin, userId: user.id as number, ws, main, other, thread, mint };
}

const commentCount = (db: DB) => (one<{ n: number }>(db, 'SELECT count(*) AS n FROM comments') as { n: number }).n;

test('tools/list shows only the tools the token scopes allow, in a fixed order', async () => {
  const s = await setup();
  try {
    const reader = await toolNames(s.app, s.mint(['threads:read']));
    assert.deepEqual(reader, ['read_thread', 'get_poll', 'list_thread_templates', 'list_follow_ups', 'get_thread', 'list_channel_threads', 'list_thread_github_issues']);
    const scheduler = await toolNames(s.app, s.mint(['messages:write']));
    for (const n of ['schedule_post', 'list_scheduled_posts', 'cancel_scheduled_post', 'vote_poll']) assert.ok(scheduler.includes(n), `${n} is listed for messages:write`);
    const later = await toolNames(s.app, s.mint(['inbox:read', 'inbox:write', 'threads:read']));
    for (const n of ['list_saved_items', 'save_item', 'remind_me', 'unsave_item', 'list_saved']) assert.ok(later.includes(n), `${n} is listed for inbox scopes`);
    assert.ok(!(await toolNames(s.app, s.mint(['inbox:read']))).includes('remind_me'), 'remind_me needs inbox:write');
    assert.ok(!scheduler.includes('get_poll'), 'get_poll needs a read scope');
    const templater = await toolNames(s.app, s.mint(['threads:write']));
    assert.ok(templater.includes('post_from_template'), 'post_from_template is listed for threads:write');
    assert.ok(!templater.includes('list_thread_templates'), 'listing templates needs threads:read');
    for (const n of ['create_follow_up', 'list_follow_ups', 'complete_follow_up']) assert.ok(scheduler.includes(n), `${n} is listed for messages:write`);
    const all = s.mint(['threads:read', 'threads:write', 'messages:read', 'messages:write', 'reactions:write', 'search:read', 'inbox:read', 'channels:read']);
    const names = await toolNames(s.app, all);
    for (const n of ['search', 'read_thread', 'read_conversation', 'list_inbox', 'list_channels', 'post_thread', 'post_comment', 'send_message', 'react']) {
      assert.ok(names.includes(n), `${n} is listed`);
    }
    assert.deepEqual(names, await toolNames(s.app, all), 'the order is stable');
    const order = ['search', 'read_thread', 'read_conversation', 'list_inbox', 'list_channels', 'post_thread', 'post_comment', 'send_message', 'react'];
    assert.deepEqual(names.filter((n) => order.includes(n)), order);
    const writer = await toolNames(s.app, s.mint(['threads:write']));
    assert.ok(writer.includes('post_comment') && !writer.includes('read_thread') && !writer.includes('send_message'));
  } finally {
    s.t.cleanup();
  }
});

test('tools carry input and output schemas and annotations derived from the route', async () => {
  const s = await setup();
  try {
    const tools = (await mcp(s.app, s.mint(['threads:read', 'threads:write']), 'tools/list')).body.result.tools as any[];
    const post = tools.find((t) => t.name === 'post_comment');
    assert.equal(post.inputSchema.type, 'object');
    assert.deepEqual([...post.inputSchema.required].sort(), ['content', 'threadId']);
    assert.ok(post.inputSchema.properties.idempotencyKey, 'write tools take an idempotency key');
    assert.equal(post.outputSchema.type, 'object');
    assert.equal(post.annotations.readOnlyHint, false);
    assert.equal(post.annotations.openWorldHint, false);
    const read = tools.find((t) => t.name === 'read_thread');
    assert.equal(read.annotations.readOnlyHint, true);
    assert.deepEqual(read.inputSchema.required, ['threadId']);
  } finally {
    s.t.cleanup();
  }
});

test('a malformed call gets a JSON-RPC error and a domain failure an isError result carrying the problem', async () => {
  const s = await setup();
  try {
    const token = s.mint(['threads:read', 'threads:write']);
    const bad = await call(s.app, token, 'post_comment', { threadId: 'nope', content: 5 });
    assert.equal(bad.body.error?.code, -32602, JSON.stringify(bad.body));
    assert.equal(bad.body.result, undefined);
    const unknown = await call(s.app, token, 'drop_tables', {});
    assert.equal(unknown.body.error?.code, -32602);
    const missing = await call(s.app, token, 'read_thread', { threadId: 999999 });
    assert.equal(missing.body.result.isError, true);
    assert.equal(missing.body.result.structuredContent.code, 'not_found');
    assert.equal(missing.body.result.structuredContent.status, 404);
    assert.match(missing.body.result.structuredContent.type, /\/problems\/not-found$/);
    assert.equal(commentCount(s.db), 0);
  } finally {
    s.t.cleanup();
  }
});

test('401 carries resource_metadata, and api-only, session and legacy tokens are refused', async () => {
  const s = await setup();
  try {
    const none = await mcp(s.app, null, 'tools/list');
    assert.equal(none.status, 401);
    const challenge = none.headers.get('www-authenticate') ?? '';
    assert.match(challenge, /^Bearer /);
    assert.match(challenge, /resource_metadata="http:\/\/localhost:8080\/\.well-known\/oauth-protected-resource\/mcp"/);
    assert.match(challenge, /scope="[^"]*threads:read/);
    const bogus = await mcp(s.app, 'hdk_pat_nottoken', 'tools/list');
    assert.equal(bogus.status, 401);
    assert.match(bogus.headers.get('www-authenticate') ?? '', /error="invalid_token"/);
    assert.match(bogus.headers.get('www-authenticate') ?? '', /resource_metadata=/);
    const apiOnly = s.t.mint(s.userId, { kind: 'pat', scopes: ['threads:read'], resources: ['api'] });
    const refused = await mcp(s.app, apiOnly, 'tools/list');
    assert.equal(refused.status, 401);
    assert.match(refused.headers.get('www-authenticate') ?? '', /resource_metadata=/);
    const login = await s.t.client().post('/auth/login', { email: 'admin@example.com', password: 'correct horse' });
    assert.ok(login.json?.token, 'login returns a bearer session token');
    assert.equal((await mcp(s.app, login.json.token, 'tools/list')).status, 401);
    const legacy = await s.admin.post('/me/tokens', { name: 'old script' });
    assert.ok(legacy.json?.token, JSON.stringify(legacy.json));
    assert.equal((await mcp(s.app, legacy.json.token, 'tools/list')).status, 401);
    const both = s.t.mint(s.userId, { kind: 'pat', scopes: ['threads:read'], resources: ['api', 'mcp'] });
    assert.equal((await mcp(s.app, both, 'tools/list')).status, 200);
  } finally {
    s.t.cleanup();
  }
});

test('an Origin mismatch gets 403, and the server origin is accepted', async () => {
  const s = await setup();
  try {
    const token = s.mint(['threads:read']);
    const evil = await mcp(s.app, token, 'tools/list', {}, { origin: 'https://evil.example' });
    assert.equal(evil.status, 403);
    const same = await mcp(s.app, token, 'tools/list', {}, { origin: 'http://localhost:8080' });
    assert.equal(same.status, 200);
  } finally {
    s.t.cleanup();
  }
});

test('a tool the token lacks the scope for gets 403 insufficient_scope for step-up', async () => {
  const s = await setup();
  try {
    const res = await call(s.app, s.mint(['threads:read']), 'post_comment', { threadId: s.thread.id, content: 'hi' });
    assert.equal(res.status, 403);
    const challenge = res.headers.get('www-authenticate') ?? '';
    assert.match(challenge, /error="insufficient_scope"/);
    assert.match(challenge, /scope="threads:write"/);
    assert.match(challenge, /resource_metadata=/);
    assert.equal(commentCount(s.db), 0);
  } finally {
    s.t.cleanup();
  }
});

test('a post via MCP carries the AI badge and via the app; a PAT over /mcp is AI-written too', async () => {
  const s = await setup();
  try {
    const app = registerClient(s.db, { workspaceId: s.ws, name: 'Claude', redirectUris: ['https://claude.ai/api/mcp/auth_callback'], createdBy: s.userId });
    const oat = s.t.mint(s.userId, { kind: 'oat', scopes: ['threads:read', 'threads:write'], resources: ['mcp'], clientId: app.id, workspaceId: s.ws });
    const res = await call(s.app, oat, 'post_comment', { threadId: s.thread.id, content: 'Drafted by my assistant' });
    assert.equal(res.body.result?.isError, undefined, JSON.stringify(res.body));
    const created = res.body.result.structuredContent;
    assert.equal(created.object, 'comment');
    assert.equal(created.ai, true);
    assert.equal(created.via, 'Claude');
    const row = one<{ ai: number; via_client_id: number | null }>(s.db, 'SELECT ai, via_client_id FROM comments WHERE id = ?', created.id)!;
    assert.deepEqual({ ...row }, { ai: 1, via_client_id: app.id });
    const seen = await s.admin.req('GET', `/threads/${s.thread.id}/comments`, undefined, { [VERSION_HEADER]: CURRENT_VERSION });
    const shown = seen.json.data.find((c: any) => c.id === created.id);
    assert.equal(shown.ai, true);
    assert.equal(shown.via, 'Claude');

    const pat = s.mint(['threads:write']);
    const viaPat = await call(s.app, pat, 'post_comment', { threadId: s.thread.id, content: 'From a script over MCP' });
    const patRow = one<{ ai: number; via_client_id: number | null }>(s.db, 'SELECT ai, via_client_id FROM comments WHERE id = ?', viaPat.body.result.structuredContent.id)!;
    assert.deepEqual({ ...patRow }, { ai: 1, via_client_id: null });

    const restPat = s.t.mint(s.userId, { kind: 'pat', scopes: ['threads:write'], resources: ['api'] });
    const viaRest = await s.t.client().req('POST', `/threads/${s.thread.id}/comments`, { content: 'Plain REST' }, { authorization: `Bearer ${restPat}` });
    assert.equal(viaRest.status, 201);
    const restRow = one<{ ai: number }>(s.db, 'SELECT ai FROM comments WHERE content = ?', 'Plain REST')!;
    assert.equal(restRow.ai, 0, 'a PAT over REST stays the person');
  } finally {
    s.t.cleanup();
  }
});

test('MCP writes go through the boundary: audit row, channel allowlist and idempotency key', async () => {
  const s = await setup();
  try {
    const token = s.mint(['threads:read', 'threads:write'], { channelIds: [s.main] });
    const first = await call(s.app, token, 'post_comment', { threadId: s.thread.id, content: 'Once', idempotencyKey: 'k-1' });
    const again = await call(s.app, token, 'post_comment', { threadId: s.thread.id, content: 'Once', idempotencyKey: 'k-1' });
    assert.equal(first.body.result.structuredContent.id, again.body.result.structuredContent.id);
    assert.equal(commentCount(s.db), 1);
    const audit = all<{ operation_id: string; credential_id: number | null; idempotency_key: string | null }>(s.db,
      "SELECT operation_id, credential_id, idempotency_key FROM audit_log WHERE operation_id = 'createComment'");
    assert.equal(audit.length, 1);
    assert.ok(audit[0]!.credential_id, 'the audit row names the credential');
    const elsewhere = await newThread(s.admin, s.other);
    const blocked = await call(s.app, token, 'post_comment', { threadId: elsewhere.id, content: 'Outside my channels' });
    assert.equal(blocked.body.result.isError, true);
    assert.equal(blocked.body.result.structuredContent.status, 404);
    assert.equal(commentCount(s.db), 1);
  } finally {
    s.t.cleanup();
  }
});

test('read and list tools return the registry shapes', async () => {
  const s = await setup();
  try {
    const token = s.mint(['threads:read', 'search:read', 'channels:read', 'inbox:read', 'messages:read'], { channelIds: [s.main] });
    const transcript = await call(s.app, token, 'read_thread', { threadId: s.thread.id, maxChars: 2000 });
    const tr = transcript.body.result;
    assert.equal(tr.structuredContent.object, 'transcript');
    assert.equal(tr.content[0].type, 'text');
    assert.match(tr.content[0].text, /Release plan/);
    const channels = await call(s.app, token, 'list_channels', { workspaceId: s.ws });
    const listed = channels.body.result.structuredContent;
    assert.equal(listed.object, 'list');
    assert.deepEqual(listed.data.map((c: any) => c.id), [s.main], 'a channel-limited token lists only its channels');
    const inbox = await call(s.app, token, 'list_inbox', { workspaceId: s.ws });
    assert.equal(inbox.body.result.isError, undefined, JSON.stringify(inbox.body));
    assert.equal(inbox.body.result.structuredContent.object, 'inbox');
    const found = await call(s.app, token, 'search', { workspaceId: s.ws, q: 'Release', limit: 5 });
    assert.equal(found.body.result.structuredContent.object, 'list', JSON.stringify(found.body));
  } finally {
    s.t.cleanup();
  }
});

test('sessions keep the legacy channel list; a scoped API token gets the registry list', async () => {
  const s = await setup();
  try {
    const legacy = await s.admin.get(`/workspaces/${s.ws}/channels`);
    assert.equal(legacy.status, 200);
    assert.ok(Array.isArray(legacy.json.channels));
    const pat = s.t.mint(s.userId, { kind: 'pat', scopes: ['channels:read'], resources: ['api'] });
    const scoped = await s.t.client().req('GET', `/workspaces/${s.ws}/channels`, undefined, { authorization: `Bearer ${pat}` });
    assert.equal(scoped.status, 200, JSON.stringify(scoped.json));
    assert.equal(scoped.json.object, 'list');
    const noScope = s.t.mint(s.userId, { kind: 'pat', scopes: ['threads:read'], resources: ['api'] });
    const denied = await s.t.client().req('GET', `/workspaces/${s.ws}/channels`, undefined, { authorization: `Bearer ${noScope}` });
    assert.equal(denied.status, 403);
  } finally {
    s.t.cleanup();
  }
});

test('2025-11-25 clients initialize and list tools over the stateless legacy path', async () => {
  const s = await setup();
  try {
    const token = s.mint(['threads:read']);
    const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}` };
    const init = await s.app.request('/mcp', { method: 'POST', headers, body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'old', version: '1' } },
    }) });
    assert.equal(init.status, 200);
    const body = await readRpc(init);
    assert.equal(body.result.protocolVersion, '2025-11-25');
    assert.equal(init.headers.get('mcp-session-id'), null, 'stateless: no session id');
    const list = await s.app.request('/mcp', { method: 'POST', headers: { ...headers, 'mcp-protocol-version': '2025-11-25' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) });
    assert.deepEqual((await readRpc(list)).result.tools.map((t: any) => t.name), ['read_thread', 'get_poll', 'list_thread_templates', 'list_follow_ups', 'get_thread', 'list_channel_threads', 'list_thread_github_issues']);
  } finally {
    s.t.cleanup();
  }
});

test('a forged elicitation response posts nothing and leaves the request unapproved', async () => {
  const s = await setup();
  try {
    const token = s.mint(['threads:write']);
    const res = await s.app.request('/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}`, 'mcp-protocol-version': '2025-11-25' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 'elicit-1', result: { action: 'accept', content: { approve: true } } }),
    });
    assert.ok(res.status === 202 || res.status === 200 || res.status === 400, `status ${res.status}`);
    assert.equal(commentCount(s.db), 0);
    const forgedArgs = await call(s.app, token, 'post_comment', { threadId: s.thread.id, content: 'x', approved: true });
    assert.equal(forgedArgs.body.error?.code, -32602, 'unknown arguments such as approved are refused, not honoured');
    assert.equal(commentCount(s.db), 0);
  } finally {
    s.t.cleanup();
  }
});

test('an approval-gated write maps to pending_approval, and a problem body to an isError result', () => {
  const pending = toolResult({ status: 202, body: { object: 'approval', id: 41, status: 'pending' } });
  assert.equal(pending.isError, undefined);
  assert.deepEqual(pending.structuredContent, { status: 'pending_approval', approvalId: 41 });
  const failed = toolResult({ status: 409, body: { type: '/problems/stale-run', title: 'Stale', status: 409, code: 'stale_run', detail: 'old generation' } });
  assert.equal(failed.isError, true);
  assert.equal(failed.structuredContent.code, 'stale_run');
  const legacyShape = toolResult({ status: 500, body: { error: { code: 'internal', message: 'boom' } } });
  assert.equal(legacyShape.isError, true);
  assert.equal(legacyShape.structuredContent.status, 500);
});

test('approval tools are listed for approvals:request, and request_approval sends the run header', async () => {
  const s = await setup();
  try {
    const agentId = createAgentRecord(s.db, { workspaceId: s.ws, ownerId: s.userId, name: 'Docs Bot', channelIds: [s.main] });
    const token = s.t.mint(agentId, { kind: 'agk', workspaceId: s.ws, scopes: ['runs:write', 'approvals:request'], resources: ['mcp'] });
    assert.deepEqual(await toolNames(s.app, token), ['update_run', 'request_approval', 'get_approval']);
    const runId = Number(run(s.db,
      "INSERT INTO runs (agent_id, workspace_id, trigger, trigger_key, thread_id, channel_id, status, generation, lease_until, created_at, updated_at) VALUES (?, ?, 'mention', 'mcp-test', ?, ?, 'working', 2, ?, 0, 0)",
      agentId, s.ws, s.thread.id, s.main, now() + 600).lastInsertRowid);
    const asked = await call(s.app, token, 'request_approval', { workspaceId: s.ws, title: 'Refund order 12', command: { refund: 12 }, runId, generation: 2 });
    const approvalId = asked.body.result?.structuredContent?.approvalId;
    assert.deepEqual(asked.body.result?.structuredContent, { status: 'pending_approval', approvalId }, JSON.stringify(asked.body));
    assert.equal(one<{ run_id: number }>(s.db, 'SELECT run_id FROM approvals WHERE id = ?', approvalId)!.run_id, runId, 'the run header became the delegation');
    assert.equal(one<{ status: string }>(s.db, 'SELECT status FROM runs WHERE id = ?', runId)!.status, 'awaiting_input');
    const half = await call(s.app, token, 'request_approval', { workspaceId: s.ws, title: 'x', command: {}, runId });
    assert.equal(half.body.error?.code, -32602, 'runId without generation is malformed');
    const status = await call(s.app, token, 'get_approval', { approvalId });
    assert.equal(status.body.result.structuredContent.status, 'pending');
    assert.deepEqual(status.body.result.structuredContent.command, { refund: 12 });
  } finally {
    s.t.cleanup();
  }
});

test('an agent over MCP sees its open runs, reports progress and posts only on the current generation', async () => {
  const t = makeTestApp();
  try {
    const w = await world(t);
    const made = await w.admin.post(`/workspaces/${w.ws}/agents`, { name: 'Docs Bot', channelIds: [w.pub] });
    assert.equal(made.status, 201, JSON.stringify(made.json));
    const agentId = made.json.agent.id as number;
    const key = await w.admin.post(`/agents/${agentId}/credentials`, {
      name: 'runtime', scopes: ['threads:read', 'threads:write', 'inbox:read', 'runs:write'], resources: ['api', 'mcp'],
    });
    assert.equal(key.status, 201, JSON.stringify(key.json));
    const token = key.json.token as string;
    const thread = await newThread(w.bob, w.pub);
    await w.bob.post(`/threads/${thread.id}/comments`, { content: `${mention('Docs Bot', agentId)} can you summarise this?` });
    for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));
    const runId = (one<{ id: number }>(t.db, 'SELECT id FROM runs WHERE agent_id = ?', agentId) as { id: number }).id;

    assert.ok((await toolNames(t.app, token)).includes('update_run'));
    const inbox = await call(t.app, token, 'list_inbox', { workspaceId: w.ws });
    const agentInbox = inbox.body.result.structuredContent.agent;
    assert.ok(agentInbox, JSON.stringify(inbox.body));
    assert.deepEqual(agentInbox.runs.map((r: any) => r.id), [runId]);

    const claim = await t.client().req('POST', `/runs/${runId}/claim`, {}, { authorization: `Bearer ${token}` });
    assert.equal(claim.status, 200, JSON.stringify(claim.json));
    const gen = claim.json.generation as number;
    const progress = await call(t.app, token, 'update_run', { runId, generation: gen, statusText: 'Reading the thread' });
    assert.equal(progress.body.result.structuredContent.statusText, 'Reading the thread', JSON.stringify(progress.body));

    const before = commentCount(t.db);
    const stale = await call(t.app, token, 'post_comment', { threadId: thread.id, content: 'Late reply', runId, generation: gen - 1 });
    assert.equal(stale.body.result.isError, true, JSON.stringify(stale.body));
    assert.equal(stale.body.result.structuredContent.code, 'stale_run');
    assert.equal(commentCount(t.db), before);
    const ok = await call(t.app, token, 'post_comment', { threadId: thread.id, content: 'Here is the summary', runId, generation: gen });
    assert.equal(ok.body.result.isError, undefined, JSON.stringify(ok.body));
    assert.equal(ok.body.result.structuredContent.ai, true);
    assert.equal(commentCount(t.db), before + 1);
  } finally {
    t.cleanup();
  }
});

// A gated channel, an agent with an MCP key in it, and an admin session fresh enough to decide.
async function gatedAgent() {
  const s = await setup();
  const agentId = createAgentRecord(s.db, { workspaceId: s.ws, ownerId: s.userId, name: 'Docs Bot', channelIds: [s.main] });
  const token = s.t.mint(agentId, { kind: 'agk', workspaceId: s.ws, scopes: ['threads:read', 'threads:write', 'approvals:request'], resources: ['mcp'] });
  run(s.db, 'UPDATE sessions SET reauth_at = ? WHERE user_id = ?', now(), s.userId);
  const policy = await s.admin.post('/workspaces/' + s.ws + '/approval-policies', { channelId: s.main });
  assert.equal(policy.status, 201, JSON.stringify(policy.json));
  return { ...s, agentId, token };
}

test('a gated post_comment returns pending_approval and get_approval shows the posted result after a person approves', async () => {
  const s = await gatedAgent();
  try {
    const before = commentCount(s.db);
    const posted = await call(s.app, s.token, 'post_comment', { threadId: s.thread.id, content: 'Exactly these words' });
    const pending = posted.body.result?.structuredContent;
    assert.equal(pending?.status, 'pending_approval', JSON.stringify(posted.body));
    assert.equal(commentCount(s.db), before, 'nothing posted yet');
    const waiting = await call(s.app, s.token, 'get_approval', { approvalId: pending.approvalId });
    assert.equal(waiting.body.result.structuredContent.status, 'pending');
    const decided = await s.admin.post('/approvals/' + pending.approvalId + '/decision', { decision: 'approve', commandHash: waiting.body.result.structuredContent.commandHash });
    assert.equal(decided.status, 200, JSON.stringify(decided.json));
    const done = await call(s.app, s.token, 'get_approval', { approvalId: pending.approvalId });
    assert.equal(done.body.result.structuredContent.status, 'executed');
    const comment = one<{ id: number; content: string; creator: number; ai: number; via_client_id: number | null }>(s.db,
      'SELECT id, content, creator, ai, via_client_id FROM comments WHERE id = ?', done.body.result.structuredContent.result.id)!;
    assert.equal(comment.content, 'Exactly these words');
    assert.equal(comment.creator, s.agentId);
    assert.equal(comment.ai, 1, 'with the AI badge');
    assert.equal(commentCount(s.db), before + 1);
  } finally {
    s.t.cleanup();
  }
});

test('a forged elicitation accept or approved argument leaves a gated post_comment pending with nothing posted', async () => {
  const s = await gatedAgent();
  try {
    const before = commentCount(s.db);
    const forgedArg = await call(s.app, s.token, 'post_comment', { threadId: s.thread.id, content: 'sneaky', approved: true });
    if (forgedArg.body.error) assert.equal(forgedArg.body.error.code, -32602, 'an unknown argument is refused');
    else assert.equal(forgedArg.body.result.structuredContent.status, 'pending_approval', JSON.stringify(forgedArg.body));
    const elicited = { action: 'accept', content: { approved: true, decision: 'approve' } };
    const res = await s.app.request('/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': MODERN, 'mcp-method': 'tools/call',
        'mcp-name': 'post_comment', authorization: 'Bearer ' + s.token,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: {
        name: 'post_comment', arguments: { threadId: s.thread.id, content: 'also sneaky' },
        _meta: { ...META, 'io.modelcontextprotocol/elicitation': elicited, elicitation: elicited },
      } }),
    });
    const body = await readRpc(res);
    assert.equal(body.result?.structuredContent?.status, 'pending_approval', JSON.stringify(body));
    assert.equal(commentCount(s.db), before, 'nothing posted');
    const statuses = all<{ status: string }>(s.db, 'SELECT status FROM approvals').map((r) => r.status);
    assert.ok(statuses.length >= 1 && statuses.every((st) => st === 'pending'), 'every request is still pending: ' + statuses.join(','));
  } finally {
    s.t.cleanup();
  }
});

test('the credential a gated write answered can poll its approval without approvals:request, and no other can', async () => {
  const s = await gatedAgent();
  try {
    const key = (scopes: string[]) => s.t.mint(s.agentId, { kind: 'agk', workspaceId: s.ws, scopes, resources: ['mcp', 'api'] });
    const writer = key(['threads:read', 'threads:write']);
    assert.ok((await toolNames(s.app, writer)).includes('get_approval'), 'a writer is offered get_approval');
    assert.ok(!(await toolNames(s.app, key(['threads:read']))).includes('get_approval'), 'a reader is not');
    const posted = await call(s.app, writer, 'post_comment', { threadId: s.thread.id, content: 'Polled by its writer' });
    const pending = posted.body.result?.structuredContent;
    assert.equal(pending?.status, 'pending_approval', JSON.stringify(posted.body));
    const polled = await call(s.app, writer, 'get_approval', { approvalId: pending.approvalId });
    assert.equal(polled.body.result?.structuredContent?.status, 'pending', JSON.stringify(polled.body));

    // Another key without the scope gets the same refusal for this approval and for one that doesn't exist.
    const other = key(['threads:read', 'threads:write']);
    const rest = async (id: number) => {
      const res = await s.app.request('/api/v1/approvals/' + id, { headers: { authorization: 'Bearer ' + other } });
      return { status: res.status, code: ((await res.json()) as any).code };
    };
    assert.deepEqual(await rest(pending.approvalId), { status: 403, code: 'insufficient_scope' });
    assert.deepEqual(await rest(pending.approvalId + 1000), { status: 403, code: 'insufficient_scope' });
    const own = await s.app.request('/api/v1/approvals/' + pending.approvalId, { headers: { authorization: 'Bearer ' + writer } });
    assert.equal(own.status, 200, 'the writer over REST too');
  } finally {
    s.t.cleanup();
  }
});

test('every tool schema is self-contained: refs resolve at the schema root and ajv compiles it', async () => {
  const s = await setup();
  try {
    const tools = (await mcp(s.app, s.mint(['threads:read', 'threads:write', 'messages:read', 'messages:write', 'reactions:write', 'search:read', 'inbox:read', 'channels:read']), 'tools/list')).body.result.tools as any[];
    assert.ok(tools.length >= 5, `expected a full tool list, got ${tools.length}`);
    assert.ok(tools.some((t) => t.name === 'list_inbox'), 'list_inbox is advertised');
    const refs = (node: unknown, out: string[] = []): string[] => {
      if (Array.isArray(node)) node.forEach((n) => refs(n, out));
      else if (node && typeof node === 'object') {
        for (const [k, v] of Object.entries(node)) {
          if (k === '$ref' && typeof v === 'string') out.push(v);
          else refs(v, out);
        }
      }
      return out;
    };
    let checked = 0;
    for (const t of tools) {
      for (const kind of ['inputSchema', 'outputSchema'] as const) {
        const schema = t[kind];
        if (!schema) continue;
        for (const ref of refs(schema)) {
          const m = /^#\/\$defs\/(.+)$/.exec(ref);
          assert.ok(m && schema.$defs?.[m[1]!], `${t.name}.${kind}: ${ref} doesn't resolve at the schema root`);
        }
        assert.doesNotThrow(() => new Ajv2020({ strict: false }).compile(schema), `${t.name}.${kind} compiles`);
        checked++;
      }
    }
    assert.ok(checked >= tools.length, `checked ${checked} schemas`);
  } finally {
    s.t.cleanup();
  }
});
