import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeApiApp } from '../api/testkit.ts';
import { DEFAULT_SCOPES, parseScopes } from '../auth/oauth.ts';
import { createAgentRecord } from '../services/agents.ts';
import { inviteUser, setupAdmin } from '../testing.ts';

// Colleagues' emails: sessions and personal tokens see them, an OAuth app only
// with users:email, an agent key never.

type App = { request(input: string, init?: RequestInit): Response | Promise<Response> };
const MODERN = '2026-07-28';

async function setup() {
  const t = makeApiApp();
  const { admin, user, workspace } = await setupAdmin(t as any);
  const ws = workspace.id as number;
  // An admin, who sees every email in the team, so only the credential decides here.
  const bo = await inviteUser(t as any, admin, ws, 'bo@example.com', 'ADMIN');
  const list = async (token: string) => {
    const res = await (t.app as App).request(`/api/v1/workspaces/${ws}/users`, { headers: { authorization: 'Bearer ' + token } });
    assert.equal(res.status, 200);
    return ((await res.json()) as any).data as { id: number; email?: string }[];
  };
  const emailsOf = (rows: { id: number; email?: string }[], self: number) => rows.filter((u) => u.id !== self && u.email).map((u) => u.email).sort();
  return { t, admin, ada: user.id as number, bo: bo.user.id as number, ws, list, emailsOf };
}

const socket = () => {
  const msgs: any[] = [];
  const fake = { readyState: 1, OPEN: 1, bufferedAmount: 0, send: (p: string) => msgs.push(JSON.parse(p)), close() {}, terminate() {}, on() {}, ping() {} };
  return { msgs, conn: { ws: fake, userId: null, credential: null, alive: true } as any };
};

test('the people list shows emails to sessions and personal tokens, to apps only with users:email, and never to agents', async () => {
  const s = await setup();
  try {
    const both = ['admin@example.com', 'bo@example.com'];
    const session = (await s.admin.get(`/workspaces/${s.ws}/users`)).json.users as { id: number; email?: string }[];
    assert.deepEqual(s.emailsOf(session, -1), both, 'control: the session sees every email');
    const pat = s.t.mint(s.bo, { kind: 'pat', scopes: ['users:read'], resources: ['api'] });
    assert.deepEqual(s.emailsOf(await s.list(pat), -1), both);

    const app = s.t.mint(s.bo, { kind: 'oat', scopes: [...DEFAULT_SCOPES], resources: ['api'] });
    const appRows = await s.list(app);
    assert.equal(appRows.length, 2);
    assert.deepEqual(s.emailsOf(appRows, -1), ['bo@example.com'], 'an app with the default scopes sees only its own person');
    const withEmail = s.t.mint(s.bo, { kind: 'oat', scopes: ['users:read', 'users:email'], resources: ['api'] });
    assert.deepEqual(s.emailsOf(await s.list(withEmail), -1), both);

    const agent = createAgentRecord(s.t.db, { workspaceId: s.ws, ownerId: s.ada, name: 'Bot', visibility: 'member' } as any);
    const key = s.t.mint(agent, { kind: 'agk', workspaceId: s.ws, scopes: ['users:read', 'users:email'], resources: ['api'] });
    const agentRows = await s.list(key);
    assert.ok(agentRows.length >= 3);
    assert.deepEqual(s.emailsOf(agentRows, agent), [], 'an agent key sees no email, users:email or not');
  } finally {
    s.t.cleanup();
  }
});

test('list_users over MCP gives an agent no emails', async () => {
  const s = await setup();
  try {
    const agent = createAgentRecord(s.t.db, { workspaceId: s.ws, ownerId: s.ada, name: 'Bot', visibility: 'member' } as any);
    const key = s.t.mint(agent, { kind: 'agk', workspaceId: s.ws, scopes: ['users:read'], resources: ['mcp'] });
    const meta = { 'io.modelcontextprotocol/protocolVersion': MODERN, 'io.modelcontextprotocol/clientInfo': { name: 't', version: '1' }, 'io.modelcontextprotocol/clientCapabilities': {} };
    const res = await (s.t.app as App).request('/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': MODERN, 'mcp-method': 'tools/call', 'mcp-name': 'list_users', authorization: 'Bearer ' + key },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_users', arguments: { workspaceId: s.ws }, _meta: meta } }),
    });
    const text = await res.text();
    const data = (res.headers.get('content-type') ?? '').includes('text/event-stream') ? text.split('\n').filter((l) => l.startsWith('data:')).at(-1)!.slice(5) : text;
    const rows = JSON.parse(data).result.structuredContent.data as { id: number; email?: string }[];
    assert.ok(rows.some((u) => u.id === s.bo), 'control: the list came back');
    assert.deepEqual(s.emailsOf(rows, agent), []);
  } finally {
    s.t.cleanup();
  }
});

test('live user events carry the email only to credentials that may see it', async () => {
  const s = await setup();
  try {
    const sock = (token: string) => {
      const x = socket();
      s.t.deps.hub.onMessage(x.conn, { type: 'auth', token });
      assert.ok(x.conn.userId, 'the socket signed in');
      return x;
    };
    const read = ['users:read', 'events:read', 'workspace:read'];
    const pat = sock(s.t.mint(s.bo, { kind: 'pat', scopes: read, resources: ['api'] }));
    const app = sock(s.t.mint(s.bo, { kind: 'oat', scopes: read, resources: ['api'] }));
    const appWithEmail = sock(s.t.mint(s.bo, { kind: 'oat', scopes: [...read, 'users:email'], resources: ['api'] }));
    const agent = createAgentRecord(s.t.db, { workspaceId: s.ws, ownerId: s.ada, name: 'Bot', visibility: 'member' } as any);
    const agentSock = sock(s.t.mint(agent, { kind: 'agk', workspaceId: s.ws, scopes: read, resources: ['api'] }));

    await s.admin.patch('/me', { name: 'Ada A.' });
    await inviteUser(s.t as any, s.admin, s.ws, 'cy@example.com');
    await new Promise((r) => setTimeout(r, 50));
    const updated = (msgs: any[]) => msgs.find((m) => m.type === 'user.updated' && m.data.id === s.ada);
    const joined = (msgs: any[]) => msgs.find((m) => m.type === 'workspace.users_updated' && m.data.user);

    assert.equal(updated(pat.msgs)?.data.email, 'admin@example.com', 'control: a personal token gets the email');
    assert.equal(updated(appWithEmail.msgs)?.data.email, 'admin@example.com');
    assert.equal(updated(app.msgs)?.data.name, 'Ada A.', 'the app still gets the change');
    assert.equal(updated(app.msgs)?.data.email, undefined);

    assert.equal(joined(pat.msgs)?.data.user.email, 'cy@example.com', 'control: a personal token gets the new member with email');
    assert.equal(joined(app.msgs)?.data.user.email, undefined);
    assert.equal(joined(agentSock.msgs)?.data.user.name, 'cy', 'the agent still hears who joined');
    assert.equal(joined(agentSock.msgs)?.data.user.email, undefined);
  } finally {
    s.t.cleanup();
  }
});

test('users:email is an OAuth scope an app has to ask for', () => {
  assert.ok(!(DEFAULT_SCOPES as readonly string[]).includes('users:email'));
  assert.deepEqual(parseScopes('users:read users:email'), ['users:read', 'users:email']);
});
