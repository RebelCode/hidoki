import { beforeEach, describe, expect, it } from 'vitest';
import { setTransport } from '../api/client.ts';
import type { Channel, Comment, Thread } from '../api/types.ts';
import * as A from './actions.ts';
import { initialState, upsertThread, type State } from './state.ts';
import { getState, setState } from './store.ts';

type Handler = (url: URL, body: any) => unknown;
let routes: [string, RegExp, Handler][] = [];
let calls: { method: string; path: string; body: any }[] = [];

class HttpFail {
  constructor(readonly status: number, readonly message = 'Nope') {}
}

const route = (method: string, re: RegExp, h: Handler) => routes.unshift([method, re, h]);
const sent = (method: string, path: string) => calls.filter((c) => c.method === method && c.path === '/api/v1' + path);

setTransport({
  fetch: async (input, init) => {
    const url = new URL(input, 'http://test');
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    const method = init.method ?? 'GET';
    calls.push({ method, path: url.pathname, body });
    const hit = routes.find(([m, re]) => m === method && re.test(url.pathname));
    if (!hit) return new Response(JSON.stringify({ error: { code: 'not_found', message: 'no route' } }), { status: 404 });
    const out = hit[2](url, body);
    if (out instanceof HttpFail) return new Response(JSON.stringify({ error: { code: 'x', message: out.message } }), { status: out.status });
    return new Response(JSON.stringify(out ?? {}), { status: 200 });
  },
});

const tick = () => new Promise((r) => setTimeout(r, 0));
const flush = async () => { for (let i = 0; i < 10; i++) await tick(); };

const att = (n: number) => ({ url: 'https://example.com/f' + n + '.png', fileName: 'f' + n + '.png', mime: 'image/png', size: 10 });
const thread = (over: Partial<Thread> = {}): Thread => ({
  id: 1, workspaceId: 1, channelId: 5, creator: 9, title: 'T', content: 'op', postedAt: 1, lastUpdatedAt: 1000, pinned: false, closed: false,
  commentCount: 1, lastObjIndex: 1, attachments: [att(1), att(2)], reactions: {}, lastReadObjIndex: 1, inInbox: true, done: false, ...over,
});
const comment = (over: Partial<Comment> = {}): Comment => ({
  id: 50, threadId: 1, channelId: 5, workspaceId: 1, creator: 9, content: 'hi', postedAt: 2, objIndex: 1, attachments: [att(3), att(4)], reactions: {}, ...over,
});
const channel = (over: Partial<Channel> = {}): Channel => ({ id: 5, workspaceId: 1, name: 'General', public: true, archived: false, createdAt: 1, ...over });

function seed() {
  let s: State = { ...initialState(), auth: 'authed', wsId: 1, me: { id: 9, email: 'me@example.com', name: 'Me', shortName: 'Me' } };
  s = upsertThread(s, thread());
  s = { ...s, channels: { 5: channel() }, comments: { 1: { items: [comment()], status: 'ready' } } };
  setState(() => s);
}

const toasts = () => getState().toasts;

beforeEach(() => {
  A.resetSession('authed');
  routes = [];
  calls = [];
  route('GET', /\/unread$/, () => ({ inbox: 0, messages: 0, channels: {} }));
  seed();
});

