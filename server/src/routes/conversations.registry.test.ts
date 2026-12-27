import assert from 'node:assert/strict';
import { test } from 'node:test';
import { issueCredential } from '../auth/credentials.ts';
import { registeredRoutes } from '../api/registry.ts';
import { all, one, run } from '../db/db.ts';
import { makeApiApp } from '../api/testkit.ts';
import { postMessage } from '../services/conversations.ts';
import { world } from './threads.testkit.ts';

type T = ReturnType<typeof makeApiApp>;
type W = Awaited<ReturnType<typeof world>>;

const NEW = { 'hidoki-version': '2026-11-24' };

const pat = (t: T, userId: number, scopes: string[], extra: { channelIds?: number[]; workspaceId?: number } = {}) =>
  issueCredential(t.db, { userId, kind: 'pat', scopes, ...extra }).token;

async function call(t: T, method: string, url: string, opts: { bearer?: string; cookie?: string | null; body?: unknown; headers?: Record<string, string> } = {}) {
  const headers: Record<string, string> = { 'x-requested-with': 'hidoki', ...opts.headers };
  if (opts.bearer) headers.authorization = `Bearer ${opts.bearer}`;
  if (opts.cookie) headers.cookie = opts.cookie;
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  const res = await t.app.request(`/api/v1${url}`, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, json, text, headers: res.headers };
}

async function dm(w: W, client: W['bob'], userIds: number[], content = 'hello', title?: string) {
  const res = await client.post(`/workspaces/${w.ws}/conversations`, { userIds, content, ...(title ? { title } : {}) });
  assert.ok(res.status === 200 || res.status === 201, JSON.stringify(res.json));
  return res.json.conversation.id as number;
}

async function pageAll(t: T, url: string, bearer: string, headers: Record<string, string> = {}) {
  const ids: number[] = [];
  let cursor: string | null = null;
  for (let i = 0; i < 50; i++) {
    const sep = url.includes('?') ? '&' : '?';
    const res = await call(t, 'GET', cursor ? `${url}${sep}cursor=${encodeURIComponent(cursor)}` : url, { bearer, headers });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.json.object, 'list');
    ids.push(...res.json.data.map((x: { id: number }) => x.id));
    cursor = res.json.nextCursor;
    if (!cursor) return ids;
  }
  throw new Error('pagination never ended');
}

const P8_OPERATIONS: Record<string, [string, string]> = {
  listConversations: ['GET', '/workspaces/:ws/conversations'],
  createConversation: ['POST', '/workspaces/:ws/conversations'],
  getConversation: ['GET', '/conversations/:id'],
  updateConversation: ['PATCH', '/conversations/:id'],
  addConversationUsers: ['POST', '/conversations/:id/users'],
  removeConversationUser: ['DELETE', '/conversations/:id/users/:uid'],
  archiveConversation: ['POST', '/conversations/:id/archive'],
  unarchiveConversation: ['POST', '/conversations/:id/unarchive'],
  markConversationRead: ['POST', '/conversations/:id/read'],
  markConversationUnread: ['POST', '/conversations/:id/unread'],
  markAllConversationsRead: ['POST', '/workspaces/:ws/conversations/mark-all-read'],
  muteConversation: ['POST', '/conversations/:id/mute'],
  getConversationTranscript: ['GET', '/conversations/:id/transcript'],
  listMessages: ['GET', '/conversations/:id/messages'],
  createMessage: ['POST', '/conversations/:id/messages'],
  updateMessage: ['PATCH', '/messages/:id'],
  deleteMessage: ['DELETE', '/messages/:id'],
  search: ['GET', '/workspaces/:ws/search'],
  listInbox: ['GET', '/workspaces/:ws/inbox'],
  markAllInboxRead: ['POST', '/workspaces/:ws/inbox/mark-all-read'],
  markAllInboxDone: ['POST', '/workspaces/:ws/inbox/mark-all-done'],
  getUnreadCounts: ['GET', '/workspaces/:ws/unread'],
  listStarred: ['GET', '/workspaces/:ws/starred'],
  listMentions: ['GET', '/workspaces/:ws/mentions'],
};

