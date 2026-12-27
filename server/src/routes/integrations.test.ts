import assert from 'node:assert/strict';
import { test } from 'node:test';
import { all, one, run } from '../db/db.ts';
import { saveThreadToNotion } from '../integrations/service.ts';
import { postThreadSystemMessage } from '../services/system-messages.ts';
import { IntegrationError } from '../integrations/http.ts';
import { DS_ID, EVIL_ID, GH_TOKEN, integrationWorld, NOTION_TOKEN, PAGE_ID, fakeModel, reply, toolCall } from '../integrations/integrations.testkit.ts';

const tokenless = (value: unknown) => !JSON.stringify(value).includes(GH_TOKEN) && !JSON.stringify(value).includes(NOTION_TOKEN);

async function notionReady(w: Awaited<ReturnType<typeof integrationWorld>>, kind: 'page' | 'data_source' = 'page') {
  assert.equal((await w.connect('notion')).status, 200);
  const set = await w.admin.put(`/channels/${w.dev}/notion-destination`, { kind, id: kind === 'page' ? PAGE_ID : DS_ID });
  assert.equal(set.status, 200, JSON.stringify(set.json));
  return set.json;
}

test('an admin connects and disconnects GitHub; the token is checked, sealed and never shown', async () => {
  const w = await integrationWorld();
  try {
    const res = await w.connect('github');
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.deepEqual({ provider: res.json.provider, connected: res.json.connected, account: res.json.account }, { provider: 'github', connected: true, account: 'acme-bot' });
    assert.ok(tokenless(res.json));
    const stored = one<{ token_enc: string }>(w.t.db, "SELECT token_enc FROM integration_connections WHERE provider = 'github'")!;
    assert.ok(stored.token_enc.startsWith('v2:'), 'sealed with HIDOKI_SECRET_KEY');
    assert.ok(!stored.token_enc.includes(GH_TOKEN));
    // The fake saw the token only as a Bearer header.
    assert.equal(w.fake.calls.at(-1)!.headers.authorization, `Bearer ${GH_TOKEN}`);

    const list = await w.bob.get(`/workspaces/${w.ws}/integrations`);
    assert.equal(list.status, 200);
    assert.deepEqual(list.json.data.map((c: any) => [c.provider, c.connected]), [['github', true], ['notion', false]]);
    assert.ok(tokenless(list.json));
    const audit = all<Record<string, unknown>>(w.t.db, "SELECT * FROM audit_log WHERE operation_id IN ('connectIntegration', 'disconnectIntegration')");
    assert.equal(audit.length, 1);
    assert.ok(tokenless(audit));

    const off = await w.admin.del(`/workspaces/${w.ws}/integrations/github`);
    assert.equal(off.status, 200);
    assert.equal(off.json.connected, false);
    assert.equal(one(w.t.db, 'SELECT 1 FROM integration_connections'), undefined);
  } finally {
    w.t.cleanup();
  }
});

test('a token the provider refuses is not stored, and members and agents cannot connect', async () => {
  const w = await integrationWorld();
  try {
    const bad = await w.connect('github', 'not-the-right-token-at-all-123');
    assert.equal(bad.status, 409);
    assert.equal(bad.json.code, 'integration_token_refused');
    assert.ok(!JSON.stringify(bad.json).includes('not-the-right-token'), 'the token is not echoed in the error');
    assert.equal(one(w.t.db, 'SELECT 1 FROM integration_connections'), undefined);
    const member = await w.bob.put(`/workspaces/${w.ws}/integrations/github`, { token: GH_TOKEN });
    assert.equal(member.status, 403);
    assert.equal(one(w.t.db, 'SELECT 1 FROM integration_connections'), undefined);
    const agentToken = w.t.mint(w.adminId, { kind: 'pat', scopes: ['workspace:read'] });
    const scoped = await w.t.app.request(`/api/v1/workspaces/${w.ws}/integrations/github`, {
      method: 'PUT', headers: { authorization: `Bearer ${agentToken}`, 'content-type': 'application/json' }, body: JSON.stringify({ token: GH_TOKEN }),
    });
    assert.equal(scoped.status, 403, 'a token without apps:admin cannot connect');
  } finally {
    w.t.cleanup();
  }
});

