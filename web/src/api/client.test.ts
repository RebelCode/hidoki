import { afterEach, describe, expect, it } from 'vitest';
import { readOnlyMessage } from '../lib/billing.ts';
import { api, ApiError, buildUrl, onPaymentRequired, setTransport, websocketUrl } from './client.ts';

const calls: { url: string; init: RequestInit }[] = [];

function respond(status: number, body: unknown) {
  setTransport({
    fetch: async (url, init) => {
      calls.push({ url, init });
      return new Response(body === undefined ? null : JSON.stringify(body), { status });
    },
  });
}

afterEach(() => {
  calls.length = 0;
});

describe('billing responses', () => {
  const unsubscribe: (() => void)[] = [];
  const listen = (fn: () => void) => unsubscribe.push(onPaymentRequired(fn));
  afterEach(() => unsubscribe.splice(0).forEach((off) => off()));

  it('turns any 402 into the read-only message and tells the store', async () => {
    let told = 0;
    listen(() => told++);
    respond(402, { error: { code: 'payment_required', message: 'Something the server said' } });
    const err = await api.addComment(4, { content: 'hi' }).catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(402);
    expect(err.code).toBe('payment_required');
    expect(err.message).toBe(readOnlyMessage());
    expect(told).toBe(1);
  });

  it('tells every listener, keeps the error when one throws, and stops telling one that unsubscribed', async () => {
    const heard: string[] = [];
    listen(() => {
      throw new Error('store not ready');
    });
    listen(() => heard.push('a'));
    const offB = onPaymentRequired(() => heard.push('b'));
    respond(402, { error: { code: 'payment_required', message: 'Read-only' } });
    const err = await api.addComment(4, { content: 'hi' }).catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect([err.status, err.code]).toEqual([402, 'payment_required']);
    expect(heard).toEqual(['a', 'b']);
    offB();
    await api.addComment(4, { content: 'hi' }).catch(() => {});
    expect(heard).toEqual(['a', 'b', 'a']);
  });

  it('leaves a 402 without the payment_required code alone', async () => {
    let told = 0;
    listen(() => told++);
    respond(402, { error: { code: 'other', message: 'Different' } });
    const err = await api.addComment(4, { content: 'hi' }).catch((e) => e);
    expect(err.message).toBe('Different');
    expect(told).toBe(0);
  });

  it('treats a 404 from the billing route as billing being off', async () => {
    respond(404, { error: { code: 'not_found', message: 'Not found.' } });
    expect(await api.billing(1)).toBeNull();
  });

  it('still throws other billing errors', async () => {
    respond(503, { error: { code: 'unavailable', message: 'Down.' } });
    await expect(api.billing(1)).rejects.toMatchObject({ status: 503 });
  });
});

describe('workspace export', () => {
  it('fetches the zip with the CSRF header instead of a bare cookie GET', async () => {
    setTransport({
      fetch: async (url, init) => {
        calls.push({ url, init });
        return new Response(new Blob(['zip']), { status: 200 });
      },
    });
    const blob = await api.exportWorkspace(7);
    expect(await blob.text()).toBe('zip');
    expect(calls[0].url).toBe('/api/v1/workspaces/7/export');
    expect((calls[0].init.headers as Record<string, string>)['X-Requested-With']).toBe('hidoki');
  });

  it('turns a refusal into an ApiError', async () => {
    respond(429, { error: { code: 'rate_limited', message: 'Try again in a minute' } });
    await expect(api.exportWorkspace(7)).rejects.toMatchObject({ status: 429, code: 'rate_limited' });
  });
});

describe('parity endpoints', () => {
  it('maps the thread, conversation, channel and me calls to the contract', async () => {
    respond(200, {});
    await api.markThreadUnread(4, 3);
    await api.muteThread(4, 99);
    await api.moveThread(4, 8);
    await api.deleteThread(4);
    await api.markConversationUnread(2);
    await api.markAllConversationsRead(1);
    await api.renameConversation(2, null);
    await api.addConversationUsers(2, [5]);
    await api.removeConversationUser(2, 5);
    await api.conversationAction(2, 'archive');
    await api.muteConversation(2, null);
    await api.muteChannel(3, 7);
    await api.deleteChannel(3);
    await api.setSnooze(500);
    await api.clearSnooze();
    expect(calls.map((c) => [c.init.method, c.url, c.init.body ? JSON.parse(String(c.init.body)) : undefined])).toEqual([
      ['POST', '/api/v1/threads/4/unread', { objIndex: 3 }],
      ['POST', '/api/v1/threads/4/mute', { until: 99 }],
      ['POST', '/api/v1/threads/4/move', { channelId: 8 }],
      ['DELETE', '/api/v1/threads/4', undefined],
      ['POST', '/api/v1/conversations/2/unread', {}],
      ['POST', '/api/v1/workspaces/1/conversations/mark-all-read', {}],
      ['PATCH', '/api/v1/conversations/2', { title: null }],
      ['POST', '/api/v1/conversations/2/users', { userIds: [5] }],
      ['DELETE', '/api/v1/conversations/2/users/5', undefined],
      ['POST', '/api/v1/conversations/2/archive', {}],
      ['POST', '/api/v1/conversations/2/mute', { until: null }],
      ['POST', '/api/v1/channels/3/mute', { until: 7 }],
      ['DELETE', '/api/v1/channels/3', undefined],
      ['PUT', '/api/v1/me/snooze', { until: 500 }],
      ['DELETE', '/api/v1/me/snooze', undefined],
    ]);
  });

  it('sends the list filters', async () => {
    respond(200, { threads: [] });
    await api.threads(5, { closed: true });
    await api.inbox(1, 'active', { favorites: true });
    expect(calls[0].url).toBe('/api/v1/channels/5/threads?limit=50&closed=1');
    expect(calls[1].url).toBe('/api/v1/workspaces/1/inbox?filter=active&limit=50&favorites=1');
  });

  it('turns tombstones into deleted placeholders', async () => {
    respond(200, { comments: [{ id: 1, objIndex: 1, deleted: true }, { id: 2, objIndex: 2, threadId: 4, content: 'hi', deleted: false }] });
    const rows = await api.comments(4, { includeDeleted: true });
    expect(calls[0].url).toContain('includeDeleted=1');
    expect(rows[0]).toMatchObject({ id: 1, objIndex: 1, threadId: 4, deleted: true, content: '' });
    expect(rows[1].content).toBe('hi');
    respond(200, { messages: [{ id: 9, objIndex: 3, deleted: true }] });
    expect((await api.messages(2, { includeDeleted: true }))[0]).toMatchObject({ id: 9, conversationId: 2, deleted: true });
  });
});

