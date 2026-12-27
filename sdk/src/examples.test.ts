import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { Hidoki } from '@hidoki/sdk';
import { issueCredential } from '../../server/src/auth/credentials.ts';
import { all } from '../../server/src/db/db.ts';
import { makeTestApp } from '../../server/src/testing.ts';
import { comment, mention, newThread, world } from '../../server/src/routes/threads.testkit.ts';
import { answerRuns } from '../../docs/api/examples/agent.ts';
import { quickstart } from '../../docs/api/examples/quickstart.ts';

const DOCS = path.resolve(import.meta.dirname, '../../docs/api');
const client = (t: ReturnType<typeof makeTestApp>, token: string) =>
  new Hidoki({ baseUrl: 'http://localhost:8080', token, fetch: ((u: string, i?: RequestInit) => t.app.request(u, i)) as typeof fetch });

// A guide shows an example by its file name on the first line of the code block, and the block
// must be the file, so the page can't drift from the code that runs below.
for (const [guide, example] of [['quickstart.md', 'quickstart.ts'], ['agents.md', 'agent.ts']] as const) {
  test(`${guide} embeds examples/${example} verbatim`, () => {
    const source = readFileSync(path.join(DOCS, 'examples', example), 'utf8').trimEnd();
    const page = readFileSync(path.join(DOCS, guide), 'utf8');
    assert.ok(page.includes('```ts\n// examples/' + example + '\n' + source + '\n```'), `${guide} doesn't embed examples/${example}`);
  });
}

test('the quickstart example creates a thread', async () => {
  const t = makeTestApp();
  try {
    const w = await world(t);
    const cred = issueCredential(t.db, { userId: w.ids.bob, kind: 'pat', scopes: ['channels:read', 'threads:write', 'threads:read'] });
    const out = await quickstart(client(t, cred.token), w.ws);
    assert.ok(out.threadId);
    const rows = all<{ title: string }>(t.db, 'SELECT title FROM threads WHERE id = ?', out.threadId);
    assert.equal(rows[0]?.title, 'Release plan');
  } finally {
    t.cleanup();
  }
});

test('the agent example claims a mention run, replies in the thread and finishes the run', async () => {
  const t = makeTestApp();
  try {
    const w = await world(t);
    const created = await w.admin.post(`/workspaces/${w.ws}/agents`, { name: 'Docs Bot', channelIds: [w.pub] });
    const agentId = created.json.agent.id as number;
    const key = await w.admin.post(`/agents/${agentId}/credentials`, {
      name: 'runtime', scopes: ['threads:read', 'threads:write', 'messages:read', 'messages:write', 'runs:write', 'inbox:read', 'users:read'],
    });
    const thread = await newThread(w.bob, w.pub);
    await comment(w.bob, thread.id, { content: `${mention('Docs Bot', agentId)} please summarise` });
    for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));
    await answerRuns(client(t, key.json.token), async (transcript) => `Read ${JSON.stringify(transcript).length > 0 ? 'the thread' : 'nothing'}.`);
    const replies = all<{ content: string; creator: number }>(t.db, 'SELECT content, creator FROM comments WHERE thread_id = ? ORDER BY id', thread.id);
    assert.ok(replies.some((r) => r.content === 'Read the thread.'), JSON.stringify(replies));
    const runs = all<{ status: string }>(t.db, 'SELECT status FROM runs WHERE agent_id = ?', agentId);
    assert.deepEqual(runs.map((r) => r.status), ['completed']);
  } finally {
    t.cleanup();
  }
});
