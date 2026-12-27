import assert from 'node:assert/strict';
import { test } from 'node:test';
import { one } from '../db/db.ts';
import { PAGE_ID, integrationWorld } from '../integrations/integrations.testkit.ts';
import { createAgentRecord } from '../services/agents.ts';
import { Client } from '../testing.ts';

// Closing a thread can also save notes to the channel's Notion destination. It goes through the
// same write boundary as the save route, and a save that can't happen never stops the close.

const closed = (w: Awaited<ReturnType<typeof integrationWorld>>) => one<{ closed: number }>(w.t.db, 'SELECT closed FROM threads WHERE id = ?', w.thread.id)!.closed;
const pages = (w: Awaited<ReturnType<typeof integrationWorld>>) => one<{ n: number }>(w.t.db, 'SELECT count(*) AS n FROM thread_notion_pages')!.n;

async function configured() {
  const w = await integrationWorld();
  assert.equal((await w.connect('notion')).status, 200);
  assert.equal((await w.admin.put(`/channels/${w.dev}/notion-destination`, { kind: 'page', id: PAGE_ID })).status, 200);
  return w;
}

test('closing with saveToNotion writes the page and closes the thread', async () => {
  const w = await configured();
  try {
    const res = await w.bob.post(`/threads/${w.thread.id}/close`, { saveToNotion: true });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    const thread = res.json.thread ?? res.json;
    assert.equal(thread.closed, true);
    assert.equal(res.json.notion.saved, true, JSON.stringify(res.json.notion));
    assert.match(res.json.notion.url, /^https:\/\//);
    assert.equal(closed(w), 1);
    assert.equal(w.fake.pages.length, 1, 'one page went to Notion');
    assert.equal(pages(w), 1);
  } finally {
    w.t.cleanup();
  }
});

test('closing without the flag sends nothing to Notion and the answer has no notion key', async () => {
  const w = await configured();
  try {
    const res = await w.bob.post(`/threads/${w.thread.id}/close`, {});
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(res.json.notion, undefined);
    assert.equal(w.fake.pages.length, 0);
    assert.equal(closed(w), 1);
  } finally {
    w.t.cleanup();
  }
});

test('a channel with no destination still closes, and says why nothing was saved', async () => {
  const w = await integrationWorld();
  try {
    assert.equal((await w.connect('notion')).status, 200);
    const res = await w.bob.post(`/threads/${w.thread.id}/close`, { saveToNotion: true });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.deepEqual(res.json.notion, { saved: false, reason: 'not-configured' });
    assert.equal(closed(w), 1);
    assert.equal(w.fake.pages.length, 0);
  } finally {
    w.t.cleanup();
  }
});

test('a Notion failure still closes the thread', async () => {
  const w = await configured();
  try {
    w.fake.down = true;
    const res = await w.bob.post(`/threads/${w.thread.id}/close`, { saveToNotion: true });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(res.json.notion.saved, false);
    assert.equal(res.json.notion.reason, 'failed');
    assert.equal(closed(w), 1);
    assert.equal(pages(w), 0);
  } finally {
    w.t.cleanup();
  }
});

test('closing an already closed thread saves nothing', async () => {
  const w = await configured();
  try {
    assert.equal((await w.bob.post(`/threads/${w.thread.id}/close`, {})).status, 200);
    const res = await w.bob.post(`/threads/${w.thread.id}/close`, { saveToNotion: true });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json.notion, { saved: false, reason: 'closed-already' });
    assert.equal(w.fake.pages.length, 0);
  } finally {
    w.t.cleanup();
  }
});

test('a gated agent closing with saveToNotion is refused, and nothing closes or reaches Notion', async () => {
  const w = await configured();
  try {
    const agentId = createAgentRecord(w.t.db, { workspaceId: w.ws, ownerId: w.bobId, name: 'Triage Bot', channelIds: [w.dev], visibility: 'member' });
    const agent = new Client(w.t.app);
    agent.bearer = w.t.mint(agentId, { kind: 'agk', workspaceId: w.ws, scopes: ['threads:read', 'threads:write', 'approvals:request'] });
    agent.csrf = false;
    const control = await agent.post(`/threads/${w.thread.id}/close`, { saveToNotion: true });
    assert.equal(control.status, 200, 'control: with no policy the agent closes and saves');
    assert.equal(control.json.notion.saved, true);
    assert.equal((await agent.post(`/threads/${w.thread.id}/reopen`)).status, 200);
    assert.equal(w.fake.pages.length, 1);

    assert.equal((await w.admin.post(`/workspaces/${w.ws}/approval-policies`, { channelId: w.dev })).status, 201);
    w.fake.calls.length = 0;
    const res = await agent.post(`/threads/${w.thread.id}/close`, { saveToNotion: true });
    assert.equal(res.status, 403, JSON.stringify(res.json));
    assert.equal(res.json.code ?? res.json.error?.code, 'approval_required');
    assert.equal(w.fake.calls.length, 0, 'no call of any kind went to Notion');
    assert.equal(closed(w), 0, 'the thread is still open');
    assert.equal(w.fake.pages.length, 1, 'no second page');

    const plain = await agent.post(`/threads/${w.thread.id}/close`, {});
    assert.equal(plain.status, 200, 'closing without the flag is unchanged');
    assert.equal(closed(w), 1);
  } finally {
    w.t.cleanup();
  }
});

test('two closes at once write one page: the second answers closed-already', async () => {
  const w = await configured();
  try {
    const [a, b] = await Promise.all([
      w.bob.post(`/threads/${w.thread.id}/close`, { saveToNotion: true }),
      w.admin.post(`/threads/${w.thread.id}/close`, { saveToNotion: true }),
    ]);
    assert.deepEqual([a.status, b.status], [200, 200]);
    const reasons = [a, b].map((r) => (r.json.notion.saved ? 'saved' : r.json.notion.reason)).sort();
    assert.deepEqual(reasons, ['closed-already', 'saved']);
    assert.equal(w.fake.pages.length, 1, 'one page went to Notion');
    assert.equal(pages(w), 1);
  } finally {
    w.t.cleanup();
  }
});

test('a rate-limited save still closes the thread and says so', async () => {
  const w = await configured();
  try {
    for (let i = 0; i < 30; i++) assert.equal((await w.bob.post(`/threads/${w.thread.id}/notion`)).status, 201);
    const res = await w.bob.post(`/threads/${w.thread.id}/close`, { saveToNotion: true });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.deepEqual(res.json.notion, { saved: false, reason: 'rate-limited' });
    assert.equal(closed(w), 1);
    assert.equal(w.fake.pages.length, 30);
  } finally {
    w.t.cleanup();
  }
});
