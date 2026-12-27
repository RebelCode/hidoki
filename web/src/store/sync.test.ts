import { beforeEach, describe, expect, it } from 'vitest';
import { setTransport } from '../api/client.ts';
import type { Comment, Message, Thread } from '../api/types.ts';
import * as A from './actions.ts';
import { initialState, upsertThread, type State } from './state.ts';
import { getState, setState } from './store.ts';

type Handler = (url: URL, body: unknown, init: RequestInit) => unknown | Promise<unknown>;
let routes: [string, RegExp, Handler][] = [];
let calls: { method: string; url: URL; body: unknown; signal?: AbortSignal | null }[] = [];

function route(method: string, re: RegExp, h: Handler) {
  routes.unshift([method, re, h]);
}

class HttpFail {
  constructor(readonly status: number) {}
}

setTransport({
  fetch: async (input, init) => {
    const url = new URL(input, 'http://test');
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ method: init.method ?? 'GET', url, body, signal: init.signal });
    const hit = routes.find(([m, re]) => m === (init.method ?? 'GET') && re.test(url.pathname));
    if (!hit) return new Response(JSON.stringify({ error: { code: 'not_found', message: 'nope' } }), { status: 404 });
    const out = await hit[2](url, body, init);
    if (init.signal?.aborted) throw new DOMException('aborted', 'AbortError');
    if (out instanceof HttpFail) return new Response(JSON.stringify({ error: { code: 'x', message: 'Not found' } }), { status: out.status });
    return new Response(JSON.stringify(out ?? {}), { status: 200 });
  },
});

function deferred<T = unknown>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

const tick = () => new Promise((r) => setTimeout(r, 0));
const flush = async () => { for (let i = 0; i < 20; i++) await tick(); };

const thread = (over: Partial<Thread> = {}): Thread => ({
  id: 1, workspaceId: 1, channelId: 5, creator: 2, title: 'T', content: 'op', postedAt: 1, lastUpdatedAt: 1000, pinned: false, closed: false,
  commentCount: 0, lastObjIndex: 0, attachments: [], reactions: {}, lastReadObjIndex: 0, inInbox: true, done: false, ...over,
});

const comment = (i: number, over: Partial<Comment> = {}): Comment => ({
  id: 1000 + i, threadId: 1, channelId: 5, workspaceId: 1, creator: 2, content: 'c' + i, postedAt: 100 + i, objIndex: i, attachments: [], reactions: {}, ...over,
});

const message = (i: number, over: Partial<Message> = {}): Message => ({
  id: 5000 + i, conversationId: 7, workspaceId: 1, creator: 2, content: 'm' + i, postedAt: 100 + i, objIndex: i, attachments: [], reactions: {}, ...over,
});

function commentsServer(all: () => Comment[]) {
  route('GET', /^\/api\/v1\/threads\/1\/comments$/, (url) => {
    const after = url.searchParams.get('afterObjIndex');
    const before = url.searchParams.get('beforeObjIndex');
    const limit = Number(url.searchParams.get('limit') ?? 100);
    let rows = all().filter((c) => (after === null || c.objIndex > Number(after)) && (before === null || c.objIndex < Number(before)));
    rows = before !== null && after === null ? rows.slice(-limit) : rows.slice(0, limit);
    return { comments: rows };
  });
}

function messagesServer(all: () => Message[]) {
  route('GET', /^\/api\/v1\/conversations\/7\/messages$/, (url) => {
    const after = url.searchParams.get('afterObjIndex');
    const before = url.searchParams.get('beforeObjIndex');
    const limit = Number(url.searchParams.get('limit') ?? 100);
    let rows = all().filter((m) => (after === null || m.objIndex > Number(after)) && (before === null || m.objIndex < Number(before)));
    rows = after === null ? rows.slice(-limit) : rows.slice(0, limit);
    return { messages: rows };
  });
}

const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => a + i);

function base(over: Partial<State> = {}) {
  setState(() => ({ ...initialState(), auth: 'authed', wsId: 1, me: { id: 9, email: 'me@example.com', name: 'Me', shortName: 'Me' }, ...over }));
}

beforeEach(() => {
  A.resetSession('authed');
  routes = [];
  calls = [];
  route('POST', /\/read$/, () => ({}));
  route('GET', /\/unread$/, () => ({ inbox: 0, messages: 0, channels: {} }));
  route('GET', /\/workspaces\/1\/conversations$/, () => ({ conversations: [] }));
  base();
});

