import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { loadConfig } from '../config.ts';
import { anthropicProvider, ModelError, openaiProvider, providerFor, type ModelRequest } from './model.ts';

// fetch is replaced in every test here: nothing reaches a real endpoint.
type Sent = { url: string; headers: Record<string, string>; body: any };
function stubFetch(reply: (sent: Sent) => Response) {
  const sent: Sent[] = [];
  const m = mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const s = { url: String(url), headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) };
    sent.push(s);
    return reply(s);
  });
  return { sent, restore: () => m.mock.restore() };
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const request: ModelRequest = {
  system: 'You are the butler.',
  context: 'Now: 1000.',
  tools: [{ name: 'change_channels', description: 'Change channels.', input_schema: { type: 'object', properties: { channelIds: { type: 'array' } } } }],
  messages: [
    { role: 'user', content: 'mute random' },
    { role: 'assistant', content: [{ type: 'text', text: 'Looking.' }, { type: 'tool_use', id: 'call_a', name: 'change_channels', input: { channelIds: [2], change: 'mute' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_a', content: '{"recorded":["Mute #random"]}' }] },
  ],
};

test('the Anthropic provider sends the Messages API shape and reads blocks and the stop reason back', async () => {
  const f = stubFetch(() => json({ content: [{ type: 'text', text: 'Muting it.' }], stop_reason: 'end_turn' }));
  try {
    const res = await anthropicProvider({ apiKey: 'sk-test', model: 'claude-sonnet-5-5' }).send(request);
    assert.deepEqual(res, { content: [{ type: 'text', text: 'Muting it.' }], stopReason: 'end_turn' });
    const [s] = f.sent;
    assert.equal(s!.url, 'https://api.anthropic.com/v1/messages');
    assert.equal(s!.headers['x-api-key'], 'sk-test');
    assert.equal(s!.headers['anthropic-version'], '2026-10-21');
    assert.equal(s!.body.model, 'claude-sonnet-5-5');
    assert.deepEqual(s!.body.system.map((b: any) => b.text), ['You are the butler.', 'Now: 1000.']);
    assert.deepEqual(s!.body.system[0].cache_control, { type: 'ephemeral' });
    assert.deepEqual(s!.body.tools, request.tools);
    assert.deepEqual(s!.body.messages, request.messages);
  } finally {
    f.restore();
  }
});

test('both providers turn a failed or garbled answer into a ModelError', async () => {
  const providers = [
    anthropicProvider({ apiKey: 'k', model: 'm' }),
    openaiProvider({ baseUrl: 'http://127.0.0.1:9/v1', apiKey: null, model: 'm' }),
  ];
  const replies = [() => json({ error: 'boom' }, 500), () => new Response('<html>', { status: 200 }), () => json({ nothing: true })];
  for (const provider of providers) {
    for (const reply of replies) {
      const f = stubFetch(reply);
      try {
        await assert.rejects(provider.send(request), ModelError);
      } finally {
        f.restore();
      }
    }
    const down = mock.method(globalThis, 'fetch', async () => {
      throw new TypeError('fetch failed');
    });
    try {
      await assert.rejects(provider.send(request), ModelError);
    } finally {
      down.mock.restore();
    }
  }
});

test('the OpenAI-compatible provider translates the conversation and tools to chat completions', async () => {
  const f = stubFetch(() => json({ choices: [{ message: { role: 'assistant', content: 'Done looking.' }, finish_reason: 'stop' }] }));
  try {
    const res = await openaiProvider({ baseUrl: 'http://127.0.0.1:11434/v1', apiKey: 'local-key', model: 'qwen3:8b' }).send(request);
    assert.deepEqual(res, { content: [{ type: 'text', text: 'Done looking.' }], stopReason: 'end_turn' });
    const [s] = f.sent;
    assert.equal(s!.url, 'http://127.0.0.1:11434/v1/chat/completions');
    assert.equal(s!.headers.authorization, 'Bearer local-key');
    assert.equal(s!.body.model, 'qwen3:8b');
    assert.equal(s!.body.tool_choice, 'auto');
    assert.equal(s!.body.max_tokens, undefined, "the server's own output limit applies");
    assert.deepEqual(s!.body.messages, [
      { role: 'system', content: 'You are the butler.\n\nNow: 1000.' },
      { role: 'user', content: 'mute random' },
      {
        role: 'assistant', content: 'Looking.',
        tool_calls: [{ id: 'call_a', type: 'function', function: { name: 'change_channels', arguments: '{"channelIds":[2],"change":"mute"}' } }],
      },
      { role: 'tool', tool_call_id: 'call_a', content: '{"recorded":["Mute #random"]}' },
    ]);
    assert.deepEqual(s!.body.tools, [{ type: 'function', function: { name: 'change_channels', description: 'Change channels.', parameters: request.tools[0]!.input_schema } }]);
  } finally {
    f.restore();
  }
  const anon = stubFetch(() => json({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }));
  try {
    await openaiProvider({ baseUrl: 'http://127.0.0.1:8080/v1', apiKey: null, model: 'local' }).send(request);
    assert.equal(anon.sent[0]!.headers.authorization, undefined, 'no key, no Authorization header');
  } finally {
    anon.restore();
  }
});

test('OpenAI-compatible tool calls parse into tool_use blocks, malformed ones included', async () => {
  const answer = (message: unknown, finish_reason: string) => json({ choices: [{ message, finish_reason }] });
  const provider = openaiProvider({ baseUrl: 'http://127.0.0.1:9/v1', apiKey: null, model: 'small' });
  const cases: [Response, unknown][] = [
    [answer({ content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'list_channels', arguments: '{}' } }] }, 'tool_calls'),
      { content: [{ type: 'tool_use', id: 'c1', name: 'list_channels', input: {} }], stopReason: 'tool_use' }],
    // Some servers return the arguments as an object, or say "stop" while calling a tool.
    [answer({ content: '', tool_calls: [{ id: 'c2', function: { name: 'snooze', arguments: { until: 5 } } }] }, 'stop'),
      { content: [{ type: 'tool_use', id: 'c2', name: 'snooze', input: { until: 5 } }], stopReason: 'tool_use' }],
    // A weak model's broken JSON and a missing id don't throw: the raw text goes on to the loop.
    [answer({ content: 'Trying.', tool_calls: [{ function: { name: 'change_threads', arguments: '{"threadIds": [1,' } }] }, 'tool_calls'),
      { content: [{ type: 'text', text: 'Trying.' }, { type: 'tool_use', id: 'call_0', name: 'change_threads', input: '{"threadIds": [1,' }], stopReason: 'tool_use' }],
    [answer({ content: null, tool_calls: [{ id: 'c3', function: { arguments: '[1, 2]' } }] }, 'tool_calls'),
      { content: [{ type: 'tool_use', id: 'c3', name: '', input: '[1, 2]' }], stopReason: 'tool_use' }],
    [answer({ content: 'Cut off' }, 'length'), { content: [{ type: 'text', text: 'Cut off' }], stopReason: 'max_tokens' }],
  ];
  for (const [reply, expected] of cases) {
    const f = stubFetch(() => reply);
    try {
      assert.deepEqual(await provider.send(request), expected);
    } finally {
      f.restore();
    }
  }
});

test('config picks the backend: a local server wins, and it needs a model name', async () => {
  const base = { HIDOKI_BUTLER_BASE_URL: 'http://localhost:11434/v1/' };
  assert.throws(() => loadConfig(base), /HIDOKI_BUTLER_MODEL/);
  assert.throws(() => loadConfig({ HIDOKI_BUTLER_BASE_URL: 'ftp://example.com', HIDOKI_BUTLER_MODEL: 'm' }), /http or https/);
  assert.throws(() => loadConfig({ HIDOKI_BUTLER_BASE_URL: 'not a url', HIDOKI_BUTLER_MODEL: 'm' }), /http or https/);
  const local = loadConfig({ ...base, HIDOKI_BUTLER_MODEL: 'qwen3:8b', HIDOKI_ANTHROPIC_API_KEY: 'k' });
  assert.equal(local.butlerBaseUrl, 'http://localhost:11434/v1');
  assert.equal(local.butlerApiKey, null);
  const anthropic = loadConfig({ HIDOKI_ANTHROPIC_API_KEY: 'k' });
  assert.equal(anthropic.butlerModel, 'claude-sonnet-5-5');
  assert.equal(providerFor(loadConfig({})), null);

  const f = stubFetch((s) => (s.url.startsWith('http://localhost:11434/')
    ? json({ choices: [{ message: { content: 'local' }, finish_reason: 'stop' }] })
    : json({ content: [{ type: 'text', text: 'anthropic' }], stop_reason: 'end_turn' })));
  try {
    const [a, b] = await Promise.all([providerFor(local)!.send(request), providerFor(anthropic)!.send(request)]);
    assert.equal((a.content[0] as { text: string }).text, 'local');
    assert.equal((b.content[0] as { text: string }).text, 'anthropic');
  } finally {
    f.restore();
  }
});

test('both providers stop reading an answer once it passes 1 MB, and refuse a declared oversize one unread', async () => {
  const providers = [
    anthropicProvider({ apiKey: 'k', model: 'm' }),
    openaiProvider({ baseUrl: 'http://127.0.0.1:9/v1', apiKey: null, model: 'm' }),
  ];
  for (const provider of providers) {
    let pulled = 0;
    const endless = () => new Response(new ReadableStream({
      pull(c) {
        if (pulled >= 8 * 1024 * 1024) return c.close();
        pulled += 64 * 1024;
        c.enqueue(new Uint8Array(64 * 1024).fill(32));
      },
    }), { status: 200 });
    const f = stubFetch(endless);
    try {
      await assert.rejects(provider.send(request), ModelError);
      assert.ok(pulled < 1.5 * 1024 * 1024, `read ${pulled} bytes before stopping`);
    } finally {
      f.restore();
    }
    let read = false;
    const declared = stubFetch(() => new Response(new ReadableStream({ pull() { read = true; } }, { highWaterMark: 0 }), { status: 200, headers: { 'content-length': String(5 * 1024 * 1024) } }));
    try {
      await assert.rejects(provider.send(request), ModelError);
      assert.equal(read, false, 'a declared oversize body is never read');
    } finally {
      declared.restore();
    }
  }
});

test('a local model over plain http is refused unless it is on this machine or explicitly allowed', () => {
  const model = { HIDOKI_BUTLER_MODEL: 'qwen3:30b' };
  assert.throws(() => loadConfig({ ...model, HIDOKI_BUTLER_BASE_URL: 'http://10.0.0.5:11434/v1' }), /HIDOKI_BUTLER_ALLOW_HTTP/);
  assert.throws(() => loadConfig({ ...model, HIDOKI_BUTLER_BASE_URL: 'http://ollama:11434/v1' }), /HIDOKI_BUTLER_ALLOW_HTTP/);
  assert.equal(loadConfig({ ...model, HIDOKI_BUTLER_BASE_URL: 'http://10.0.0.5:11434/v1', HIDOKI_BUTLER_ALLOW_HTTP: '1' }).butlerBaseUrl, 'http://10.0.0.5:11434/v1');
  for (const url of ['http://localhost:11434/v1', 'http://127.0.0.1:11434/v1', 'http://[::1]:11434/v1', 'https://gpu.example.com/v1']) {
    assert.equal(loadConfig({ ...model, HIDOKI_BUTLER_BASE_URL: url }).butlerBaseUrl, url);
  }
});

test('a body that breaks while being read, or malformed entries in an answer, become a ModelError or are dropped, never a crash', async () => {
  const providers = [
    anthropicProvider({ apiKey: 'k', model: 'm' }),
    openaiProvider({ baseUrl: 'http://127.0.0.1:9/v1', apiKey: null, model: 'm' }),
  ];
  for (const provider of providers) {
    const broken = stubFetch(() => new Response(new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode('{"content": ['));
        c.error(new TypeError('terminated'));
      },
    }), { status: 200 }));
    try {
      await assert.rejects(provider.send(request), ModelError);
    } finally {
      broken.restore();
    }
  }
  const odd = stubFetch(() => json({ content: [null, { type: 'text', text: 'Hi.' }, { nope: 1 }, 'x'], stop_reason: 'end_turn' }));
  try {
    assert.deepEqual(await providers[0]!.send(request), { content: [{ type: 'text', text: 'Hi.' }], stopReason: 'end_turn' });
  } finally {
    odd.restore();
  }
  const oddCalls = stubFetch(() => json({ choices: [{ message: { content: null, tool_calls: [null, 'x', { id: 'c9', function: { name: 'list_channels', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] }));
  try {
    assert.deepEqual(await providers[1]!.send(request), { content: [{ type: 'tool_use', id: 'c9', name: 'list_channels', input: {} }], stopReason: 'tool_use' });
  } finally {
    oddCalls.restore();
  }
});

test('a malformed tool call goes back to an OpenAI-compatible server as "{}", not the broken text', async () => {
  const f = stubFetch(() => json({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }));
  try {
    const broken: ModelRequest = {
      ...request,
      messages: [
        { role: 'user', content: 'mute it' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'c1', name: 'change_threads', input: '{"threadIds": [' }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: '{"error":"not valid JSON"}', is_error: true }] },
      ],
    };
    await openaiProvider({ baseUrl: 'http://127.0.0.1:9/v1', apiKey: null, model: 'm' }).send(broken);
    assert.equal(f.sent[0]!.body.messages[2].tool_calls[0].function.arguments, '{}');
  } finally {
    f.restore();
  }
});