test('conversation, message, search and inbox routes are registry operations with schemas and scopes', () => {
  const t = makeApiApp();
  try {
    const entries = registeredRoutes(t.api);
    const byId = new Map(entries.map((e) => [e.spec.operationId, e]));
    for (const [id, [method, path]] of Object.entries(P8_OPERATIONS)) {
      const e = byId.get(id);
      assert.ok(e, `${id} is not in the registry`);
      assert.deepEqual([e.spec.method, e.spec.path], [method, path], id);
      assert.ok(e.spec.scopes && e.spec.scopes.length > 0, `${id} declares scopes`);
      assert.ok(e.spec.responses && Object.keys(e.spec.responses).length > 0, `${id} declares a response schema`);
      if (path.includes(':')) assert.ok(e.spec.params, `${id} declares its path params`);
      if (['POST', 'PATCH'].includes(method) && !/archive|mark-all/.test(path)) assert.ok(e.spec.body, `${id} declares a body schema`);
    }
    assert.equal(byId.get('search')!.spec.cost, 5, 'search costs 5');
  } finally {
    t.cleanup();
  }
});

test('a scoped PAT gets exactly its scopes on the DM routes', async () => {
  const t = makeApiApp();
  try {
    const w = await world(t as unknown as Parameters<typeof world>[0]);
    const conv = await dm(w, w.admin, [w.ids.bob], 'hi bob');
    const reader = pat(t, w.ids.bob, ['messages:read']);
    const list = await call(t, 'GET', `/workspaces/${w.ws}/conversations`, { bearer: reader });
    assert.equal(list.status, 200, list.text);
    assert.deepEqual(list.json.data.map((c: any) => c.id), [conv]);
    assert.equal(list.json.data[0].object, 'conversation');
    const msgs = await call(t, 'GET', `/conversations/${conv}/messages`, { bearer: reader });
    assert.equal(msgs.status, 200, msgs.text);
    assert.deepEqual(msgs.json.data.map((m: any) => m.content), ['hi bob']);

    const denied = await call(t, 'POST', `/conversations/${conv}/messages`, { bearer: reader, body: { content: 'from a script' } });
    assert.equal(denied.status, 403);
    assert.equal(denied.json.code, 'insufficient_scope');
    assert.match(denied.headers.get('www-authenticate') ?? '', /scope="messages:write"/);
    assert.equal(one<{ n: number }>(t.db, "SELECT count(*) AS n FROM conversation_messages WHERE content = 'from a script'")!.n, 0);

    const writer = pat(t, w.ids.bob, ['messages:read', 'messages:write']);
    const posted = await call(t, 'POST', `/conversations/${conv}/messages`, { bearer: writer, body: { content: 'from a script' } });
    assert.equal(posted.status, 201, posted.text);
    assert.equal(posted.json.message.content, 'from a script');
    assert.equal(posted.json.message.creator, w.ids.bob);
    assert.equal(posted.json.message.object, 'message');

    assert.equal((await call(t, 'POST', `/conversations/${conv}/read`, { bearer: writer, body: {} })).status, 403, 'marking read needs inbox:write');
    const marker = pat(t, w.ids.bob, ['inbox:write']);
    assert.equal((await call(t, 'POST', `/conversations/${conv}/read`, { bearer: marker, body: {} })).status, 200);

    const threadsOnly = pat(t, w.ids.bob, ['threads:read']);
    const r = await call(t, 'GET', `/conversations/${conv}`, { bearer: threadsOnly });
    assert.equal(r.status, 403);
    assert.match(r.headers.get('www-authenticate') ?? '', /scope="messages:read"/);

    const cara = pat(t, w.ids.cara, ['messages:read']);
    assert.equal((await call(t, 'GET', `/conversations/${conv}`, { bearer: cara })).status, 404, 'still invisible to a non-member');
  } finally {
    t.cleanup();
  }
});