describe('1. auth changes clear the session', () => {
  it('drops responses that arrive after sign-out and aborts their requests', async () => {
    const gate = deferred();
    route('GET', /^\/api\/v1\/threads\/1$/, async () => { await gate.promise; return { thread: thread() }; });
    commentsServer(() => [comment(1)]);
    const p = A.openThread(1);
    await tick();
    A.signedOut();
    gate.resolve(null);
    await p;
    await flush();
    expect(getState().threads[1]).toBeUndefined();
    expect(getState().comments[1]).toBeUndefined();
    expect(calls.find((c) => c.url.pathname === '/api/v1/threads/1')?.signal?.aborted).toBe(true);
  });

  it('evicts cached content when the server denies access', async () => {
    setState((s) => ({ ...upsertThread(s, thread({ lastObjIndex: 1, lastReadObjIndex: 1 })), comments: { 1: { items: [comment(1)], status: 'ready' } } }));
    route('GET', /^\/api\/v1\/threads\/1$/, () => new HttpFail(404));
    commentsServer(() => []);
    await A.openThread(1);
    expect(getState().threads[1]).toBeUndefined();
    expect(getState().comments[1]?.items ?? []).toEqual([]);
  });

  it('clears the previous user\'s data before a new login', async () => {
    setState((s) => upsertThread(s, thread()));
    route('POST', /\/auth\/login$/, () => ({ user: { id: 3 }, token: 'x' }));
    route('GET', /\/auth\/me$/, () => ({ user: { id: 3, email: 'b@example.com', name: 'B', shortName: 'B' }, workspaces: [] }));
    await A.login('b@example.com', 'pw');
    expect(getState().threads[1]).toBeUndefined();
    expect(getState().me?.id).toBe(3);
  });
});

describe('2. comments load in windows and read state follows what is loaded', () => {
  it('opens a long unread thread around the first unread comment and marks read only through the loaded window', async () => {
    const all = range(1, 600).map((i) => comment(i));
    route('GET', /^\/api\/v1\/threads\/1$/, () => ({ thread: thread({ lastObjIndex: 600, commentCount: 600, lastReadObjIndex: 300 }) }));
    commentsServer(() => all);
    await A.openThread(1);
    const cs = getState().comments[1];
    const idx = cs.items.map((c) => c.objIndex);
    expect(idx).toContain(301);
    expect(idx.length).toBeLessThanOrEqual(150);
    expect(cs.hasOlder).toBe(true);
    expect(cs.hasNewer).toBe(true);
    await A.markThreadRead(1);
    const read = calls.find((c) => c.method === 'POST' && c.url.pathname === '/api/v1/threads/1/read');
    expect(read?.body).toEqual({ objIndex: Math.max(...idx) });
    expect(getState().threads[1].lastReadObjIndex).toBe(Math.max(...idx));
  });

  it('pages newer and older comments without gaps', async () => {
    const all = range(1, 600).map((i) => comment(i));
    route('GET', /^\/api\/v1\/threads\/1$/, () => ({ thread: thread({ lastObjIndex: 600, commentCount: 600, lastReadObjIndex: 300 }) }));
    commentsServer(() => all);
    await A.openThread(1);
    while (getState().comments[1].hasNewer) await A.loadNewerComments(1);
    while (getState().comments[1].hasOlder) await A.loadOlderComments(1);
    expect(getState().comments[1].items.map((c) => c.objIndex)).toEqual(range(1, 600));
    await A.markThreadRead(1);
    expect(getState().threads[1].lastReadObjIndex).toBe(600);
  });

  it('does not append live comments past an unloaded gap', async () => {
    route('GET', /^\/api\/v1\/threads\/1$/, () => ({ thread: thread({ lastObjIndex: 600, lastReadObjIndex: 300 }) }));
    commentsServer(() => range(1, 600).map((i) => comment(i)));
    await A.openThread(1);
    A.handleEvent({ type: 'comment.created', workspaceId: 1, data: comment(601) });
    expect(getState().comments[1].items.some((c) => c.objIndex === 601)).toBe(false);
    expect(getState().threads[1].lastObjIndex).toBe(601);
  });
});