test('only a connection that never got a request through counts as unreached', async () => {
  const providers = [
    anthropicProvider({ apiKey: 'k', model: 'm' }),
    openaiProvider({ baseUrl: 'http://127.0.0.1:9/v1', apiKey: null, model: 'm' }),
  ];
  const failing = (err: unknown) => mock.method(globalThis, 'fetch', async () => { throw err; });
  const fetchFailed = (cause: unknown) => Object.assign(new TypeError('fetch failed'), { cause });
  const cases: [string, () => ReturnType<typeof failing>, boolean][] = [
    ['refused', () => failing(fetchFailed(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }))), true],
    ['dns', () => failing(fetchFailed(Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }))), true],
    ['tls', () => failing(fetchFailed(Object.assign(new Error('self-signed certificate'), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' }))), true],
    ['refused on every address', () => failing(fetchFailed(new AggregateError([Object.assign(new Error('a'), { code: 'ECONNREFUSED' }), Object.assign(new Error('b'), { code: 'ECONNREFUSED' })]))), true],
    ['reset after sending', () => failing(fetchFailed(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }))), false],
    ['no cause', () => failing(new TypeError('fetch failed')), false],
    ['timed out', () => failing(new DOMException('The operation timed out', 'TimeoutError')), false],
    ['cancelled', () => failing(new DOMException('This operation was aborted', 'AbortError')), false],
    ['error status', () => mock.method(globalThis, 'fetch', async () => json({ error: 'x' }, 500)), false],
    ['too large', () => mock.method(globalThis, 'fetch', async () => new Response('x', { headers: { 'content-length': String(5 * 1024 * 1024) } })), false],
  ];
  for (const provider of providers) {
    for (const [name, stub, unreached] of cases) {
      const m = stub();
      try {
        const err = await provider.send(request).then(() => null, (e: unknown) => e);
        assert.ok(err instanceof ModelError, name);
        assert.equal(err.unreached, unreached, name);
      } finally {
        m.mock.restore();
      }
    }
  }
});