test('conversation and message lists use cursors on the new version; legacy shapes stay for legacy tokens and plain sessions', async () => {
  const t = makeApiApp();
  try {
    const w = await world(t as unknown as Parameters<typeof world>[0]);
    const convs = [
      await dm(w, w.bob, [w.ids.admin]),
      await dm(w, w.bob, [w.ids.cara]),
      await dm(w, w.bob, [w.ids.dan]),
      await dm(w, w.bob, [w.ids.admin, w.ids.cara]),
      await dm(w, w.bob, [w.ids.cara, w.ids.dan]),
    ];
    const token = pat(t, w.ids.bob, ['messages:read']);
    const paged = await pageAll(t, `/workspaces/${w.ws}/conversations?limit=2`, token);
    assert.equal(paged.length, 5);
    assert.deepEqual([...paged].sort(), [...convs].sort());
    const legacyList = (await w.bob.get(`/workspaces/${w.ws}/conversations`)).json;
    assert.deepEqual(Object.keys(legacyList), ['conversations'], 'a session without a version header keeps the legacy shape');
    assert.deepEqual(legacyList.conversations.map((c: any) => c.id), paged, 'same order as the legacy list');
    assert.equal(legacyList.conversations[0].object, undefined);

    const over = await call(t, 'GET', `/workspaces/${w.ws}/conversations?limit=201`, { bearer: token });
    assert.equal(over.status, 422);
    assert.equal(over.json.errors[0].pointer, '/limit');
    const first = await call(t, 'GET', `/workspaces/${w.ws}/conversations?limit=2`, { bearer: token });
    const reused = await call(t, 'GET', `/workspaces/${w.ws}/conversations?limit=2&archived=all&cursor=${first.json.nextCursor}`, { bearer: token });
    assert.equal(reused.status, 422, 'a cursor reused with other filters is refused');
    assert.equal((await call(t, 'GET', `/workspaces/${w.ws}/conversations?cursor=nonsense`, { bearer: token })).status, 422);

    const withHeader = await call(t, 'GET', `/workspaces/${w.ws}/conversations?limit=2`, { cookie: w.bob.cookie, headers: NEW });
    assert.equal(withHeader.json.object, 'list', 'a session that asks for the new version gets it');

    const legacy = (await w.bob.post('/me/tokens', { name: 'script' })).json.token as string;
    const viaLegacy = await call(t, 'GET', `/workspaces/${w.ws}/conversations`, { bearer: legacy });
    assert.deepEqual(viaLegacy.json, legacyList);

    for (let i = 0; i < 7; i++) await w.bob.post(`/conversations/${convs[0]}/messages`, { content: `m${i}` });
    const msgIds = await pageAll(t, `/conversations/${convs[0]}/messages?limit=3`, token);
    const all8 = all<{ id: number }>(t.db, 'SELECT id FROM conversation_messages WHERE conversation_id = ? ORDER BY obj_index DESC', convs[0]).map((r) => r.id);
    assert.deepEqual(msgIds, all8, 'newest first, each message once');
    const asc = await pageAll(t, `/conversations/${convs[0]}/messages?limit=3&order=asc`, token);
    assert.deepEqual(asc, [...all8].reverse());
    const after = await call(t, 'GET', `/conversations/${convs[0]}/messages?afterObjIndex=5`, { bearer: token });
    assert.deepEqual(after.json.data.map((m: any) => m.objIndex), [6, 7]);
    const legacyMsgs = (await w.bob.get(`/conversations/${convs[0]}/messages?limit=500`)).json;
    assert.deepEqual(Object.keys(legacyMsgs), ['messages']);
    assert.equal(legacyMsgs.messages.length, 8, 'the legacy limit still clamps instead of refusing');

    const bad = await w.bob.post(`/conversations/${convs[0]}/unread`, { objIndex: -3 });
    assert.equal(bad.status, 400);
    assert.equal(bad.json.error.code, 'validation_error');
    const badNew = await call(t, 'POST', `/conversations/${convs[0]}/unread`, { cookie: w.bob.cookie, headers: NEW, body: { objIndex: -3 } });
    assert.equal(badNew.status, 422);
    assert.equal(badNew.headers.get('content-type'), 'application/problem+json');
  } finally {
    t.cleanup();
  }
});