describe('3. thread catch-up has no holes and picks up edits and deletions', () => {
  it('pages from the confirmed sync point, not from the newest live comment', async () => {
    let all = range(1, 120).map((i) => comment(i));
    route('GET', /^\/api\/v1\/threads\/1$/, () => ({ thread: thread({ lastObjIndex: all.at(-1)!.objIndex, lastReadObjIndex: all.at(-1)!.objIndex }) }));
    commentsServer(() => all);
    await A.openThread(1);
    while (getState().comments[1].hasOlder) await A.loadOlderComments(1);
    A.setOpenContext({ threadId: 1 });
    all = [...range(1, 122).map((i) => comment(i))];
    all[4] = comment(5, { content: 'edited', lastEditedAt: 999 });
    all.splice(5, 1);
    A.handleEvent({ type: 'comment.created', workspaceId: 1, data: comment(122) });
    await A.catchUp();
    const items = getState().comments[1].items;
    expect(items.map((c) => c.objIndex)).toEqual(range(1, 122).filter((i) => i !== 6));
    expect(items.find((c) => c.objIndex === 5)?.content).toBe('edited');
  });
});

describe('4. conversation catch-up merges instead of replacing', () => {
  it('keeps loaded history, fills the gap and reconciles edits and deletions', async () => {
    let all = range(1, 200).map((i) => message(i));
    route('GET', /^\/api\/v1\/conversations\/7$/, () => ({ conversation: { id: 7, workspaceId: 1, userIds: [9, 2], lastActiveAt: 1, lastObjIndex: all.at(-1)!.objIndex, lastReadObjIndex: all.at(-1)!.objIndex } }));
    messagesServer(() => all);
    await A.loadConversation(7);
    await A.loadOlderMessages(7);
    expect(getState().messages[7].items).toHaveLength(200);
    all = range(1, 301).map((i) => message(i));
    all[149] = message(150, { content: 'edited', lastEditedAt: 999 });
    all.splice(150, 1);
    A.setOpenContext({ conversationId: 7 });
    A.handleEvent({ type: 'message.created', workspaceId: 1, data: message(302) });
    all.push(message(302));
    await A.catchUp();
    const items = getState().messages[7].items;
    expect(items.map((m) => m.objIndex)).toEqual(range(1, 302).filter((i) => i !== 151));
    expect(items.find((m) => m.objIndex === 150)?.content).toBe('edited');
  });

  it('jumps to the newest page after a very long gap and keeps older history loadable', async () => {
    let all = range(1, 100).map((i) => message(i));
    route('GET', /^\/api\/v1\/conversations\/7$/, () => ({ conversation: { id: 7, workspaceId: 1, userIds: [9, 2], lastActiveAt: 1, lastObjIndex: all.at(-1)!.objIndex, lastReadObjIndex: all.at(-1)!.objIndex } }));
    messagesServer(() => all);
    await A.loadConversation(7);
    all = range(1, 5000).map((i) => message(i));
    A.setOpenContext({ conversationId: 7 });
    await A.catchUp();
    const ms = getState().messages[7];
    const idx = ms.items.map((m) => m.objIndex);
    expect(idx.at(-1)).toBe(5000);
    expect(idx).toEqual(range(idx[0], 5000));
    expect(ms.hasOlder).toBe(true);
  });
});

describe('4b. conversation messages count from 0, as the server numbers them', () => {
  const conv = (last: number) => ({ conversation: { id: 7, workspaceId: 1, userIds: [9, 2], lastActiveAt: 1, lastObjIndex: last, lastReadObjIndex: last } });

  it('shows the first message of a short conversation', async () => {
    route('GET', /^\/api\/v1\/conversations\/7$/, () => conv(2));
    messagesServer(() => range(0, 2).map((i) => message(i)));
    await A.loadConversation(7);
    expect(getState().messages[7].items.map((m) => m.objIndex)).toEqual([0, 1, 2]);
    expect(getState().messages[7].hasOlder).toBe(false);
  });

  it('reaches message 0 when paging back through a long conversation', async () => {
    route('GET', /^\/api\/v1\/conversations\/7$/, () => conv(249));
    messagesServer(() => range(0, 249).map((i) => message(i)));
    await A.loadConversation(7);
    for (let pages = 0; getState().messages[7].hasOlder && pages < 5; pages++) await A.loadOlderMessages(7);
    expect(getState().messages[7].hasOlder).toBe(false);
    expect(getState().messages[7].items.map((m) => m.objIndex)).toEqual(range(0, 249));
  });

  it('keeps message 0 through a catch-up', async () => {
    let all = range(0, 3).map((i) => message(i));
    route('GET', /^\/api\/v1\/conversations\/7$/, () => conv(all.at(-1)!.objIndex));
    messagesServer(() => all);
    await A.loadConversation(7);
    all = range(0, 5).map((i) => message(i));
    A.setOpenContext({ conversationId: 7 });
    await A.catchUp();
    expect(getState().messages[7].items.map((m) => m.objIndex)).toEqual(range(0, 5));
  });
});

