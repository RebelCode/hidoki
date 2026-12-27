import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { makeApiApp } from '../api/testkit.ts';
import { CURRENT_VERSION, VERSION_HEADER } from '../api/versions.ts';
import { all, one, run } from '../db/db.ts';
import { fakeModel, integrationWorld, PAGE_ID } from '../integrations/integrations.testkit.ts';
import { settleInboxModel } from '../services/inbox-model.ts';
import { inviteUser, makeTestApp, setupAdmin } from '../testing.ts';
import { say, tools, use, world as aiWorld } from './butler.testkit.ts';
import { capture, newThread } from './threads.testkit.ts';

// The workspace's AI switch. A fake model counts what would have left the server: with the switch off
// that is always nothing, whichever feature asks.

const META = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1' },
  'io.modelcontextprotocol/clientCapabilities': {},
};

async function mcp(app: { request(input: string, init?: RequestInit): Response | Promise<Response> }, token: string, name: string, args: Record<string, unknown>) {
  const res = await app.request('/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2026-07-28',
      'mcp-method': 'tools/call', 'mcp-name': name, authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args, _meta: META } }),
  });
  const text = await res.text();
  const data = text.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).filter(Boolean);
  return JSON.parse(data.length ? data.at(-1)! : text).result as { isError?: boolean; structuredContent: any };
}

type World = { admin: { req(method: string, url: string, body?: unknown): Promise<{ status: number; json: any }> }; ws: number };
const setAi = async (s: World, on: boolean) => {
  const res = await s.admin.req('PATCH', `/workspaces/${s.ws}`, { aiEnabled: on });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.equal(res.json.workspace.aiEnabled, on);
};
// These routes answer with a problem body; older ones wrap the code in an error envelope.
const errorOf = (json: any): { code: string; message: string } => json.error ?? { code: json.code, message: json.detail };
const asksCounted = (db: Parameters<typeof one>[0]) => one<{ n: number }>(db, 'SELECT coalesce(sum(asks), 0) AS n FROM butler_ask_counts')!.n;

test('a new workspace has AI off, whoever makes it and whatever the server has set up', async () => {
  const t = makeTestApp({ anthropicApiKey: 'test-key' });
  try {
    const { admin, workspace } = await setupAdmin(t, { ai: false });
    assert.equal((await admin.get(`/workspaces/${workspace.id}`)).json.workspace.aiEnabled, false);
    const second = (await admin.post('/workspaces', { name: 'Second' })).json.workspace;
    assert.equal(second.aiEnabled, false);
    assert.deepEqual((await admin.get('/auth/me')).json.workspaces.map((w: any) => w.aiEnabled), [false, false]);
  } finally {
    t.cleanup();
  }
});

test('with AI off every AI call is refused with ai_off, sends nothing and costs nothing; on, the same calls go through', async () => {
  const s = await aiWorld();
  try {
    s.model([say('Fine.')]);
    const plan = (await import('../butler/plans.ts')).signPlan(s.t.db, { userId: s.bobId, workspaceId: s.ws, steps: [{ action: { tool: 'mark_thread_read', args: { threadId: s.thread.id } }, description: 'x' }] });
    const calls: [string, () => ReturnType<typeof s.bob.post>][] = [
      ['ask', () => s.ask(s.bob, 'mark everything read')],
      ['summary', () => s.bob.post(`/threads/${s.thread.id}/summary`)],
      ['polish', () => s.bob.post(`/workspaces/${s.ws}/polish`, { text: 'please make this shorter' })],
      ['suggest from a thread', () => s.bob.post('/follow-up-suggestions', { threadId: s.thread.id })],
      ['suggest from a conversation', () => s.bob.post('/follow-up-suggestions', { conversationId: s.dm })],
    ];
    await setAi(s, false);
    for (const [name, call] of [...calls, ['run a plan', () => s.execute(s.bob, plan.token)] as (typeof calls)[number]]) {
      const res = await call();
      assert.equal(res.status, 403, name);
      assert.equal(errorOf(res.json).code, 'ai_off', name);
      assert.match(errorOf(res.json).message, /AI is off for this workspace/, name);
    }
    assert.equal(s.seen.length, 0, 'nothing reached the model');
    assert.equal(asksCounted(s.t.db), 0, "and nobody's daily asks were spent");

    const v1 = await s.bob.req('POST', `/workspaces/${s.ws}/polish`, { text: 'x' }, { [VERSION_HEADER]: CURRENT_VERSION });
    assert.equal(v1.status, 403);
    assert.equal(v1.json.code, 'ai_off', 'versioned clients get the same code in a problem body');
    assert.equal(v1.json.retryable, false);

    await setAi(s, true);
    for (const [name, call] of calls) {
      const before: number = s.seen.length;
      assert.notEqual((await call()).status, 403, name);
      assert.equal(s.seen.length, before + 1, `control: ${name} reaches the model with AI on`);
    }
  } finally {
    s.t.cleanup();
  }
});

