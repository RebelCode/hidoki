import assert from 'node:assert/strict';
import { test } from 'node:test';
import { issueCredential } from '../../server/src/auth/credentials.ts';
import { all } from '../../server/src/db/db.ts';
import { makeTestApp } from '../../server/src/testing.ts';
import { comment, mention, newThread, world } from '../../server/src/routes/threads.testkit.ts';
import { Hidoki } from './index.ts';

const SCOPES = ['threads:read', 'threads:write', 'messages:read', 'messages:write', 'runs:write', 'inbox:read', 'users:read', 'approvals:request'];

async function setup() {
  const t = makeTestApp();
  const w = await world(t);
  const created = await w.admin.post(`/workspaces/${w.ws}/agents`, { name: 'Docs Bot', channelIds: [w.pub] });
  const agentId = created.json.agent.id as number;
  const key = await w.admin.post(`/agents/${agentId}/credentials`, { name: 'runtime', scopes: SCOPES });
  const hidoki = new Hidoki({ baseUrl: 'http://localhost:8080', token: key.json.token, fetch: ((u: string, i?: RequestInit) => t.app.request(u, i)) as typeof fetch });
  const mentionIn = async (text: string) => {
    const thread = await newThread(w.bob, w.pub);
    await comment(w.bob, thread.id, { content: `${mention('Docs Bot', agentId)} ${text}` });
    for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));
    return thread;
  };
  return { t, w, agentId, hidoki, mentionIn };
}
const statuses = (t: ReturnType<typeof makeTestApp>, agentId: number) => all<{ status: string }>(t.db, 'SELECT status FROM runs WHERE agent_id = ? ORDER BY id', agentId).map((r) => r.status);

test('agent.onRun claims a run, gives the handler progress, reply and stream, and finishes it', async () => {
  const { t, hidoki, mentionIn, agentId } = await setup();
  try {
    const thread = await mentionIn('please summarise');
    const ctl = new AbortController();
    await hidoki.agent.onRun(async (ctx) => {
      await ctx.progress('Reading');
      assert.ok(await ctx.transcript());
      const out = ctx.stream();
      out.write('Part one. ');
      out.write('Part two.');
      await out.finish();
      await out.finish();
      ctl.abort();
    }, { signal: ctl.signal });
    const replies = all<{ content: string }>(t.db, 'SELECT content FROM comments WHERE thread_id = ? ORDER BY id', thread.id).map((r) => r.content);
    assert.equal(replies.filter((c) => c === 'Part one. Part two.').length, 1, 'finish() twice posts once');
    assert.deepEqual(statuses(t, agentId), ['completed']);
  } finally {
    t.cleanup();
  }
});

test('a handler that throws finishes the run as failed and reports the error', async () => {
  const { t, hidoki, mentionIn, agentId } = await setup();
  try {
    await mentionIn('break');
    const seen: unknown[] = [];
    const ctl = new AbortController();
    await hidoki.agent.onRun(async () => {
      ctl.abort();
      throw new Error('boom');
    }, { signal: ctl.signal, onError: (e) => seen.push(e) });
    assert.equal(String(seen[0]), 'Error: boom');
    assert.deepEqual(statuses(t, agentId), ['failed']);
  } finally {
    t.cleanup();
  }
});

test('a failed run shows a generic status unless formatErrorStatus is given', async () => {
  const secret = 'https://internal.example/token?key=abc123';
  for (const format of [undefined, (e: unknown) => `Failed: ${(e as Error).message.slice(0, 6)}`]) {
    const { t, hidoki, mentionIn, agentId } = await setup();
    try {
      await mentionIn('break');
      const ctl = new AbortController();
      await hidoki.agent.onRun(async () => {
        ctl.abort();
        throw new Error(secret);
      }, { signal: ctl.signal, formatErrorStatus: format });
      const row = all<{ status: string; status_text: string }>(t.db, 'SELECT * FROM runs WHERE agent_id = ?', agentId)[0] as Record<string, unknown>;
      const text = String(row.status_text ?? row.statusText ?? Object.values(row).find((v) => typeof v === 'string' && /Handler failed|Failed:/.test(v)));
      assert.equal(text, format ? 'Failed: https:' : 'Handler failed');
      assert.ok(!JSON.stringify(row).includes('abc123'));
    } finally {
      t.cleanup();
    }
  }
});

test('writing to a finished stream throws', async () => {
  const { t, hidoki, mentionIn } = await setup();
  try {
    await mentionIn('x');
    await hidoki.agent.processInbox(async (ctx) => {
      const s = ctx.stream();
      s.write('a');
      await s.finish();
      assert.throws(() => s.write('b'), /finished/);
    });
  } finally {
    t.cleanup();
  }
});

test('approvals.request(...).wait() resolves once a person decides', async () => {
  const { t, w, hidoki } = await setup();
  try {
    const req = await hidoki.approvals.request(w.ws, { title: 'Deploy', command: { run: 'deploy' } });
    const id = (req.approval as { id: number }).id;
    const hash = (req.approval as { commandHash: string }).commandHash;
    const waiting = req.wait({ intervalMs: 50 });
    await new Promise((r) => setTimeout(r, 20));
    const decided = await w.admin.post(`/approvals/${id}/decision`, { decision: 'approve', commandHash: hash });
    assert.equal(decided.status, 200, JSON.stringify(decided.json));
    const done = await waiting;
    assert.notEqual((done as { status: string }).status, 'pending');
  } finally {
    t.cleanup();
  }
});