describe('4c. older posts put in on the server move the positions, not the reader', () => {
  // The posts loaded here now come after 2,500 older ones; their ids are the same.
  const MOVED = 2500;
  const moved = <T extends { id: number; objIndex: number }>(all: T[], older: T[]) => [...older.map((x) => ({ ...x, id: x.id + 100_000 })), ...all.map((x) => ({ ...x, objIndex: x.objIndex + MOVED }))];

  it('keeps the loaded messages of a conversation, and what came since', async () => {
    let all = range(0, 299).map((i) => message(i));
    route('GET', /^\/api\/v1\/conversations\/7$/, () => ({ conversation: { id: 7, workspaceId: 1, title: null, userIds: [2, 9], lastObjIndex: all[all.length - 1].objIndex } }));
    messagesServer(() => all);
    await A.loadConversation(7);
    await A.loadOlderMessages(7);
    const before = getState().messages[7].items.map((m) => m.id);
    expect(before).toHaveLength(200);
    all = [...moved(all, range(0, MOVED - 1).map((i) => message(i))), message(MOVED + 300, { id: 9999 })];
    await A.loadConversation(7);
    const ms = getState().messages[7];
    expect(ms.items.map((m) => m.id)).toEqual([...before, 9999]);
    expect([ms.items[0].objIndex, ms.syncedFrom, ms.hasOlder]).toEqual([MOVED + 100, MOVED + 100, true]);
    await A.loadOlderMessages(7);
    expect(getState().messages[7].items[0].objIndex).toBe(MOVED);
  });

  it('keeps the loaded comments of a thread', async () => {
    let all = range(1, 150).map((i) => comment(i));
    route('GET', /^\/api\/v1\/threads\/1$/, () => ({ thread: thread({ lastObjIndex: all[all.length - 1].objIndex, commentCount: all.length, lastReadObjIndex: all[all.length - 1].objIndex }) }));
    commentsServer(() => all);
    await A.openThread(1);
    const before = getState().comments[1].items.map((c) => c.id);
    all = moved(all, range(1, MOVED).map((i) => comment(i)));
    await A.openThread(1);
    const cs = getState().comments[1];
    expect(cs.items.map((c) => c.id)).toEqual(before);
    expect([cs.syncedFrom, cs.syncedTo, cs.hasOlder, cs.hasNewer]).toEqual([cs.items[0].objIndex, MOVED + 150, true, false]);
  });
});

