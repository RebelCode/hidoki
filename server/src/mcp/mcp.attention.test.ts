import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeApiApp } from '../api/testkit.ts';
import { now, one, run, type DB } from '../db/db.ts';
import { mention, newThread } from '../routes/threads.testkit.ts';
import { inviteUser, makeTestApp, setupAdmin } from '../testing.ts';
import { seed, v3 } from '../compat/twist.testkit.ts';

// "What needs my attention, or was reported recently?" across threads and DMs, read or unread:
// the job an agent does over MCP once the team reads its comms through Hidoki.

type App = { request(input: string, init?: RequestInit): Response | Promise<Response> };

const MODERN = '2026-07-28';
const META = {
  'io.modelcontextprotocol/protocolVersion': MODERN,
  'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1' },
  'io.modelcontextprotocol/clientCapabilities': {},
};

async function call(app: App, token: string, name: string, args: Record<string, unknown>) {
  const headers: Record<string, string> = {
    'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': MODERN, 'mcp-method': 'tools/call',
    'mcp-name': name, authorization: `Bearer ${token}`,
  };
  const res = await app.request('/mcp', { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args, _meta: META } }) });
  const text = await res.text();
  const data = (res.headers.get('content-type') ?? '').includes('text/event-stream')
    ? text.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).filter(Boolean).at(-1)!
    : text;
  const body = JSON.parse(data);
  assert.equal(body.error, undefined, `${name}: ${JSON.stringify(body.error)}`);
  assert.equal(body.result.isError, undefined, `${name}: ${JSON.stringify(body.result.structuredContent)}`);
  return body.result as { content: any[]; structuredContent: any };
}

const PERSON = ['workspace:read', 'users:read', 'channels:read', 'threads:read', 'messages:read', 'inbox:read', 'files:read', 'search:read'];
const DAY = 86_400;
// A 1x1 transparent PNG.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

const ids = <T extends { id: number }>(rows: T[]) => rows.map((r) => r.id).sort((a, b) => a - b);

// Ada reads everything; Bo reports bugs in a channel thread and in a DM (with a screenshot); Cy sent
// a DM a month ago. Old items are backdated thirty days.
async function setup() {
  const t = makeApiApp();
  const { admin, user, workspace } = await setupAdmin(t as any);
  const ws = workspace.id as number;
  const ada = user.id as number;
  const bo = await inviteUser(t as any, admin, ws, 'bo@example.com');
  const cy = await inviteUser(t as any, admin, ws, 'cy@example.com');
  const main = (await admin.post(`/workspaces/${ws}/channels`, { name: 'Main', userIds: [bo.user.id, cy.user.id] })).json.channel.id as number;
  const db = t.db as DB;
  const old = now() - 30 * DAY;

  const oldThread = await newThread(bo.client, main, { title: 'Old idea', content: 'Something from last month' });
  await admin.post(`/threads/${oldThread.id}/comments`, { content: 'noted' });
  run(db, 'UPDATE threads SET posted_at = ?, last_updated_at = ? WHERE id = ?', old, old, oldThread.id);
  run(db, 'UPDATE comments SET posted_at = ? WHERE thread_id = ?', old, oldThread.id);

  const bugThread = await newThread(bo.client, main, { title: 'Login is broken', content: `${mention('Ada Admin', ada)} login fails on Safari` });
  await admin.post(`/threads/${bugThread.id}/comments`, { content: 'Looking' });

  const form = new FormData();
  form.append('workspaceId', String(ws));
  form.append('file', new Blob([PNG], { type: 'image/png' }), 'crash.png');
  const up = await bo.client.req('POST', '/files', form);
  assert.equal(up.status, 201, JSON.stringify(up.json));
  const dm = (await bo.client.post(`/workspaces/${ws}/conversations`, { userIds: [ada] })).json.conversation.id as number;
  await bo.client.post(`/conversations/${dm}/messages`, { content: 'Hi Ada, quick thing' });
  run(db, 'UPDATE conversation_messages SET posted_at = ? WHERE conversation_id = ?', old, dm);
  await bo.client.post(`/conversations/${dm}/messages`, {
    content: `${mention('Ada Admin', ada)} bug report: export crashes on large feeds`, attachments: [{ fileId: up.json.fileId }],
  });

  const oldDm = (await cy.client.post(`/workspaces/${ws}/conversations`, { userIds: [ada] })).json.conversation.id as number;
  await cy.client.post(`/conversations/${oldDm}/messages`, { content: `${mention('Ada Admin', ada)} feature request: dark mode` });
  run(db, 'UPDATE conversation_messages SET posted_at = ? WHERE conversation_id = ?', old, oldDm);
  run(db, 'UPDATE conversations SET last_active_at = ? WHERE id = ?', old, oldDm);
  run(db, "UPDATE mentions SET created_at = ? WHERE target_type = 'message' AND target_id IN (SELECT id FROM conversation_messages WHERE conversation_id = ?)", old, oldDm);

  // Ada has read all of it: nothing is unread, which is where Twist's inbox goes blind.
  for (const id of [oldThread.id, bugThread.id]) await admin.post(`/threads/${id}/read`, {});
  for (const id of [dm, oldDm]) await admin.post(`/conversations/${id}/read`, {});
  const token = t.mint(ada, { kind: 'pat', scopes: PERSON, resources: ['mcp'] });
  return { t, app: t.app as App, db, ws, ada, bo: bo.user.id as number, cy: cy.user.id as number, main, oldThread: oldThread.id, bugThread: bugThread.id, dm, oldDm, fileId: up.json.fileId as string, old, token, boClient: bo.client };
}

