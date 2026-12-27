import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PAGE_ID, integrationWorld } from '../integrations/integrations.testkit.ts';
import { say, world } from '../routes/butler.testkit.ts';
import { newThread } from '../routes/threads.testkit.ts';
import { all, one } from '../db/db.ts';

// close_thread over MCP takes the same options as the REST close route: summarize posts the model's
// summary as the closing comment, and saveToNotion writes the notes page. list_thread_github_issues
// reads the issues filed from a thread.

const META = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1' },
  'io.modelcontextprotocol/clientCapabilities': {},
};

async function call(app: { request(input: string, init?: RequestInit): Response | Promise<Response> }, token: string, name: string, args: Record<string, unknown>) {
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

test('close_thread over MCP honours summarize: the drafted summary is posted and the thread closes', async () => {
  const s = await world();
  try {
    const th = await newThread(s.admin, s.random, { title: 'Release date', content: 'When do we ship?' });
    assert.equal((await s.bob.post(`/threads/${th.id}/comments`, { content: 'Friday works for me' })).status, 201);
    s.model([say('The team picked Friday for the release.')]);
    const token = s.t.mint(s.adminId, { kind: 'pat', scopes: ['threads:read', 'threads:write'], resources: ['mcp'] });
    const res = await call(s.t.app, token, 'close_thread', { threadId: th.id, summarize: true });
    assert.notEqual(res.isError, true, JSON.stringify(res.structuredContent));
    assert.equal(res.structuredContent.closed, true);
    assert.deepEqual(res.structuredContent.summary, { posted: true });
    assert.equal(one<{ closed: number }>(s.t.db, 'SELECT closed FROM threads WHERE id = ?', th.id)!.closed, 1);
    const posted = all<{ content: string; summary: number }>(s.t.db, 'SELECT content, summary FROM comments WHERE thread_id = ? AND summary = 1', th.id);
    assert.equal(posted.length, 1);
    assert.match(posted[0]!.content, /Friday for the release/);

    const without = await newThread(s.admin, s.random, { title: 'Other', content: 'x' });
    const plain = await call(s.t.app, token, 'close_thread', { threadId: without.id });
    assert.equal(plain.structuredContent.summary, undefined, 'control: no summarize, no summary');
    assert.equal(all(s.t.db, 'SELECT 1 FROM comments WHERE thread_id = ? AND summary = 1', without.id).length, 0);
  } finally {
    s.t.cleanup();
  }
});

test('close_thread over MCP honours saveToNotion, and list_thread_github_issues lists filed issues', async () => {
  const w = await integrationWorld();
  try {
    assert.equal((await w.connect('github')).status, 200);
    assert.equal((await w.connect('notion')).status, 200);
    assert.equal((await w.admin.put(`/channels/${w.dev}/notion-destination`, { kind: 'page', id: PAGE_ID })).status, 200);
    assert.equal((await w.bob.post(`/threads/${w.thread.id}/github-issues`, { repo: 'acme/web', title: 'Safari login' })).status, 201);
    const token = w.t.mint(w.bobId, { kind: 'pat', scopes: ['threads:read', 'threads:write'], resources: ['mcp'] });

    const issues = await call(w.t.app, token, 'list_thread_github_issues', { threadId: w.thread.id });
    assert.notEqual(issues.isError, true, JSON.stringify(issues.structuredContent));
    assert.equal(issues.structuredContent.data.length, 1);
    assert.equal(issues.structuredContent.data[0].repo, 'acme/web');

    const res = await call(w.t.app, token, 'close_thread', { threadId: w.thread.id, saveToNotion: true });
    assert.notEqual(res.isError, true, JSON.stringify(res.structuredContent));
    assert.equal(res.structuredContent.closed, true);
    assert.equal(res.structuredContent.notion.saved, true);
    assert.equal(w.fake.pages.length, 1);
  } finally {
    w.t.cleanup();
  }
});
