import assert from 'node:assert/strict';
import { test } from 'node:test';
import { issueCredential } from '../../server/src/auth/credentials.ts';
import { makeTestApp } from '../../server/src/testing.ts';
import { world } from '../../server/src/routes/threads.testkit.ts';
import { Hidoki, HidokiError, signStandardWebhook, signWebhookBody, verifyWebhook } from './index.ts';
import { LEGACY_SIGNATURE_HEADER } from './legacy.ts';

type T = ReturnType<typeof makeTestApp>;
type Calls = { url: string; method: string; headers: Headers }[];

async function setup(opts: { fetch?: (inner: typeof fetch) => typeof fetch; sleeps?: number[]; scopes?: string[] } = {}) {
  const t = makeTestApp();
  const w = await world(t);
  const cred = issueCredential(t.db, { userId: w.ids.bob, kind: 'pat', scopes: opts.scopes ?? ['threads:read', 'threads:write', 'events:read', 'channels:read', 'search:read'] });
  const calls: Calls = [];
  const inner = ((url: string, init?: RequestInit) => t.app.request(String(url), init)) as typeof fetch;
  const wrapped = opts.fetch ? opts.fetch(inner) : inner;
  const recording = ((url: string, init?: RequestInit) => {
    calls.push({ url: String(url), method: init?.method ?? 'GET', headers: new Headers(init?.headers) });
    return wrapped(url, init);
  }) as typeof fetch;
  const sleeps = opts.sleeps ?? [];
  const sdk = new Hidoki({ baseUrl: 'http://localhost:8080', token: cred.token, fetch: recording, sleep: async (ms) => void sleeps.push(ms) });
  return { t, w, sdk, calls, sleeps, cred };
}

const post = (sdk: Hidoki, channel: number, title: string, key?: string) =>
  sdk.call('createThread', { params: { id: channel }, body: { title, content: 'body' } }, { idempotencyKey: key });

test('calls an operation with a bearer token and typed params, query and body', async () => {
  const { t, w, sdk, calls } = await setup();
  try {
    const thread = await post(sdk, w.pub, 'Release plan');
    assert.equal(thread.title, 'Release plan');
    const got = await sdk.call('getThread', { params: { id: thread.id } });
    assert.equal(got.id, thread.id);
    const last = calls.at(-1)!;
    assert.equal(last.headers.get('authorization')?.startsWith('Bearer '), true);
    assert.equal(last.headers.get('hidoki-version'), '2026-11-24');
    const channels = await sdk.call('listChannels', { params: { ws: w.ws }, query: { limit: 1 } });
    assert.equal(channels.object, 'list');
    assert.equal(channels.data.length, 1);
  } finally {
    t.cleanup();
  }
});

test('problem+json errors become HidokiError with code, requestId and field errors', async () => {
  const { t, w, sdk } = await setup();
  try {
    await assert.rejects(sdk.call('getThread', { params: { id: 999999 } }), (e: HidokiError) => {
      assert.ok(e instanceof HidokiError);
      assert.equal(e.status, 404);
      assert.equal(e.code, 'not_found');
      assert.equal(e.type, '/problems/not-found');
      assert.ok(e.requestId);
      return true;
    });
    await assert.rejects(post(sdk, w.pub, ''), (e: HidokiError) => {
      assert.equal(e.status, 422);
      assert.equal(e.code, 'validation_error');
      assert.ok(e.errors.some((x) => x.pointer === '/title'));
      return true;
    });
    const narrow = await setup({ scopes: ['channels:read'] });
    try {
      await assert.rejects(post(narrow.sdk, narrow.w.pub, 'x'), (e: HidokiError) => e.status === 403 && e.code === 'insufficient_scope');
    } finally {
      narrow.t.cleanup();
    }
  } finally {
    t.cleanup();
  }
});

test('an unauthenticated call fails with a 401 HidokiError', async () => {
  const { t, w, calls } = await setup();
  try {
    const anon = new Hidoki({ baseUrl: 'http://localhost:8080', fetch: ((u: string, i?: RequestInit) => (calls.push({ url: u, method: 'GET', headers: new Headers() }), t.app.request(u, i))) as typeof fetch });
    await assert.rejects(anon.call('listChannels', { params: { ws: w.ws } }), (e: HidokiError) => e.status === 401 && e.code === 'unauthorized');
  } finally {
    t.cleanup();
  }
});

test('POST carries an Idempotency-Key, and the same key replays the first result', async () => {
  const { t, w, sdk, calls } = await setup();
  try {
    await post(sdk, w.pub, 'One');
    assert.ok(calls.at(-1)!.headers.get('idempotency-key'));
    const a = await post(sdk, w.pub, 'Two', 'key-1');
    const b = await post(sdk, w.pub, 'Two', 'key-1');
    assert.equal(a.id, b.id);
    assert.equal(calls.at(-1)!.headers.get('idempotency-key'), 'key-1');
    await assert.rejects(post(sdk, w.pub, 'Different', 'key-1'), (e: HidokiError) => e.code === 'idempotency_key_reused');
  } finally {
    t.cleanup();
  }
});