test('a channel-limited token reaches no conversation', async () => {
  const t = makeApiApp();
  try {
    const w = await world(t as unknown as Parameters<typeof world>[0]);
    const conv = await dm(w, w.admin, [w.ids.bob], 'hi bob');
    const narrow = pat(t, w.ids.bob, ['messages:read', 'messages:write'], { channelIds: [w.pub] });
    assert.equal((await call(t, 'GET', `/conversations/${conv}`, { bearer: narrow })).status, 404);
    assert.equal((await call(t, 'GET', `/conversations/${conv}/messages`, { bearer: narrow })).status, 404);
    assert.equal((await call(t, 'GET', `/conversations/${conv}/transcript`, { bearer: narrow })).status, 404);
    assert.equal((await call(t, 'POST', `/conversations/${conv}/messages`, { bearer: narrow, body: { content: 'x' } })).status, 404);
    const start = await call(t, 'POST', `/workspaces/${w.ws}/conversations`, { bearer: narrow, body: { userIds: [w.ids.cara], content: 'psst' } });
    assert.equal(start.status, 403, 'nor can it start one');
    assert.equal(one<{ n: number }>(t.db, "SELECT count(*) AS n FROM conversation_messages WHERE content = 'psst'")!.n, 0);
    const list = await call(t, 'GET', `/workspaces/${w.ws}/conversations`, { bearer: narrow });
    assert.equal(list.status, 200);
    assert.deepEqual(list.json.data, []);
    const other = (await w.bob.post('/workspaces', { name: 'Side' })).json.workspace.id as number;
    const bound = pat(t, w.ids.bob, ['messages:read'], { workspaceId: other });
    assert.equal((await call(t, 'GET', `/conversations/${conv}`, { bearer: bound })).status, 404, 'a token bound to another workspace');
    assert.equal((await call(t, 'GET', `/workspaces/${w.ws}/conversations`, { bearer: bound })).status, 404);
  } finally {
    t.cleanup();
  }
});

test('DM transcripts honour messages:read, files:read and maxChars', async () => {
  const t = makeApiApp();
  try {
    const w = await world(t as unknown as Parameters<typeof world>[0]);
    const conv = await dm(w, w.admin, [w.ids.bob], 'Kick-off notes');
    await w.bob.post(`/conversations/${conv}/messages`, {
      content: 'Spec attached', attachments: [{ url: 'https://files.example.com/spec.pdf', fileName: 'spec.pdf' }],
    });
    const threadsOnly = pat(t, w.ids.bob, ['threads:read', 'files:read']);
    const refused = await call(t, 'GET', `/conversations/${conv}/transcript`, { bearer: threadsOnly });
    assert.equal(refused.status, 403);
    assert.match(refused.headers.get('www-authenticate') ?? '', /messages:read/);

    const reader = pat(t, w.ids.bob, ['messages:read']);
    const md = await call(t, 'GET', `/conversations/${conv}/transcript`, { bearer: reader });
    assert.equal(md.status, 200, md.text);
    assert.equal(md.json.object, 'transcript');
    assert.equal(md.json.format, 'markdown');
    assert.match(md.json.markdown, /Ada Admin, \d{4}-\d{2}-\d{2} \d{2}:\d{2}/);
    assert.match(md.json.markdown, /Kick-off notes/);
    assert.match(md.json.markdown, /\[attachment\]/);
    assert.ok(!md.json.markdown.includes('files.example.com'), 'no attachment link without files:read');

    const withFiles = pat(t, w.ids.bob, ['messages:read', 'files:read']);
    const linked = await call(t, 'GET', `/conversations/${conv}/transcript`, { bearer: withFiles });
    assert.match(linked.json.markdown, /\[spec\.pdf\]\(https:\/\/files\.example\.com\/spec\.pdf\)/);

    const json = await call(t, 'GET', `/conversations/${conv}/transcript?format=json`, { bearer: reader });
    assert.equal(json.json.format, 'json');
    assert.deepEqual(json.json.posts.map((p: any) => p.text), ['Kick-off notes', 'Spec attached [attachment]']);
    assert.deepEqual(json.json.participants.map((p: any) => [p.id, p.ai]).sort(), [[w.ids.admin, false], [w.ids.bob, false]].sort());

    // Straight through the service: 200 posts would drain the session's posting bucket.
    for (let i = 0; i < 200; i++) postMessage(t.deps, { conversationId: conv, creator: w.ids.admin, content: `Update ${i}: ${'x'.repeat(80)}` });
    const fitted = await call(t, 'GET', `/conversations/${conv}/transcript?maxChars=4000`, { bearer: reader });
    assert.equal(fitted.status, 200);
    assert.ok(fitted.json.markdown.length <= 4000, `${fitted.json.markdown.length} chars`);
    assert.equal(fitted.json.truncated, true);
    assert.match(fitted.json.markdown, /Update 199:/, 'the newest post is kept');
    const since = await call(t, 'GET', `/conversations/${conv}/transcript?format=json&sinceObjIndex=200`, { bearer: reader });
    assert.deepEqual(since.json.posts.map((p: any) => p.objIndex), [201]);
  } finally {
    t.cleanup();
  }
});