describe('api client', () => {
  it('sends credentials, the CSRF header and JSON bodies', async () => {
    respond(200, { id: 9 });
    await api.addComment(4, { content: 'hi' });
    const { url, init } = calls[0];
    expect(url).toBe('/api/v1/threads/4/comments');
    expect(init.method).toBe('POST');
    expect(init.credentials).toBe('include');
    expect((init.headers as Record<string, string>)['X-Requested-With']).toBe('hidoki');
    expect((init.headers as Record<string, string>)['Content-Type']).toBe('application/json');
    expect(JSON.parse(String(init.body))).toEqual({ content: 'hi' });
  });

  it('omits a body on GET and builds query strings', async () => {
    respond(200, []);
    await api.inbox(3, 'done', { before: 100 });
    expect(calls[0].url).toBe('/api/v1/workspaces/3/inbox?filter=done&before=100&limit=50');
    expect(calls[0].init.body).toBeUndefined();
  });

  it('turns the error envelope into an ApiError', async () => {
    respond(403, { error: { code: 'forbidden', message: 'Nope' } });
    const err = await api.thread(1).catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(403);
    expect(err.code).toBe('forbidden');
    expect(err.message).toBe('Nope');
  });

  it('falls back to a readable message when the body is not JSON', async () => {
    setTransport({ fetch: async () => new Response('<html>Bad gateway</html>', { status: 502 }) });
    const err = await api.me().catch((e) => e);
    expect(err.status).toBe(502);
    expect(err.message).toMatch(/server had a problem/);
  });

  it('flags 401 as an auth error', async () => {
    respond(401, { error: { code: 'unauthenticated', message: 'Sign in' } });
    const err = await api.me().catch((e) => e);
    expect(err.isAuth).toBe(true);
  });

  it('reports a network failure as status 0', async () => {
    setTransport({ fetch: async () => { throw new TypeError('Failed to fetch'); } });
    const err = await api.me().catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(0);
    expect(err.code).toBe('network');
  });

  it('handles empty 204 bodies', async () => {
    setTransport({ fetch: async () => new Response(null, { status: 204 }) });
    await expect(api.logout()).resolves.toBeNull();
  });

  it('unwraps named envelopes and passes bare bodies through', async () => {
    respond(200, { threads: [{ id: 1 }] });
    expect(await api.threads(2)).toEqual([{ id: 1 }]);
    respond(200, [{ id: 2 }]);
    expect(await api.threads(2)).toEqual([{ id: 2 }]);
    respond(200, { thread: { id: 3, title: 'x' } });
    expect(await api.thread(3)).toEqual({ id: 3, title: 'x' });
  });

  it('reads inbox pages and the mentions payload', async () => {
    respond(200, { threads: [{ id: 1 }], hasMore: true });
    expect(await api.inbox(1, 'active')).toEqual({ threads: [{ id: 1 }], hasMore: true });
    respond(200, { threads: [{ id: 2 }], mentions: [{ id: 5, targetType: 'comment' }] });
    expect(await api.mentions(1)).toEqual({ threads: [{ id: 2 }], mentions: [{ id: 5, targetType: 'comment' }] });
    respond(200, { inbox: 2, messages: 1, channels: { 3: 1 } });
    expect(await api.unread(1)).toEqual({ inbox: 2, messages: 1, channels: { 3: 1 } });
  });

  it('drops undefined query values and encodes booleans', () => {
    expect(buildUrl('/x', { a: undefined, b: null, c: true, d: 'a b' })).toBe('/api/v1/x?c=1&d=a+b');
  });

  it('derives the websocket URL from the page origin', () => {
    expect(websocketUrl({ protocol: 'https:', host: 'chat.example.com' })).toBe('wss://chat.example.com/api/v1/ws');
    expect(websocketUrl({ protocol: 'http:', host: 'localhost:5173' })).toBe('ws://localhost:5173/api/v1/ws');
  });
});

describe('approval decisions', () => {
  it('say they came from the card, so the one-tap rule never has to guess', async () => {
    respond(200, { id: 3 });
    await api.decideApproval(3, 'approve', 'sha256:abc');
    expect(calls[0].url).toBe('/api/v1/approvals/3/decision');
    expect(JSON.parse(calls[0].init.body as string)).toEqual({ decision: 'approve', commandHash: 'sha256:abc', source: 'card' });
  });
});