test('a 429 waits for Retry-After and retries with the same idempotency key', async () => {
  let n = 0;
  const { t, w, sdk, calls, sleeps } = await setup({
    fetch: (inner) => (async (url, init) => {
      if (init?.method === 'POST' && n++ === 0) {
        return new Response(JSON.stringify({ type: '/problems/rate-limited', title: 'Too many requests', status: 429, detail: 'slow down', code: 'rate_limited', requestId: 'r', retryable: true }),
          { status: 429, headers: { 'content-type': 'application/problem+json', 'retry-after': '2' } });
      }
      return inner(url, init);
    }) as typeof fetch,
  });
  try {
    const thread = await post(sdk, w.pub, 'After the wait');
    assert.ok(thread.id);
    assert.deepEqual(sleeps, [2000]);
    const posts = calls.filter((c) => c.method === 'POST');
    assert.equal(posts.length, 2);
    assert.equal(posts[0]!.headers.get('idempotency-key'), posts[1]!.headers.get('idempotency-key'));
  } finally {
    t.cleanup();
  }
});

test('a 503 retries a GET, gives up after maxRetries, and never retries a PATCH', async () => {
  let failing = true;
  const { t, w, sdk, calls, sleeps } = await setup({
    fetch: (inner) => (async (url, init) => {
      if (failing && !String(url).includes('/api/v1/threads')) return inner(url, init);
      if (failing) return new Response(JSON.stringify({ type: '/problems/busy', title: 'busy', status: 503, detail: 'busy', code: 'busy', requestId: 'r', retryable: true }), { status: 503, headers: { 'content-type': 'application/problem+json' } });
      return inner(url, init);
    }) as typeof fetch,
  });
  try {
    failing = false;
    const thread = await post(sdk, w.pub, 'Edit me');
    failing = true;
    calls.length = 0;
    await assert.rejects(sdk.call('getThread', { params: { id: thread.id } }), (e: HidokiError) => e.status === 503 && e.retryable);
    assert.equal(calls.length, 4);
    assert.equal(sleeps.length, 3);
    calls.length = 0;
    await assert.rejects(sdk.call('updateThread', { params: { id: thread.id }, body: { title: 'x' } }), (e: HidokiError) => e.status === 503);
    assert.equal(calls.length, 1);
  } finally {
    t.cleanup();
  }
});

test('paginate walks every page of a cursor list', async () => {
  const { t, w, sdk, calls } = await setup();
  try {
    for (const title of ['a', 'b', 'c']) await post(sdk, w.pub, title);
    calls.length = 0;
    const titles: string[] = [];
    for await (const thread of sdk.paginate('listChannelThreads', { params: { id: w.pub }, query: { limit: 1 } })) titles.push(thread.title);
    assert.deepEqual(titles.sort(), ['a', 'b', 'c']);
    assert.ok(calls.length >= 3);
    assert.ok(calls.slice(1).every((c) => c.url.includes('cursor=')));
  } finally {
    t.cleanup();
  }
});

test('tool() calls the route behind an MCP tool with the tool\'s own argument names', async () => {
  const { t, w, sdk } = await setup();
  try {
    const thread: any = await sdk.tool('post_thread', { channelId: w.pub, title: 'From a tool', content: 'hi' });
    assert.equal(thread.title, 'From a tool');
    const read: any = await sdk.tool('get_thread', { threadId: thread.id });
    assert.equal(read.id, thread.id);
    const channels: any = await sdk.tool('list_channels', { workspaceId: w.ws });
    assert.equal(channels.object, 'list');
    await assert.rejects(sdk.tool('no_such_tool'), TypeError);
  } finally {
    t.cleanup();
  }
});

test('path params that could retarget the request are rejected before anything is sent', async () => {
  const { t, sdk, calls } = await setup();
  try {
    calls.length = 0;
    for (const id of ['..', '.', '', '../workspaces/1/export', 'a/b', 0, -1, 1.5, 'x'] as never[]) {
      await assert.rejects(sdk.call('getThread', { params: { id } }), TypeError, String(id));
    }
    assert.equal(calls.length, 0);
  } finally {
    t.cleanup();
  }
});

test('events.poll reads the log after a cursor', async () => {
  const { t, w, sdk } = await setup();
  try {
    const head = await sdk.events.poll(w.ws);
    await post(sdk, w.pub, 'Polled');
    const next: any = await sdk.events.poll(w.ws, { after: head.nextCursor });
    assert.ok(next.data.some((e: any) => e.type === 'thread.created'));
  } finally {
    t.cleanup();
  }
});