test('message writes stamp ai and via from the credential once the columns exist', async () => {
  const t = makeApiApp();
  try {
    const cols = all<{ name: string }>(t.db, 'PRAGMA table_info(conversation_messages)').map((c) => c.name);
    if (!cols.includes('ai')) run(t.db, 'ALTER TABLE conversation_messages ADD COLUMN ai INTEGER NOT NULL DEFAULT 0');
    if (!cols.includes('via_client_id')) run(t.db, 'ALTER TABLE conversation_messages ADD COLUMN via_client_id INTEGER');
    const w = await world(t as unknown as Parameters<typeof world>[0]);
    const conv = await dm(w, w.admin, [w.ids.bob], 'hi');
    const script = pat(t, w.ids.bob, ['messages:write']);
    const app = issueCredential(t.db, { userId: w.ids.bob, kind: 'oat', scopes: ['messages:write'], clientId: 77 }).token;
    const assistant = issueCredential(t.db, { userId: w.ids.bob, kind: 'oat', scopes: ['messages:write', 'runs:write'], clientId: 77 }).token;
    const a = await call(t, 'POST', `/conversations/${conv}/messages`, { bearer: script, body: { content: 'by script' } });
    const b = await call(t, 'POST', `/conversations/${conv}/messages`, { bearer: app, body: { content: 'by app' } });
    assert.equal(a.status, 201, a.text);
    const c = await call(t, 'POST', `/conversations/${conv}/messages`, { bearer: assistant, body: { content: 'by an assistant' } });
    assert.equal(b.status, 201, b.text);
    assert.equal(c.status, 201, c.text);
    const stamp = (id: number) => one<{ ai: number; via_client_id: number | null }>(t.db, 'SELECT ai, via_client_id FROM conversation_messages WHERE id = ?', id);
    assert.deepEqual({ ...stamp(a.json.message.id) }, { ai: 0, via_client_id: null }, 'a PAT over REST is the person');
    assert.deepEqual({ ...stamp(b.json.message.id) }, { ai: 0, via_client_id: 77 }, 'a plain app is named and is no AI');
    assert.deepEqual({ ...stamp(c.json.message.id) }, { ai: 1, via_client_id: 77 }, 'an app that takes runs is AI via that app');
  } finally {
    t.cleanup();
  }
});