test('list_inbox returns read threads and DMs with unread flags, activity, participants and snippets, filtered by date', async () => {
  const s = await setup();
  try {
    const week = new Date((now() - 7 * DAY) * 1000).toISOString();
    const recent = (await call(s.app, s.token, 'list_inbox', { workspaceId: s.ws, since: week })).structuredContent;
    assert.deepEqual(ids(recent.threads.data), [s.bugThread], 'the read bug thread, not last month\'s');
    assert.deepEqual(ids(recent.conversations.data), [s.dm], 'the read DM, not last month\'s');
    const thread = recent.threads.data[0];
    assert.equal(thread.unread, false);
    assert.equal(typeof thread.lastUpdatedAt, 'number');
    assert.ok(thread.participants.includes(s.bo));
    assert.equal(thread.snippet, 'Looking');
    const conv = recent.conversations.data[0];
    assert.equal(conv.unread, false);
    assert.ok(conv.lastActiveAt >= now() - 60);
    assert.deepEqual([...conv.userIds].sort(), [s.ada, s.bo].sort());
    assert.match(conv.snippet, /export crashes/);
    assert.equal(recent.people[String(s.bo)], 'bo', 'participants come with names');
    const mentioned = recent.mentions.data.map((m: any) => m.targetType).sort();
    assert.deepEqual(mentioned, ['message', 'thread'], 'mentions in the thread and the DM, not last month\'s');

    const everything = (await call(s.app, s.token, 'list_inbox', { workspaceId: s.ws })).structuredContent;
    assert.deepEqual(ids(everything.threads.data), [s.bugThread], 'only the bug thread reached the inbox');
    assert.deepEqual(ids(everything.conversations.data), [s.dm, s.oldDm].sort((a, b) => a - b));
    assert.equal(everything.mentions.data.length, 3);

    const before = (await call(s.app, s.token, 'list_inbox', { workspaceId: s.ws, until: now() - 7 * DAY, scope: 'channels' })).structuredContent;
    assert.deepEqual(ids(before.threads.data), [s.oldThread]);
    assert.deepEqual(ids(before.conversations.data), [s.oldDm]);
    assert.equal(before.mentions.data.length, 1);

    const unread = (await call(s.app, s.token, 'list_inbox', { workspaceId: s.ws, unreadOnly: true, scope: 'channels' })).structuredContent;
    assert.equal(unread.threads.data.length + unread.conversations.data.length, 0, 'unreadOnly is there when you want it');
  } finally {
    s.t.cleanup();
  }
});

