import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { one } from '../db/db.ts';
import { makeTestApp, setupAdmin } from '../testing.ts';
import { newThread } from './threads.testkit.ts';
import { localTime } from '../butler/agent.ts';

// The whole butler on each backend, with the backend's wire format played back by a stubbed fetch
// that refuses any other address. A weak model's first call is malformed; the butler answers it
// with an error result, the model corrects itself, and the change runs.

const LOCAL = 'http://127.0.0.1:11434/v1';
const ANTHROPIC = 'https://api.anthropic.com/v1/messages';

type Backend = {
  name: string;
  config: Record<string, string>;
  url: string;
  // The wire answers, given the thread to mute and until when.
  rounds: (threadId: number, until: number, channelId: number) => unknown[];
  // The error result the second request carried back for the malformed call.
  errorFed: (body: any) => string | undefined;
  expect: RegExp;
};

const BACKENDS: Backend[] = [
  {
    name: 'OpenAI-compatible (local)',
    config: { butlerBaseUrl: LOCAL, butlerModel: 'qwen3:8b' },
    url: `${LOCAL}/chat/completions`,
    rounds: (threadId, until, channelId) => [
      { choices: [{ message: { content: null, tool_calls: [
        { id: 'c0', type: 'function', function: { name: 'list_channels', arguments: '{}' } },
        { id: 'c00', type: 'function', function: { name: 'list_threads', arguments: JSON.stringify({ where: 'channel', channelId }) } },
      ] }, finish_reason: 'tool_calls' }] },
      { choices: [{ message: { content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'change_threads', arguments: '{"threadIds": [' } }] }, finish_reason: 'tool_calls' }] },
      { choices: [{ message: { content: null, tool_calls: [{ id: 'c2', type: 'function', function: { name: 'change_threads', arguments: JSON.stringify({ threadIds: [threadId], change: 'save' }) } }] }, finish_reason: 'tool_calls' }] },
      { choices: [{ message: { content: "I'll save that thread." }, finish_reason: 'stop' }] },
    ],
    errorFed: (body) => body.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === 'c1')?.content,
    expect: /not valid JSON/,
  },
  {
    name: 'Anthropic',
    config: { anthropicApiKey: 'test-key' },
    url: ANTHROPIC,
    rounds: (threadId, until, channelId) => [
      { content: [{ type: 'tool_use', id: 't0', name: 'list_channels', input: {} }, { type: 'tool_use', id: 't00', name: 'list_threads', input: { where: 'channel', channelId } }], stop_reason: 'tool_use' },
      { content: [{ type: 'tool_use', id: 't1', name: 'change_threads', input: { threadIds: 'standup', change: 'save' } }], stop_reason: 'tool_use' },
      { content: [{ type: 'tool_use', id: 't2', name: 'change_threads', input: { threadIds: [threadId], change: 'save' } }], stop_reason: 'tool_use' },
      { content: [{ type: 'text', text: "I'll save that thread." }], stop_reason: 'end_turn' },
    ],
    errorFed: (body) => {
      const r = body.messages.flatMap((m: any) => (Array.isArray(m.content) ? m.content : [])).find((b: any) => b.tool_use_id === 't1');
      return r?.is_error ? r.content : undefined;
    },
    expect: /Invalid arguments: threadIds/,
  },
];

for (const backend of BACKENDS) {
  test(`on the ${backend.name} backend, a malformed tool call is answered as an error and the butler carries on`, async () => {
    const t = makeTestApp(backend.config);
    const sent: any[] = [];
    let rounds: unknown[] = [];
    const fetchStub = mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      assert.equal(String(url), backend.url, 'only the configured backend is called');
      sent.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify(rounds[sent.length - 1]), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    try {
      const { admin, user, workspace } = await setupAdmin(t);
      assert.equal((await admin.get('/auth/me')).json.capabilities.butler, true);
      const random = (await admin.post(`/workspaces/${workspace.id}/channels`, { name: 'random' })).json.channel.id as number;
      const thread = await newThread(admin, random, { title: 'Standup' });
      const until = Math.floor((Date.now() / 1000 + 3600) / 60) * 60;
      rounds = backend.rounds(thread.id, until, random);
      const res = await admin.post(`/workspaces/${workspace.id}/butler`, { messages: [{ role: 'user', content: 'mute random' }] });
      assert.equal(res.status, 200, JSON.stringify(res.json));
      assert.equal(sent.length, 4);
      const fed = backend.errorFed(sent[2]);
      assert.ok(fed, 'the malformed call got an error result');
      assert.match(fed!, backend.expect);
      assert.equal(res.json.reply, "I'll save that thread.");
      assert.equal(res.json.executed.length, 1);
      assert.equal(res.json.executed[0].ok, true);
      const saved = one<{ s: number }>(t.db, 'SELECT starred AS s FROM thread_user_state WHERE thread_id = ? AND user_id = ?', thread.id, user.id)!.s;
      assert.equal(saved, 1);
      assert.ok(sent[0].tools.length <= 12, `a small tool set: ${sent[0].tools.length}`);
    } finally {
      fetchStub.mock.restore();
      t.cleanup();
    }
  });
}

test('a backend that answers with an error makes the butler say so, not crash', async () => {
  const t = makeTestApp({ butlerBaseUrl: LOCAL, butlerModel: 'qwen3:8b' });
  const urls: string[] = [];
  const fetchStub = mock.method(globalThis, 'fetch', async (url: string) => {
    urls.push(String(url));
    return new Response('model not found', { status: 404 });
  });
  try {
    const { admin, workspace } = await setupAdmin(t);
    const res = await admin.post(`/workspaces/${workspace.id}/butler`, { messages: [{ role: 'user', content: 'hi' }] });
    assert.deepEqual(urls, [`${LOCAL}/chat/completions`], 'the backend was called, and only it');
    assert.equal(res.status, 503);
    assert.match(JSON.stringify(res.json), /couldn't get an answer/);
  } finally {
    fetchStub.mock.restore();
    t.cleanup();
  }
});