test('events.stream yields events and resumes from the last id after a dropped connection', async () => {
  let streams = 0;
  const resumedWith: (string | null)[] = [];
  const { t, w, sdk } = await setup({
    fetch: (inner) => (async (url, init) => {
      if (!String(url).includes('/events/stream')) return inner(url, init);
      streams++;
      resumedWith.push(new Headers(init?.headers).get('last-event-id'));
      const res = await inner(url, init);
      if (streams > 1) return res;
      // Cut the first connection once it has delivered an event.
      const reader = res.body!.getReader();
      const cut = new ReadableStream<Uint8Array>({
        async pull(controller) {
          const r = await reader.read();
          if (r.done) return controller.close();
          controller.enqueue(r.value);
          if (new TextDecoder().decode(r.value).includes('thread.created')) {
            await reader.cancel();
            controller.close();
          }
        },
      });
      return new Response(cut, { status: res.status, headers: res.headers });
    }) as typeof fetch,
  });
  const ctl = new AbortController();
  try {
    const seen: string[] = [];
    const reader = (async () => {
      for await (const e of sdk.events.stream(w.ws, { signal: ctl.signal, types: ['thread.created'], reconnectDelayMs: 1 })) {
        if (e.type === 'thread.created') {
          seen.push((e as any).data.title ?? (e as any).data.thread?.title);
          if (seen.length === 2) ctl.abort();
        }
      }
    })();
    await new Promise((r) => setTimeout(r, 100));
    await post(sdk, w.pub, 'First');
    await new Promise((r) => setTimeout(r, 200));
    await post(sdk, w.pub, 'Second');
    await Promise.race([reader, new Promise((_, rej) => setTimeout(() => rej(new Error('stream timed out')), 5000))]);
    assert.equal(seen.length, 2);
    assert.ok(streams >= 2);
    assert.equal(resumedWith[0], null);
    assert.ok(resumedWith[1], 'the reconnect sent Last-Event-ID');
  } finally {
    ctl.abort();
    t.cleanup();
  }
});

test('waitForApproval polls until the approval leaves pending', async () => {
  const statuses = ['pending', 'pending', 'approved'];
  const sleeps: number[] = [];
  const sdk = new Hidoki({
    baseUrl: 'http://x', sleep: async (ms) => void sleeps.push(ms),
    fetch: (async () => new Response(JSON.stringify({ object: 'approval', id: 7, status: statuses.shift() }), { headers: { 'content-type': 'application/json' } })) as typeof fetch,
  });
  const a = await sdk.waitForApproval(7, { intervalMs: 5 });
  assert.equal(a.status, 'approved');
  assert.deepEqual(sleeps, [5, 5]);
});

test('Standard Webhooks signatures verify, tolerate a rotated secret and expire', async () => {
  const secret = 'whsec_' + btoa('0123456789abcdef0123456789abcdef');
  const old = 'whsec_' + btoa('fedcba9876543210fedcba9876543210');
  const body = JSON.stringify({ id: 'evt_1', type: 'thread.created', data: {} });
  const ts = 1_800_000_000;
  const good = await signStandardWebhook(secret, 'evt_1', ts, body);
  const headers = { 'webhook-id': 'evt_1', 'webhook-timestamp': String(ts), 'webhook-signature': good };
  assert.equal(await verifyWebhook(headers, body, secret, { now: ts + 10 }), true);
  assert.equal(await verifyWebhook({ ...headers, 'webhook-signature': (await signStandardWebhook(old, 'evt_1', ts, body)) + ' ' + good }, body, secret, { now: ts }), true);
  assert.equal(await verifyWebhook(headers, body + ' ', secret, { now: ts }), false);
  assert.equal(await verifyWebhook(headers, body, old, { now: ts }), false);
  assert.equal(await verifyWebhook(headers, body, secret, { now: ts + 3600 }), false);
  assert.equal(await verifyWebhook({ ...headers, 'webhook-id': 'evt_2' }, body, secret, { now: ts }), false);
});

test('legacy outgoing-webhook verification accepts the real signature and rejects a changed body or secret', async () => {
  const body = JSON.stringify({ event: 'thread.created', workspaceId: 1, data: {} });
  const sig = await signWebhookBody('s3cret', body);
  assert.match(sig, /^sha256=[0-9a-f]{64}$/);
  assert.equal(await verifyWebhook({ 'X-Hidoki-Signature': sig }, body, 's3cret', { legacy: true }), true);
  assert.equal(await verifyWebhook(new Headers({ [LEGACY_SIGNATURE_HEADER]: sig }), body, 's3cret', { legacy: true }), true);
  assert.equal(await verifyWebhook({ 'x-hidoki-signature': sig }, body + ' ', 's3cret'), false);
  assert.equal(await verifyWebhook({ 'x-hidoki-signature': sig }, body, 'other'), false);
  assert.equal(await verifyWebhook({}, body, 's3cret'), false);
});

test('without legacy: true the body-only signature is refused, so stripping the standard headers replays nothing', async () => {
  const body = JSON.stringify({ event: 'thread.created', workspaceId: 1, data: {} });
  const sig = await signWebhookBody('s3cret', body);
  assert.equal(await verifyWebhook({ 'x-hidoki-signature': sig }, body, 's3cret', { legacy: true }), true, 'control: opted in, it verifies');
  assert.equal(await verifyWebhook({ 'x-hidoki-signature': sig }, body, 's3cret'), false);
  assert.equal(await verifyWebhook(new Headers({ [LEGACY_SIGNATURE_HEADER]: sig }), body, 's3cret'), false);
});