test('closing with a summary still closes the thread, over REST and MCP, and says AI is off', async () => {
  const s = await aiWorld();
  try {
    s.model([say('They picked Friday.')]);
    await setAi(s, false);
    const rest = await s.bob.post(`/threads/${s.thread.id}/close`, { summarize: true });
    assert.equal(rest.status, 200);
    assert.deepEqual(rest.json.summary, { posted: false, reason: 'ai-off' });

    const token = s.t.mint(s.adminId, { kind: 'pat', scopes: ['threads:read', 'threads:write', 'inbox:read'], resources: ['mcp'] });
    const other = await newThread(s.admin, s.random, { title: 'Release date' });
    const summary = await mcp(s.t.app, token, 'summarize_thread', { threadId: other.id });
    assert.equal(summary.isError, true);
    assert.equal(summary.structuredContent.code, 'ai_off');
    const closed = await mcp(s.t.app, token, 'close_thread', { threadId: other.id, summarize: true });
    assert.equal(closed.structuredContent.closed, true);
    assert.deepEqual(closed.structuredContent.summary, { posted: false, reason: 'ai-off' });
    assert.equal(all(s.t.db, 'SELECT 1 FROM comments WHERE summary = 1').length, 0);
    assert.equal(s.seen.length, 0);

    await setAi(s, true);
    const third = await newThread(s.admin, s.random, { title: 'Venue' });
    assert.deepEqual((await mcp(s.t.app, token, 'close_thread', { threadId: third.id, summarize: true })).structuredContent.summary, { posted: true }, 'control');
    assert.equal(s.seen.length, 1);
  } finally {
    s.t.cleanup();
  }
});

test('with AI off, GitHub drafts and Notion notes are the text as written, and nothing goes to the model', async () => {
  const w = await integrationWorld({ anthropicApiKey: 'test-key' });
  try {
    const seen = fakeModel(w.t.deps, [say('unused')]);
    assert.equal((await w.connect('github')).status, 200);
    assert.equal((await w.connect('notion')).status, 200);
    assert.equal((await w.admin.put(`/channels/${w.dev}/notion-destination`, { kind: 'page', id: PAGE_ID })).status, 200);
    await setAi(w, false);
    const draft = () => w.bob.post(`/threads/${w.thread.id}/github-issues/draft`, { commentId: w.comment.id });
    const off = await draft();
    assert.equal(off.status, 200, JSON.stringify(off.json));
    assert.equal(off.json.drafted, 'text');
    assert.match(off.json.body, /CSP error/);
    const closed = await w.bob.post(`/threads/${w.thread.id}/close`, { saveToNotion: true });
    assert.equal(closed.json.notion.saved, true, JSON.stringify(closed.json.notion));
    assert.equal(w.fake.pages.length, 1);
    assert.equal(seen.length, 0);

    await setAi(w, true);
    await draft();
    assert.equal(seen.length, 1, 'control: with AI on the draft asks the model');
  } finally {
    w.t.cleanup();
  }
});

async function inboxWorld() {
  const s = await aiWorld();
  const items = async () => {
    const res = await s.bob.get(`/workspaces/${s.ws}/inbox`);
    assert.equal(res.status, 200);
    await settleInboxModel(s.t.deps);
    return Object.fromEntries(res.json.threads.map((x: any) => [x.id, x.triage])) as Record<number, any>;
  };
  const note = await newThread(s.admin, s.random, { title: 'Lunch menu', content: 'Tacos', notifyAudience: 'channel' });
  s.model([(req) => {
    const ids = [...JSON.stringify(req.messages).matchAll(/Thread (\d+) in/g)].map((m) => Number(m[1]));
    return tools(use('sort_threads', { items: ids.map((id) => ({ id, bucket: 'low', reason: 'routine' })) }));
  }]);
  return { s, items, note };
}