describe('deleteAttachment', () => {
  it('removes a thread attachment optimistically and sends the remaining list', async () => {
    route('PATCH', /\/threads\/1$/, (_u, b) => ({ thread: thread({ attachments: b.attachments }) }));
    const done = A.deleteAttachment('thread', 1, att(1).url);
    expect(getState().threads[1].attachments.map((a) => a.url)).toEqual([att(2).url]);
    expect(await done).toBe(true);
    expect(sent('PATCH', '/threads/1')[0].body).toEqual({ attachments: [att(2)] });
    expect(getState().threads[1].attachments).toHaveLength(1);
  });

  it('removes a comment attachment', async () => {
    route('PATCH', /\/comments\/50$/, (_u, b) => ({ comment: comment({ attachments: b.attachments }) }));
    expect(await A.deleteAttachment('comment', 50, att(3).url)).toBe(true);
    expect(sent('PATCH', '/comments/50')[0].body).toEqual({ attachments: [att(4)] });
    expect(getState().comments[1].items[0].attachments.map((a) => a.url)).toEqual([att(4).url]);
  });

  it('removes a direct-message attachment', async () => {
    const m = { id: 70, conversationId: 3, workspaceId: 1, creator: 9, content: 'x', postedAt: 2, objIndex: 1, attachments: [att(5), att(6)], reactions: {} };
    setState((s) => ({ ...s, messages: { ...s.messages, 3: { items: [m], status: 'ready' } } }));
    route('PATCH', /\/messages\/70$/, (_u, b) => ({ message: { ...m, attachments: b.attachments } }));
    expect(await A.deleteAttachment('message', 70, att(5).url)).toBe(true);
    expect(sent('PATCH', '/messages/70')[0].body).toEqual({ attachments: [att(6)] });
    expect(getState().messages[3].items[0].attachments.map((a) => a.url)).toEqual([att(6).url]);
  });

  it('puts the attachment back and says so when the server refuses', async () => {
    route('PATCH', /\/comments\/50$/, () => new HttpFail(403, 'Only the author can change this.'));
    expect(await A.deleteAttachment('comment', 50, att(3).url)).toBe(false);
    expect(getState().comments[1].items[0].attachments).toHaveLength(2);
    expect(toasts().at(-1)?.message).toContain("Couldn't delete the attachment.");
  });

  it('does nothing for an attachment that is not there', async () => {
    expect(await A.deleteAttachment('thread', 1, 'https://example.com/missing.png')).toBe(false);
    expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(0);
  });
});

describe('failed comments', () => {
  it('keeps a failed comment in the list, flagged, instead of throwing', async () => {
    route('POST', /\/threads\/1\/comments$/, () => new HttpFail(500, 'boom'));
    await A.postComment(1, { content: 'will fail' }, true);
    const failed = getState().comments[1].items.find((c) => c.failed);
    expect(failed?.content).toBe('will fail');
    expect(failed!.id).toBeLessThan(0);
  });

  it('still throws and leaves nothing behind when failures are not kept', async () => {
    route('POST', /\/threads\/1\/comments$/, () => new HttpFail(500, 'boom'));
    await expect(A.postComment(1, { content: 'x' })).rejects.toThrow();
    expect(getState().comments[1].items.filter((c) => c.id < 0)).toHaveLength(0);
  });

  it('retry re-sends the same content and replaces the failed row', async () => {
    route('POST', /\/threads\/1\/comments$/, () => new HttpFail(500, 'boom'));
    await A.postComment(1, { content: 'again', threadAction: 'reopen' }, true);
    const failedId = getState().comments[1].items.find((c) => c.failed)!.id;
    routes = [];
    route('POST', /\/threads\/1\/comments$/, (_u, b) => ({ comment: comment({ id: 77, content: b.content, objIndex: 2 }) }));
    await A.retryComment(1, failedId);
    await flush();
    expect(getState().comments[1].items.some((c) => c.failed)).toBe(false);
    expect(sent('POST', '/threads/1/comments').at(-1)?.body).toMatchObject({ content: 'again', threadAction: 'reopen' });
    expect(getState().comments[1].items.some((c) => c.id === 77)).toBe(true);
  });

  it('discard drops the failed row without a request', async () => {
    route('POST', /\/threads\/1\/comments$/, () => new HttpFail(500, 'boom'));
    await A.postComment(1, { content: 'gone' }, true);
    const before = calls.length;
    A.discardFailedComment(1, getState().comments[1].items.find((c) => c.failed)!.id);
    expect(getState().comments[1].items.some((c) => c.failed)).toBe(false);
    expect(calls.length).toBe(before);
  });
});

describe('ensureChannel', () => {
  it('loads archived channels the list left out, without overwriting known ones', async () => {
    route('GET', /\/workspaces\/1\/channels$/, (u) => {
      expect(u.searchParams.get('archived')).toBe('all');
      return { channels: [channel({ name: 'Renamed elsewhere' }), channel({ id: 11, name: 'Events', archived: true })] };
    });
    await A.ensureChannel(11);
    expect(getState().channels[11].archived).toBe(true);
    expect(getState().channels[5].name).toBe('General');
  });

  it('makes no request when the channel is already known', async () => {
    await A.ensureChannel(5);
    expect(calls).toHaveLength(0);
  });
});