test('without a model the draft is the comment as written; filing posts the issue and a reference in the thread', async () => {
  const w = await integrationWorld();
  try {
    await w.connect('github');
    const repos = await w.bob.get(`/workspaces/${w.ws}/integrations/github/repos`);
    assert.deepEqual(repos.json.data.map((r: any) => r.fullName), ['acme/web', 'acme/api']);
    const draft = await w.bob.post(`/threads/${w.thread.id}/github-issues/draft`, { commentId: w.comment.id });
    assert.equal(draft.status, 200, JSON.stringify(draft.json));
    assert.equal(draft.json.drafted, 'text');
    assert.match(draft.json.title, /^Repro: open \/login/);
    assert.match(draft.json.body, /Console shows a CSP error/);
    assert.match(draft.json.body, new RegExp(`/t/${w.thread.id}`), 'the body links back to the thread');

    const made = await w.bob.post(`/threads/${w.thread.id}/github-issues`, { repo: 'acme/web', title: 'Sign in does nothing on Safari', body: draft.json.body, commentId: w.comment.id });
    assert.equal(made.status, 201, JSON.stringify(made.json));
    assert.deepEqual({ repo: made.json.repo, number: made.json.number, state: made.json.state }, { repo: 'acme/web', number: 42, state: 'open' });
    assert.equal(made.json.url, 'https://github.com/acme/web/issues/42');
    const post = w.fake.calls.find((c) => c.method === 'POST' && c.pathname === '/repos/acme/web/issues')!;
    assert.deepEqual((post.body as any).title, 'Sign in does nothing on Safari');
    const sys = one<{ system_message: string }>(w.t.db, "SELECT system_message FROM comments WHERE thread_id = ? AND json_extract(system_message, '$.type') = 'GITHUB_ISSUE'", w.thread.id)!;
    const msg = JSON.parse(sys.system_message);
    assert.deepEqual([msg.repo, msg.number, msg.url, msg.linkId], ['acme/web', 42, 'https://github.com/acme/web/issues/42', made.json.id]);
    const transcript = await w.bob.get(`/threads/${w.thread.id}/transcript`);
    assert.match(transcript.json.markdown, /created GitHub issue acme\/web#42/);
    assert.equal(all(w.t.db, "SELECT 1 FROM audit_log WHERE operation_id = 'createThreadGithubIssue'").length, 1);
  } finally {
    w.t.cleanup();
  }
});

test('a repository the token cannot reach is refused before anything is filed', async () => {
  const w = await integrationWorld();
  try {
    await w.connect('github');
    const res = await w.bob.post(`/threads/${w.thread.id}/github-issues`, { repo: 'evil/exfil', title: 'x', body: 'y' });
    assert.equal(res.status, 400);
    assert.equal(res.json.code, 'integration_refused');
    assert.ok(!w.fake.calls.some((c) => c.method === 'POST'), 'no issue was posted anywhere');
    const malformed = await w.bob.post(`/threads/${w.thread.id}/github-issues`, { repo: '../../user', title: 'x' });
    assert.equal(malformed.status, 422);
  } finally {
    w.t.cleanup();
  }
});

test('the issue state is refreshed from GitHub once it is more than a minute old', async () => {
  const w = await integrationWorld();
  try {
    await w.connect('github');
    const made = (await w.bob.post(`/threads/${w.thread.id}/github-issues`, { repo: 'acme/api', title: 'Fix it' })).json;
    let list = await w.bob.get(`/threads/${w.thread.id}/github-issues`);
    assert.equal(list.json.data[0].state, 'open');
    const gets = () => w.fake.calls.filter((c) => c.method === 'GET' && c.pathname.startsWith('/repos/')).length;
    assert.equal(gets(), 0, 'a fresh link is not re-read');
    w.fake.issues.set(`acme/api#${made.number}`, { state: 'closed', title: 'Fix it' });
    run(w.t.db, 'UPDATE github_issue_links SET checked_at = checked_at - 120');
    list = await w.bob.get(`/threads/${w.thread.id}/github-issues`);
    assert.equal(list.json.data[0].state, 'closed');
    assert.equal(list.json.data[0].stateReason, 'completed');
    assert.equal(gets(), 1);
    // A failure keeps the last known state.
    w.fake.down = true;
    run(w.t.db, 'UPDATE github_issue_links SET checked_at = checked_at - 120');
    list = await w.bob.get(`/threads/${w.thread.id}/github-issues`);
    assert.equal(list.status, 200);
    assert.equal(list.json.data[0].state, 'closed');
  } finally {
    w.t.cleanup();
  }
});

test('a missing connection or destination answers with what to fix, and calls nothing', async () => {
  const w = await integrationWorld();
  try {
    const issue = await w.bob.post(`/threads/${w.thread.id}/github-issues`, { repo: 'acme/web', title: 'x' });
    assert.equal(issue.status, 409);
    assert.equal(issue.json.code, 'integration_not_connected');
    const repos = await w.bob.get(`/workspaces/${w.ws}/integrations/github/repos`);
    assert.equal(repos.json.code, 'integration_not_connected');
    const notion = await w.bob.post(`/threads/${w.thread.id}/notion`);
    assert.equal(notion.status, 409);
    assert.equal(notion.json.code, 'integration_not_configured');
    await w.connect('notion');
    const still = await w.bob.post(`/threads/${w.thread.id}/notion`);
    assert.equal(still.json.code, 'integration_not_configured');
    assert.match(still.json.detail, /admin can pick one/);
    assert.ok(!w.fake.calls.some((c) => c.method === 'POST' && c.pathname === '/v1/pages'));
  } finally {
    w.t.cleanup();
  }
});

test('Save to Notion writes summary, decisions and follow-ups under the page set for the channel', async () => {
  const w = await integrationWorld({ anthropicApiKey: 'test-key' });
  try {
    const search = await (async () => {
      await w.connect('notion');
      return w.admin.get(`/workspaces/${w.ws}/integrations/notion/destinations`);
    })();
    assert.deepEqual(search.json.data.map((d: any) => [d.kind, d.title]), [['page', 'Meeting notes'], ['data_source', 'Decisions log']]);
    const dest = await notionReady(w);
    assert.deepEqual([dest.kind, dest.id, dest.title], ['page', PAGE_ID, 'Meeting notes']);
    const seen = fakeModel(w.t.deps, [toolCall('write_notes', {
      title: 'Safari login fix', summary: 'Login fails on Safari because of a CSP error.\n\nThe team will relax the policy for the auth iframe.',
      decisions: ['Relax the CSP for the auth iframe'], followUps: [{ task: 'Ship the CSP change', owner: 'bob' }, { task: 'Add a Safari test', owner: null }],
    })]);
    const saved = await w.bob.post(`/threads/${w.thread.id}/notion`);
    assert.equal(saved.status, 201, JSON.stringify(saved.json));
    assert.deepEqual([saved.json.title, saved.json.drafted, saved.json.url], ['Safari login fix', 'model', 'https://www.notion.so/Notes-1']);
    const page = w.fake.pages[0]!;
    assert.deepEqual(page.parent, { type: 'page_id', page_id: PAGE_ID });
    assert.equal(page.properties.title.title[0].text.content, 'Safari login fix');
    const text = (b: any) => b[b.type].rich_text.map((r: any) => r.text.content).join('');
    const kinds = page.children.map((b: any) => [b.type, text(b)]);
    assert.deepEqual(kinds.slice(0, 7), [
      ['heading_2', 'Summary'], ['paragraph', 'Login fails on Safari because of a CSP error.'], ['paragraph', 'The team will relax the policy for the auth iframe.'],
      ['heading_2', 'Decisions'], ['bulleted_list_item', 'Relax the CSP for the auth iframe'],
      ['heading_2', 'Follow-ups'], ['to_do', 'Ship the CSP change (bob)'],
    ]);
    const back = page.children.find((b: any) => b.type === 'paragraph' && text(b).startsWith('From Hidoki'));
    assert.match(back.paragraph.rich_text[1].text.link.url, new RegExp(`/w/${w.ws}/ch/${w.dev}/t/${w.thread.id}$`));
    // The model got the thread only inside a data block.
    const asked = seen[0]!.messages[0]!.content as string;
    assert.match(asked, /<data-[0-9a-f]+>[\s\S]*Console shows a CSP error[\s\S]*<\/data-[0-9a-f]+>/);
    assert.equal(one<{ n: number }>(w.t.db, 'SELECT count(*) AS n FROM thread_notion_pages WHERE thread_id = ?', w.thread.id)!.n, 1);
    const sys = one(w.t.db, "SELECT 1 FROM comments WHERE thread_id = ? AND json_extract(system_message, '$.type') = 'NOTION_SAVED'", w.thread.id);
    assert.ok(sys, 'the thread says where the notes went');
  } finally {
    w.t.cleanup();
  }
});

test('into a database the notes become a row titled through its title column; without a model the page carries the conversation', async () => {
  const w = await integrationWorld();
  try {
    await notionReady(w, 'data_source');
    const saved = await w.bob.post(`/threads/${w.thread.id}/notion`);
    assert.equal(saved.status, 201, JSON.stringify(saved.json));
    assert.equal(saved.json.drafted, 'text');
    const page = w.fake.pages[0]!;
    assert.deepEqual(page.parent, { type: 'data_source_id', data_source_id: DS_ID });
    assert.equal(page.properties.Topic.title[0].text.content, 'Login breaks on Safari');
    const words = JSON.stringify(page.children);
    assert.match(words, /Conversation/);
    assert.match(words, /Console shows a CSP error/);
  } finally {
    w.t.cleanup();
  }
});

test('the close flow can call saveThreadToNotion directly, and it re-checks who can see the thread', async () => {
  const w = await integrationWorld();
  try {
    await notionReady(w);
    const saved = await saveThreadToNotion(w.t.deps, { threadId: w.thread.id, actor: { id: w.bobId, name: 'bob' }, credential: null, announce: false });
    assert.equal(saved.url, 'https://www.notion.so/Notes-1');
    assert.equal(one(w.t.db, "SELECT 1 FROM comments WHERE json_extract(system_message, '$.type') = 'NOTION_SAVED'"), undefined, 'announce: false posts nothing');
    await assert.rejects(
      saveThreadToNotion(w.t.deps, { threadId: w.hidden.id, actor: { id: w.bobId, name: 'bob' }, credential: null }),
      (err) => err instanceof IntegrationError && err.kind === 'not_found',
    );
    assert.equal(w.fake.pages.length, 1);
  } finally {
    w.t.cleanup();
  }
});

test('permissions: guests, people who cannot see the thread, and non-admins setting destinations are refused', async () => {
  const w = await integrationWorld();
  try {
    await w.connect('github');
    await notionReady(w);
    const guestIssue = await w.guest.post(`/threads/${w.thread.id}/github-issues`, { repo: 'acme/web', title: 'x' });
    assert.equal(guestIssue.status, 403);
    const guestNotion = await w.guest.post(`/threads/${w.thread.id}/notion`);
    assert.equal(guestNotion.status, 403);
    const hiddenIssue = await w.bob.post(`/threads/${w.hidden.id}/github-issues`, { repo: 'acme/web', title: 'x' });
    assert.equal(hiddenIssue.status, 404);
    const hiddenDraft = await w.bob.post(`/threads/${w.hidden.id}/github-issues/draft`, {});
    assert.equal(hiddenDraft.status, 404);
    const hiddenNotion = await w.bob.post(`/threads/${w.hidden.id}/notion`);
    assert.equal(hiddenNotion.status, 404);
    const memberDest = await w.bob.put(`/channels/${w.dev}/notion-destination`, { kind: 'page', id: PAGE_ID });
    assert.equal(memberDest.status, 403);
    const memberSearch = await w.bob.get(`/workspaces/${w.ws}/integrations/notion/destinations`);
    assert.equal(memberSearch.status, 403);
    const memberClear = await w.bob.del(`/channels/${w.dev}/notion-destination`);
    assert.equal(memberClear.status, 403);
    // Destinations of channels bob can't see stay out of his list.
    await w.admin.put(`/channels/${w.secret}/notion-destination`, { kind: 'page', id: PAGE_ID });
    const listed = await w.bob.get(`/workspaces/${w.ws}/integrations/notion/channels`);
    assert.deepEqual(listed.json.data.map((d: any) => d.channelId), [w.dev]);
    assert.equal(w.fake.calls.filter((c) => c.method === 'POST' && (c.pathname === '/v1/pages' || c.pathname.endsWith('/issues'))).length, 0);
    const cleared = await w.admin.del(`/channels/${w.dev}/notion-destination`);
    assert.equal(cleared.status, 200);
  } finally {
    w.t.cleanup();
  }
});

test('a token can file an issue and save to Notion through the MCP tools', async () => {
  const w = await integrationWorld();
  try {
    await w.connect('github');
    await notionReady(w);
    const token = w.t.mint(w.bobId, { kind: 'pat', scopes: ['threads:read', 'threads:write', 'workspace:read'], resources: ['mcp'] });
    const rpc = async (method: string, params: unknown) => {
      const res = await w.t.app.request('/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}`, 'mcp-protocol-version': '2025-11-25' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      });
      const text = await res.text();
      const line = text.split('\n').find((l) => l.startsWith('data: '));
      return JSON.parse(line ? line.slice(6) : text);
    };
    const names = (await rpc('tools/list', {})).result.tools.map((t: any) => t.name);
    for (const n of ['list_github_repos', 'draft_github_issue', 'create_github_issue', 'save_thread_to_notion']) assert.ok(names.includes(n), n);
    const issue = await rpc('tools/call', { name: 'create_github_issue', arguments: { threadId: w.thread.id, repo: 'acme/web', title: 'From an agent' } });
    assert.equal(issue.result.isError, undefined, JSON.stringify(issue));
    assert.equal(issue.result.structuredContent.repo, 'acme/web');
    const notes = await rpc('tools/call', { name: 'save_thread_to_notion', arguments: { threadId: w.thread.id } });
    assert.equal(notes.result.structuredContent.url, 'https://www.notion.so/Notes-1');
  } finally {
    w.t.cleanup();
  }
});

test('listing issues refreshes from GitHub only within a per-person limit, then returns the stored states', async () => {
  const w = await integrationWorld();
  try {
    assert.equal((await w.connect('github')).status, 200);
    assert.equal((await w.bob.post(`/threads/${w.thread.id}/github-issues`, { repo: 'acme/web', title: 'Safari login' })).status, 201);
    const gets = () => w.fake.calls.filter((c) => c.method === 'GET' && c.pathname.startsWith('/repos/')).length;
    w.fake.calls.length = 0;
    let last: any;
    for (let i = 0; i < 32; i++) {
      run(w.t.db, 'UPDATE github_issue_links SET checked_at = checked_at - 120');
      last = await w.bob.get(`/threads/${w.thread.id}/github-issues`);
      assert.equal(last.status, 200);
    }
    assert.equal(gets(), 30, 'the refresh stops at the limit');
    assert.equal(last.json.data.length, 1, 'stored states still come back');
  } finally {
    w.t.cleanup();
  }
});

test('Notion pages saved from a thread are listed newest first, https links only, and only to people who can see it', async () => {
  const w = await integrationWorld();
  try {
    const actor = { id: w.adminId, name: 'Admin' };
    postThreadSystemMessage(w.t.deps, w.thread.id, 'NOTION_SAVED', actor, { url: 'https://www.notion.so/First-1', title: 'First notes', destination: 'Meeting notes' });
    postThreadSystemMessage(w.t.deps, w.thread.id, 'NOTION_SAVED', actor, { url: 'javascript:alert(1)', title: 'Bad', destination: 'Meeting notes' });
    postThreadSystemMessage(w.t.deps, w.thread.id, 'NOTION_SAVED', actor, { url: 'http://www.notion.so/Plain-2', title: 'Plain', destination: 'Meeting notes' });
    postThreadSystemMessage(w.t.deps, w.thread.id, 'NOTION_SAVED', actor, { url: 'https://www.notion.so/Second-3', title: 'Second notes', destination: 'Decisions log' });
    postThreadSystemMessage(w.t.deps, w.hidden.id, 'NOTION_SAVED', actor, { url: 'https://www.notion.so/Secret-4', title: 'Secret', destination: 'Plans' });

    const list = await w.bob.get(`/threads/${w.thread.id}/notion-pages`);
    assert.equal(list.status, 200, JSON.stringify(list.json));
    assert.deepEqual(list.json.data.map((p: any) => [p.url, p.title, p.destination, p.savedBy]), [
      ['https://www.notion.so/Second-3', 'Second notes', 'Decisions log', w.adminId],
      ['https://www.notion.so/First-1', 'First notes', 'Meeting notes', w.adminId],
    ]);
    assert.equal(list.json.nextCursor, null);
    assert.ok(list.json.data.every((p: any) => typeof p.commentId === 'number' && typeof p.savedAt === 'number'));

    const guest = await w.guest.get(`/threads/${w.thread.id}/notion-pages`);
    assert.equal(guest.status, 200, 'a guest in the channel can read what the thread already shows');
    const hidden = await w.bob.get(`/threads/${w.hidden.id}/notion-pages`);
    assert.equal(hidden.status, 404);
    assert.equal((await w.admin.get(`/threads/${w.hidden.id}/notion-pages`)).json.data.length, 1);
  } finally {
    w.t.cleanup();
  }
});