test('with AI off, loading the inbox sends nothing and earlier AI sorting no longer orders it', async () => {
  const { s, items, note } = await inboxWorld();
  try {
    await setAi(s, false);
    const plain = (await items())[note.id];
    assert.equal(plain.source, 'rules');
    assert.equal(s.seen.length, 0, 'no excerpt left the server');

    await setAi(s, true);
    await items();
    assert.equal(s.seen.length, 1, 'control: with AI on the inbox is sorted');
    const sorted = (await items())[note.id];
    assert.equal(sorted.source, 'model');
    assert.notEqual(sorted.bucket, plain.bucket);

    await setAi(s, false);
    assert.deepEqual((await items())[note.id], plain, 'off again: back to the order without AI');
    const one_ = await s.bob.get(`/threads/${note.id}?include=triage`);
    assert.equal((one_.json.thread ?? one_.json).triage.source, 'rules');
    await newThread(s.admin, s.random, { title: 'Another', notifyAudience: 'channel' });
    await items();
    assert.equal(s.seen.length, 1, 'and new threads are not sent');
  } finally {
    s.t.cleanup();
  }
});

test('turning AI off takes effect on work already running, before its next request', async () => {
  const s = await aiWorld();
  const off = () => run(s.t.db, 'UPDATE workspaces SET ai_enabled = 0 WHERE id = ?', s.ws);
  try {
    s.model([() => {
      off();
      return s.lookups();
    }, say('Never asked')]);
    const res = await s.ask(s.bob, 'what is in random?');
    assert.equal(res.status, 403);
    assert.equal(errorOf(res.json).code, 'ai_off');
    assert.equal(s.seen.length, 1, 'the second round was never sent');

    run(s.t.db, 'UPDATE workspaces SET ai_enabled = 1 WHERE id = ?', s.ws);
    s.seen.length = 0;
    for (let i = 0; i < 25; i++) await newThread(s.admin, s.random, { title: `Note ${i}`, notifyAudience: 'channel' });
    s.model([() => {
      off();
      return tools(use('sort_threads', { items: [] }));
    }]);
    await s.bob.get(`/workspaces/${s.ws}/inbox`);
    await settleInboxModel(s.t.deps);
    assert.equal(s.seen.length, 1, 'one batch of the two went out');
  } finally {
    s.t.cleanup();
  }
});

test('the switch covers its own workspace only', async () => {
  const s = await aiWorld();
  try {
    s.model([say('Hello.')]);
    const other = (await s.admin.post('/workspaces', { name: 'Side' })).json.workspace.id as number;
    run(s.t.db, 'UPDATE workspaces SET ai_enabled = 0 WHERE id = ?', other);
    assert.equal((await s.ask(s.admin, 'hi', other)).status, 403);
    assert.equal(s.seen.length, 0);
    assert.equal((await s.ask(s.admin, 'hi')).status, 200);
  } finally {
    s.t.cleanup();
  }
});