describe('5. snapshots do not erase events that arrived during the fetch', () => {
  it('keeps a comment that arrived over the socket while the comments GET was in flight', async () => {
    const gate = deferred();
    route('GET', /^\/api\/v1\/threads\/1$/, () => ({ thread: thread({ lastObjIndex: 20, lastReadObjIndex: 20 }) }));
    route('GET', /^\/api\/v1\/threads\/1\/comments$/, async () => { await gate.promise; return { comments: range(1, 20).map((i) => comment(i)) }; });
    const p = A.openThread(1);
    await flush();
    A.handleEvent({ type: 'comment.created', workspaceId: 1, data: comment(21) });
    gate.resolve(null);
    await p;
    expect(getState().comments[1].items.map((c) => c.objIndex)).toEqual(range(1, 21));
  });

  it('does not resurrect a comment deleted during the fetch', async () => {
    const gate = deferred();
    route('GET', /^\/api\/v1\/threads\/1$/, () => ({ thread: thread({ lastObjIndex: 3, lastReadObjIndex: 3 }) }));
    route('GET', /^\/api\/v1\/threads\/1\/comments$/, async () => { await gate.promise; return { comments: range(1, 3).map((i) => comment(i)) }; });
    const p = A.openThread(1);
    await flush();
    A.handleEvent({ type: 'comment.deleted', workspaceId: 1, data: { id: 1002, threadId: 1, channelId: 5 } });
    gate.resolve(null);
    await p;
    expect(getState().comments[1].items.map((c) => c.objIndex)).toEqual([1, 3]);
  });

  it('keeps a message that arrived while the messages GET was in flight', async () => {
    const gate = deferred();
    route('GET', /^\/api\/v1\/conversations\/7$/, () => ({ conversation: { id: 7, workspaceId: 1, userIds: [9, 2], lastActiveAt: 1, lastObjIndex: 5, lastReadObjIndex: 5 } }));
    route('GET', /^\/api\/v1\/conversations\/7\/messages$/, async () => { await gate.promise; return { messages: range(1, 5).map((i) => message(i)) }; });
    const p = A.loadConversation(7);
    await flush();
    A.handleEvent({ type: 'message.created', workspaceId: 1, data: message(6) });
    gate.resolve(null);
    await p;
    expect(getState().messages[7].items.map((m) => m.objIndex)).toEqual(range(1, 6));
  });

  it('keeps an inbox move that arrived while the inbox GET was in flight', async () => {
    setState((s) => ({ ...upsertThread(s, thread({ id: 2, inInbox: false, done: false, lastUpdatedAt: 900 })), inbox: { active: { ids: [], status: 'ready' }, done: { ids: [], status: 'ready' } } }));
    const gate = deferred();
    route('GET', /\/workspaces\/1\/inbox$/, async () => { await gate.promise; return { threads: [thread({ id: 3, lastUpdatedAt: 800 })], hasMore: false }; });
    const p = A.loadInbox('active', true, 1);
    await flush();
    A.handleEvent({ type: 'inbox.updated', workspaceId: 1, data: { threadId: 2, state: { inInbox: true, done: false } } });
    gate.resolve(null);
    await p;
    expect(getState().inbox.active.ids).toEqual([2, 3]);
  });
});

describe('6. late mutation responses do not overwrite newer state', () => {
  it('a POST response arriving after an edit event keeps the edit', async () => {
    setState((s) => ({ ...upsertThread(s, thread({ lastObjIndex: 0 })), comments: { 1: { items: [], status: 'ready' } } }));
    const gate = deferred();
    route('POST', /\/threads\/1\/comments$/, async () => { await gate.promise; return { comment: comment(1, { content: 'first' }) }; });
    const p = A.postComment(1, { content: 'first' });
    await flush();
    A.handleEvent({ type: 'comment.created', workspaceId: 1, data: comment(1, { content: 'first' }) });
    A.handleEvent({ type: 'comment.updated', workspaceId: 1, data: comment(1, { content: 'second', lastEditedAt: 500 }) });
    gate.resolve(null);
    await p;
    expect(getState().comments[1].items.map((c) => c.content)).toEqual(['second']);
  });

  it('a POST response arriving after a delete event does not resurrect the comment', async () => {
    setState((s) => ({ ...upsertThread(s, thread({ lastObjIndex: 0 })), comments: { 1: { items: [], status: 'ready' } } }));
    const gate = deferred();
    route('POST', /\/threads\/1\/comments$/, async () => { await gate.promise; return { comment: comment(1) }; });
    const p = A.postComment(1, { content: 'c1' });
    await flush();
    A.handleEvent({ type: 'comment.created', workspaceId: 1, data: comment(1) });
    A.handleEvent({ type: 'comment.deleted', workspaceId: 1, data: { id: 1001, threadId: 1, channelId: 5 } });
    gate.resolve(null);
    await p;
    expect(getState().comments[1].items.map((c) => [c.id, c.deleted, c.content])).toEqual([[1001, true, '']]);
  });

  it('the same holds for direct messages', async () => {
    setState((s) => ({ ...s, conversations: { 7: { id: 7, workspaceId: 1, userIds: [9, 2], lastActiveAt: 1, lastObjIndex: 0, lastReadObjIndex: 0 } }, messages: { 7: { items: [], status: 'ready' } } }));
    const gate = deferred();
    route('POST', /\/conversations\/7\/messages$/, async () => { await gate.promise; return { message: message(1) }; });
    const p = A.postMessage(7, { content: 'm1' });
    await flush();
    A.handleEvent({ type: 'message.created', workspaceId: 1, data: message(1) });
    A.handleEvent({ type: 'message.updated', workspaceId: 1, data: message(1, { content: 'm1 edited', lastEditedAt: 500 }) });
    gate.resolve(null);
    await p;
    expect(getState().messages[7].items.map((m) => m.content)).toEqual(['m1 edited']);
  });
});