test('scope channels lists a report posted in a channel that never reached the inbox', async () => {
  const s = await setup();
  try {
    const quiet = (await newThread(s.boClient, s.main, { title: 'Feed import fails', content: 'Seeing a 500 on import' })).id;
    const inbox = (await call(s.app, s.token, 'list_inbox', { workspaceId: s.ws })).structuredContent;
    assert.ok(!ids(inbox.threads.data).includes(quiet), 'not addressed to Ada, so not in her inbox');
    const wide = (await call(s.app, s.token, 'list_inbox', { workspaceId: s.ws, scope: 'channels', since: now() - DAY })).structuredContent;
    assert.deepEqual(ids(wide.threads.data), [s.bugThread, quiet].sort((a, b) => a - b));
    assert.equal(wide.threads.data.find((t: any) => t.id === quiet).unread, true);
  } finally {
    s.t.cleanup();
  }
});

test('an archived DM with recent activity still shows when done items are asked for', async () => {
  const s = await setup();
  try {
    await call(s.app, s.token, 'list_inbox', { workspaceId: s.ws });
    run(s.db, 'UPDATE conversation_users SET archived = 1 WHERE conversation_id = ? AND user_id = ?', s.dm, s.ada);
    const active = (await call(s.app, s.token, 'list_inbox', { workspaceId: s.ws })).structuredContent;
    assert.ok(!ids(active.conversations.data).includes(s.dm));
    const all = (await call(s.app, s.token, 'list_inbox', { workspaceId: s.ws, includeDone: true })).structuredContent;
    assert.ok(ids(all.conversations.data).includes(s.dm));
  } finally {
    s.t.cleanup();
  }
});

test('mentions work with and without a date range, on REST and MCP', async () => {
  const s = await setup();
  try {
    const api = s.t.mint(s.ada, { kind: 'pat', scopes: PERSON, resources: ['api'] });
    const get = async (qs: string) => {
      const r = await s.t.client().req('GET', `/workspaces/${s.ws}/mentions${qs}`, undefined, { authorization: `Bearer ${api}` });
      assert.equal(r.status, 200, JSON.stringify(r.json));
      return r.json.data as any[];
    };
    assert.equal((await get('')).length, 3);
    assert.equal((await get(`?since=${now() - 7 * DAY}`)).length, 2);
    assert.equal((await get(`?since=${new Date((now() - 7 * DAY) * 1000).toISOString().slice(0, 10)}`)).length, 2, 'an ISO date works too');
    assert.equal((await get(`?until=${now() - 7 * DAY}`)).length, 1);
    const bad = await s.t.client().req('GET', `/workspaces/${s.ws}/mentions?since=yesterday-ish`, undefined, { authorization: `Bearer ${api}` });
    assert.equal(bad.status, 422, JSON.stringify(bad.json));
  } finally {
    s.t.cleanup();
  }
});

test('list_conversations filters by date and read_conversation loads messages since a date', async () => {
  const s = await setup();
  try {
    const listed = (await call(s.app, s.token, 'list_conversations', { workspaceId: s.ws, since: now() - 7 * DAY })).structuredContent;
    assert.deepEqual(ids(listed.data), [s.dm]);
    const whole = (await call(s.app, s.token, 'read_conversation', { conversationId: s.dm, format: 'json' })).structuredContent;
    assert.equal(whole.posts.length, 2);
    const since = (await call(s.app, s.token, 'read_conversation', { conversationId: s.dm, format: 'json', since: now() - 7 * DAY })).structuredContent;
    assert.deepEqual(since.posts.map((p: any) => p.text.includes('export crashes')), [true]);
    const thread = (await call(s.app, s.token, 'read_thread', { threadId: s.oldThread, format: 'json', since: now() - 7 * DAY })).structuredContent;
    assert.equal(thread.posts.filter((p: any) => p.kind === 'post').length, 0, 'nothing in last month\'s thread since last week');
  } finally {
    s.t.cleanup();
  }
});