test('a session marking 200 conversations read and unread in a minute is not throttled', async () => {
  const t = makeApiApp();
  try {
    const w = await world(t as unknown as Parameters<typeof world>[0]);
    const convs = [await dm(w, w.admin, [w.ids.bob]), await dm(w, w.admin, [w.ids.cara]), await dm(w, w.admin, [w.ids.bob, w.ids.cara])];
    const statuses = new Set<number>();
    for (let i = 0; i < 200; i++) {
      const conv = convs[i % convs.length]!;
      statuses.add((await w.admin.post(`/conversations/${conv}/${i % 2 ? 'unread' : 'read'}`, {})).status);
    }
    statuses.add((await w.admin.post(`/workspaces/${w.ws}/conversations/mark-all-read`, {})).status);
    statuses.add((await w.admin.post(`/workspaces/${w.ws}/inbox/mark-all-read`)).status);
    assert.deepEqual([...statuses], [200], 'read marks never draw on the posting bucket');
    const posted = await w.admin.post(`/conversations/${convs[0]}/messages`, { content: 'still room to post' });
    assert.equal(posted.status, 201);
  } finally {
    t.cleanup();
  }
});

test('a retried message POST with the same Idempotency-Key posts once', async () => {
  const t = makeApiApp();
  try {
    const w = await world(t as unknown as Parameters<typeof world>[0]);
    const conv = await dm(w, w.admin, [w.ids.bob], 'hi');
    const token = pat(t, w.ids.bob, ['messages:write']);
    const send = () => call(t, 'POST', `/conversations/${conv}/messages`, { bearer: token, body: { content: 'once' }, headers: { 'idempotency-key': 'k1' } });
    const first = await send();
    const second = await send();
    assert.equal(first.status, 201);
    assert.equal(second.status, 201);
    assert.equal(second.headers.get('idempotent-replayed'), 'true');
    assert.equal(one<{ n: number }>(t.db, "SELECT count(*) AS n FROM conversation_messages WHERE content = 'once'")!.n, 1);
  } finally {
    t.cleanup();
  }
});

test('listConversations: ?kind= filters, rejects unknown kinds, and binds the cursor to the kind', async () => {
  const t = makeApiApp();
  try {
    const w = await world(t as unknown as Parameters<typeof world>[0]);
    const token = pat(t, w.ids.bob, ['messages:read']);
    const direct = await dm(w, w.bob, [w.ids.cara]);
    const titled = await dm(w, w.bob, [w.ids.cara], 'hi', 'Launch');
    const group = await dm(w, w.bob, [w.ids.cara, w.ids.dan]);
    const base = `/workspaces/${w.ws}/conversations`;

    const groups = await call(t, 'GET', `${base}?kind=group`, { bearer: token, headers: NEW });
    assert.equal(groups.status, 200, groups.text);
    assert.deepEqual(groups.json.data.map((c: { id: number }) => c.id), [group]);
    assert.equal(groups.json.data[0].kind, 'group');
    assert.deepEqual((await pageAll(t, `${base}?kind=self,direct&limit=1`, token, NEW)).sort(), [direct, titled].sort());

    const bad = await call(t, 'GET', `${base}?kind=dm`, { bearer: token, headers: NEW });
    assert.equal(bad.status, 422, 'the usual validation problem on the new version');
    assert.equal(bad.json.errors[0].pointer, '/kind');
    const legacy = await w.bob.get(`${base}?kind=dm`);
    assert.equal(legacy.status, 400, 'legacy gets a plain 400');
    assert.deepEqual((await w.bob.get(`${base}?kind=group`)).json.conversations.map((c: { id: number }) => c.id), [group], 'legacy reads the same parameter');

    const first = await call(t, 'GET', `${base}?kind=direct&limit=1`, { bearer: token, headers: NEW });
    assert.ok(first.json.nextCursor);
    const reused = await call(t, 'GET', `${base}?kind=group&limit=1&cursor=${encodeURIComponent(first.json.nextCursor)}`, { bearer: token, headers: NEW });
    assert.equal(reused.status, 422);
    assert.equal(reused.json.errors[0].code, 'invalid_cursor');
  } finally {
    t.cleanup();
  }
});