describe('7. read state follows request order, not the maximum', () => {
  it('accepts a lower read index from the server when no local read happened since the fetch began', async () => {
    setState((s) => upsertThread(s, thread({ lastObjIndex: 10, lastReadObjIndex: 10 })));
    route('GET', /^\/api\/v1\/threads\/1$/, () => ({ thread: thread({ lastObjIndex: 10, lastReadObjIndex: 9 }) }));
    commentsServer(() => range(1, 10).map((i) => comment(i)));
    await A.openThread(1);
    expect(getState().threads[1].lastReadObjIndex).toBe(9);
  });

  it('keeps a local read that happened while the fetch was in flight', async () => {
    setState((s) => ({ ...upsertThread(s, thread({ lastObjIndex: 10, lastReadObjIndex: 4 })), comments: { 1: { items: range(1, 10).map((i) => comment(i)), status: 'ready' } } }));
    const gate = deferred();
    route('GET', /\/workspaces\/1\/inbox$/, async () => { await gate.promise; return { threads: [thread({ lastObjIndex: 10, lastReadObjIndex: 4 })], hasMore: false }; });
    const p = A.loadInbox('active', true, 1);
    await flush();
    await A.markThreadRead(1);
    gate.resolve(null);
    await p;
    expect(getState().threads[1].lastReadObjIndex).toBe(10);
  });
});

describe('8. personalised events for uncached threads', () => {
  it('fetches an unknown thread that an inbox event moves into the inbox', async () => {
    setState((s) => ({ ...s, inbox: { active: { ids: [], status: 'ready' }, done: { ids: [], status: 'ready' } } }));
    route('GET', /^\/api\/v1\/threads\/44$/, () => ({ thread: thread({ id: 44, inInbox: true, done: false }) }));
    A.handleEvent({ type: 'inbox.updated', workspaceId: 1, data: { threadId: 44, state: { inInbox: true, done: false } } });
    await flush();
    expect(getState().inbox.active.ids).toEqual([44]);
  });
});

describe('9. list paging uses a timestamp and id cursor', () => {
  it('follows the server cursor when a capped page came back empty', async () => {
    setState((s) => ({ ...s, inbox: { active: { ids: [], status: 'ready', hasMore: true, next: { before: 400, beforeId: 7 } }, done: { ids: [], status: 'ready' } } }));
    route('GET', /\/workspaces\/1\/inbox$/, () => ({ threads: [thread({ id: 3, lastUpdatedAt: 300 })], hasMore: false }));
    await A.loadOlderInbox('active');
    const call = calls.find((c) => c.url.pathname.endsWith('/inbox'))!;
    expect([call.url.searchParams.get('before'), call.url.searchParams.get('beforeId')]).toEqual(['400', '7']);
    expect(getState().inbox.active.ids).toEqual([3]);
    expect(getState().inbox.active.hasMore).toBe(false);
  });

  it('sends before and beforeId for older inbox and channel pages', async () => {
    setState((s) => {
      let n = upsertThread(s, thread({ id: 10, lastUpdatedAt: 500 }));
      n = upsertThread(n, thread({ id: 11, lastUpdatedAt: 500 }));
      return { ...n, inbox: { active: { ids: [11, 10], status: 'ready', hasMore: true }, done: { ids: [], status: 'ready' } }, channelThreads: { 5: { ids: [11, 10], status: 'ready', hasMore: true } } };
    });
    route('GET', /\/workspaces\/1\/inbox$/, () => ({ threads: [thread({ id: 9, lastUpdatedAt: 500 })], hasMore: false }));
    route('GET', /\/channels\/5\/threads$/, () => ({ threads: [thread({ id: 9, lastUpdatedAt: 500 })] }));
    await A.loadOlderInbox('active');
    await A.loadOlderChannelThreads(5);
    const inboxCall = calls.find((c) => c.url.pathname.endsWith('/inbox'))!;
    const chCall = calls.find((c) => c.url.pathname.endsWith('/channels/5/threads'))!;
    expect([inboxCall.url.searchParams.get('before'), inboxCall.url.searchParams.get('beforeId')]).toEqual(['500', '10']);
    expect([chCall.url.searchParams.get('before'), chCall.url.searchParams.get('beforeId')]).toEqual(['500', '10']);
    expect(getState().inbox.active.ids).toEqual([11, 10, 9]);
    expect(getState().inbox.active.hasMore).toBe(false);
  });
});