test('only an admin turns AI on, the audit log records it, and everyone in the workspace is told', async () => {
  const t = makeApiApp({ anthropicApiKey: 'test-key' });
  try {
    const { admin, user, workspace } = await setupAdmin(t as any, { ai: false });
    const ws = workspace.id as number;
    const bob = await inviteUser(t as any, admin, ws, 'bob@example.com');
    const guest = await inviteUser(t as any, admin, ws, 'guest@example.com', 'GUEST');
    const enabled = () => one<{ v: number }>(t.db, 'SELECT ai_enabled AS v FROM workspaces WHERE id = ?', ws)!.v;
    for (const c of [bob.client, guest.client]) {
      assert.equal((await c.patch(`/workspaces/${ws}`, { aiEnabled: true })).status, 403);
      assert.equal((await c.get(`/workspaces/${ws}/ai`)).status, 403);
    }
    const narrow = t.client();
    narrow.bearer = t.mint(user.id, { kind: 'pat', scopes: ['workspace:read', 'inbox:write', 'threads:write'] });
    assert.equal((await narrow.patch(`/workspaces/${ws}`, { aiEnabled: true })).status, 403, "an admin's narrow token can't either");
    assert.equal((await admin.patch(`/workspaces/${ws}`, { aiEnabled: 'yes' })).status, 400);
    assert.equal(enabled(), 0);

    const events = capture(t as any);
    const on = await admin.patch(`/workspaces/${ws}`, { aiEnabled: true });
    assert.equal(on.status, 200, JSON.stringify(on.json));
    assert.equal(enabled(), 1);
    const told = events.sent.filter((e) => e.event.type === 'workspace.updated');
    assert.ok(told.some((e) => e.userIds.includes(bob.user.id) && (e.event.data as any).aiEnabled === true));
    const rows = all<{ detail: string; user_id: number }>(t.db, "SELECT * FROM audit_log WHERE operation_id = 'updateWorkspace' ORDER BY id DESC LIMIT 1");
    assert.match(JSON.stringify(rows), /aiEnabled/);
    const log = await admin.get(`/workspaces/${ws}/audit`);
    assert.equal(log.status, 200);
    const entry = log.json.data.find((e: any) => e.operationId === 'updateWorkspace');
    assert.deepEqual(entry.changedFields.map((f: any) => f.field), ['aiEnabled']);
    assert.equal(entry.actor.userId, user.id);
    assert.equal(entry.detail.aiEnabled, true, 'the admin reads which way it went');
    assert.equal(entry.detail.provider.host, 'api.anthropic.com', 'and which provider was agreed to');
    assert.equal((await admin.patch(`/workspaces/${ws}`, { aiEnabled: false })).status, 200);
    const off = (await admin.get(`/workspaces/${ws}/audit`)).json.data.find((e: any) => e.operationId === 'updateWorkspace');
    assert.deepEqual(off.detail, { aiEnabled: false });
  } finally {
    t.cleanup();
  }
});

test('an admin sees which provider gets the requests, and never a key, path or login', async () => {
  const cases: [Record<string, unknown>, unknown][] = [
    [{ anthropicApiKey: 'test-key', butlerModel: 'some-model' }, { kind: 'anthropic', host: 'api.anthropic.com', model: 'some-model' }],
    [{ butlerBaseUrl: 'https://user:hunter2@llm.example.com:8443/v1', butlerApiKey: 'local-key', butlerModel: 'qwen3:30b' }, { kind: 'openai-compatible', host: 'llm.example.com:8443', model: 'qwen3:30b' }],
    [{}, null],
  ];
  for (const [config, provider] of cases) {
    const t = makeTestApp(config);
    try {
      const { admin, workspace } = await setupAdmin(t, { ai: false });
      const res = await admin.get(`/workspaces/${workspace.id}/ai`);
      assert.equal(res.status, 200, JSON.stringify(res.json));
      assert.deepEqual(res.json, { object: 'workspace_ai', enabled: false, provider });
      const on = await admin.patch(`/workspaces/${workspace.id}`, { aiEnabled: true });
      if (provider) assert.equal(on.status, 200);
      else {
        assert.equal(on.status, 409, 'nothing to agree to while the server has no model');
        assert.equal(on.json.error.code, 'ai_not_set_up');
        assert.equal((await admin.patch(`/workspaces/${workspace.id}`, { aiEnabled: false })).status, 200, 'off always works');
      }
    } finally {
      t.cleanup();
    }
  }
});

test("the server's model has one way out: nothing builds a provider or reads it past the switch", () => {
  const src = path.resolve(import.meta.dirname, '..');
  const files = readdirSync(src, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts') && !/\.(test|testkit)\.ts$/.test(f));
  assert.ok(files.length > 100, `only ${files.length} files read`);
  const using = (re: RegExp) => files.filter((f) => re.test(readFileSync(path.join(src, f), 'utf8'))).sort();
  assert.deepEqual(using(/\b(providerFor|anthropicProvider|openaiProvider)\(/), ['butler/model.ts', 'routes/butler.ts']);
  const butler = readFileSync(path.join(src, 'routes/butler.ts'), 'utf8');
  assert.equal(butler.match(/\bgated\(/g)?.length, 1);
  assert.doesNotMatch(butler, /\bmodel\.send\(/, 'the bare model is never called');
});