test('search finds DM messages', async () => {
  const s = await setup();
  try {
    const found = (await call(s.app, s.token, 'search', { workspaceId: s.ws, q: 'export crashes' })).structuredContent;
    assert.deepEqual(found.data.map((r: any) => [r.kind, r.conversationId]), [['message', s.dm]]);
    const old = (await call(s.app, s.token, 'search', { workspaceId: s.ws, q: 'dark mode', after: now() - 7 * DAY })).structuredContent;
    assert.equal(old.data.length, 0, 'the date range applies to DMs');
  } finally {
    s.t.cleanup();
  }
});

test('an image in a DM comes back as a link an agent can open with read_file', async () => {
  const s = await setup();
  try {
    const md = (await call(s.app, s.token, 'read_conversation', { conversationId: s.dm })).structuredContent.markdown as string;
    const link = /\[crash\.png\]\((https?:[^)]+)\)/.exec(md)?.[1];
    assert.ok(link, `an absolute link in: ${md}`);
    for (const args of [{ url: link }, { fileId: s.fileId }]) {
      const r = await call(s.app, s.token, 'read_file', args);
      const image = r.content.find((c) => c.type === 'image');
      assert.ok(image, JSON.stringify(r.content));
      assert.equal(image.mimeType, 'image/png');
      assert.deepEqual(Buffer.from(image.data, 'base64'), PNG);
      assert.equal(r.structuredContent.fileName, 'crash.png');
    }
  } finally {
    s.t.cleanup();
  }
});

test('read_file refuses a file the caller cannot read', async () => {
  const s = await setup();
  try {
    const other = s.t.mint(s.cy, { kind: 'pat', scopes: PERSON, resources: ['mcp'] });
    const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': MODERN, 'mcp-method': 'tools/call', 'mcp-name': 'read_file', authorization: `Bearer ${other}` };
    const res = await s.app.request('/mcp', { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'read_file', arguments: { fileId: s.fileId }, _meta: META } }) });
    const text = await res.text();
    const body = JSON.parse(text.includes('data:') ? text.split('\n').filter((l) => l.startsWith('data:')).at(-1)!.slice(5) : text);
    assert.equal(body.result.isError, true);
    assert.equal(body.result.structuredContent.status, 404);
  } finally {
    s.t.cleanup();
  }
});

test('Twist compat: conversations/get and inbox/get include read items and take a date range; mention search takes dates', async () => {
  const t = makeTestApp({ twistCompat: true });
  try {
    const s = await seed(t);
    const thread = (await s.bobClient.post(`/channels/${s.channel.id}/threads`, { title: 'Bug', content: `${mention('Ada Admin', s.ada)} it broke` })).json.thread.id as number;
    const dm = (await s.bobClient.post(`/workspaces/${s.ws}/conversations`, { userIds: [s.ada] })).json.conversation.id as number;
    await s.bobClient.post(`/conversations/${dm}/messages`, { content: 'export crashes' });
    await s.admin.post(`/threads/${thread}/read`, {});
    await s.admin.post(`/conversations/${dm}/read`, {});
    const p = { token: s.adminToken };
    const convs = await v3(t, 'GET', `conversations/get?workspace_id=${s.ws}`, p);
    assert.equal(convs.status, 200, JSON.stringify(convs.json));
    assert.deepEqual(convs.json.map((c: any) => c.id), [dm], 'a read DM is listed');
    const later = await v3(t, 'GET', `conversations/get?workspace_id=${s.ws}&newer_than_ts=${now() + 60}`, p);
    assert.deepEqual(later.json, [], 'newer_than_ts filters');
    const inbox = await v3(t, 'GET', `inbox/get?workspace_id=${s.ws}`, p);
    assert.deepEqual(inbox.json.map((x: any) => x.id), [thread], 'a read thread is in the inbox');
    const mentions = await v3(t, 'GET', `search?workspace_id=${s.ws}&mention_self=true`, p);
    assert.equal(mentions.status, 200, JSON.stringify(mentions.json));
    assert.equal(mentions.json.items.length, 1);
    const none = await v3(t, 'GET', `search?workspace_id=${s.ws}&mention_self=true&date_from=${now() + 3600}`, p);
    assert.equal(none.status, 200, JSON.stringify(none.json));
    assert.equal(none.json.items.length, 0, 'date_from applies to mentions');
  } finally {
    t.cleanup();
  }
});
