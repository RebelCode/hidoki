import { beforeEach, describe, expect, it } from 'vitest';
import { setTransport } from '../api/client.ts';
import type { Comment, Thread } from '../api/types.ts';
import * as A from './actions.ts';
import { initialState, upsertThread, type State } from './state.ts';
import { getState, setState } from './store.ts';

const store = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k),
};

type Handler = (url: URL, body: any) => { status?: number; json: unknown };
let routes: [string, RegExp, Handler][] = [];
const route = (method: string, re: RegExp, h: Handler) => routes.unshift([method, re, h]);

setTransport({
  fetch: async (input, init) => {
    const url = new URL(input, 'http://test');
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    const hit = routes.find(([m, re]) => m === (init.method ?? 'GET') && re.test(url.pathname));
    if (!hit) return new Response(JSON.stringify({ error: { code: 'not_found', message: 'no route' } }), { status: 404 });
    const r = hit[2](url, body);
    return new Response(JSON.stringify(r.json ?? {}), { status: r.status ?? 200 });
  },
});

const thread = (over: Partial<Thread> = {}): Thread => ({
  id: 1, workspaceId: 1, channelId: 5, creator: 9, title: 'T', content: 'op', postedAt: 1, lastUpdatedAt: 1000, pinned: false, closed: false,
  commentCount: 0, lastObjIndex: 0, attachments: [], reactions: {}, lastReadObjIndex: 0, inInbox: true, done: false, ...over,
});

function boot(extra: (s: State) => State = (s) => s) {
  A.resetSession('authed');
  let s: State = { ...initialState(), auth: 'authed', wsId: 1, me: { id: 9, email: 'me@example.com', name: 'Me', shortName: 'Me' } };
  s = upsertThread(s, thread());
  setState(() => extra(s));
}

beforeEach(() => {
  store.clear();
  routes = [];
  route('GET', /\/unread$/, () => ({ json: { inbox: 0, messages: 0, channels: {} } }));
  route('GET', /\/threads\/1$/, () => ({ json: { thread: thread() } }));
  route('GET', /\/threads\/1\/comments$/, () => ({ json: { comments: [] } }));
  boot();
});

const failedItems = () => (getState().comments[1]?.items ?? []).filter((c) => c.failed);

describe('a failed reply survives a reload', () => {
  it('keeps the text after a reload, retries it, and forgets it once sent', async () => {
    route('POST', /\/threads\/1\/comments$/, () => ({ status: 500, json: { error: { code: 'internal', message: 'boom' } } }));
    await A.postComment(1, { content: 'words I typed' }, true);
    expect(failedItems().map((c) => c.content)).toEqual(['words I typed']);

    boot();
    await A.openThread(1);
    expect(failedItems().map((c) => c.content)).toEqual(['words I typed']);

    const sent: Comment = { id: 70, threadId: 1, channelId: 5, workspaceId: 1, creator: 9, content: 'words I typed', postedAt: 5, objIndex: 1, attachments: [], reactions: {} };
    route('POST', /\/threads\/1\/comments$/, () => ({ status: 201, json: { comment: sent } }));
    await A.retryComment(1, failedItems()[0].id);
    expect(failedItems()).toEqual([]);
    boot();
    await A.openThread(1);
    expect(failedItems()).toEqual([]);
  });

  it('forgets a discarded failure for good', async () => {
    route('POST', /\/threads\/1\/comments$/, () => ({ status: 500, json: { error: { code: 'internal', message: 'boom' } } }));
    await A.postComment(1, { content: 'never mind' }, true);
    A.discardFailedComment(1, failedItems()[0].id);
    boot();
    await A.openThread(1);
    expect(failedItems()).toEqual([]);
  });
});

describe('a deleted channel leaves no trace in the lists', () => {
  it('drops its threads from inbox, done, saved, favorites and mentions', () => {
    boot((s) => {
      let n: State = { ...s, channels: { 5: { id: 5, workspaceId: 1, name: 'gone', favorited: true } as any, 6: { id: 6, workspaceId: 1, name: 'kept' } as any } };
      n = upsertThread(n, thread({ id: 2, channelId: 6 }));
      const ready = (ids: number[]) => ({ ids, status: 'ready' as const });
      return {
        ...n,
        inbox: { active: ready([1, 2]), done: ready([1]) }, saved: ready([1]), inboxFavorites: ready([1]),
        mentions: ready([90, 91]),
        mentionItems: {
          90: { id: 90, targetType: 'comment', targetId: 1, threadId: 1, channelId: 5, conversationId: null, title: 'T', snippet: '', creator: 2, postedAt: 1, createdAt: 1 },
          91: { id: 91, targetType: 'comment', targetId: 2, threadId: 2, channelId: 6, conversationId: null, title: 'T', snippet: '', creator: 2, postedAt: 1, createdAt: 1 },
        } as any,
      };
    });
    A.handleEvent({ type: 'channel.deleted', workspaceId: 1, data: { id: 5 } });
    const s = getState();
    expect([s.inbox.active.ids, s.inbox.done.ids, s.saved.ids, s.inboxFavorites.ids, s.mentions.ids]).toEqual([[2], [], [], [], [91]]);
    expect(s.threads[1]).toBeUndefined();
    expect(s.threads[2]).toBeDefined();
  });

  it('tells an open view which threads went with the channel', () => {
    boot((s) => ({ ...s, channels: { 5: { id: 5, workspaceId: 1, name: 'gone' } as any } }));
    const seen: unknown[] = [];
    const off = A.onChannelDeleted((g) => seen.push(g));
    A.handleEvent({ type: 'channel.deleted', workspaceId: 1, data: { id: 5 } });
    off();
    expect(seen).toEqual([{ channelId: 5, threadIds: [1] }]);
  });
});

describe('favorites stay current', () => {
  const setup = () => boot((s) => ({
    ...s,
    channels: { 5: { id: 5, workspaceId: 1, name: 'fav', favorited: true } as any, 6: { id: 6, workspaceId: 1, name: 'plain' } as any },
    inbox: { active: { ids: [1], status: 'ready' }, done: { ids: [], status: 'ready' } },
    inboxFavorites: { ids: [1], status: 'ready' },
  }));

  it('follows threads into and out of the inbox like the inbox list does', () => {
    setup();
    A.handleEvent({ type: 'thread.created', workspaceId: 1, data: thread({ id: 3, channelId: 5, lastUpdatedAt: 2000 }) });
    A.handleEvent({ type: 'thread.created', workspaceId: 1, data: thread({ id: 4, channelId: 6, lastUpdatedAt: 3000 }) });
    expect(getState().inboxFavorites.ids).toEqual([3, 1]);
    A.handleEvent({ type: 'inbox.updated', workspaceId: 1, data: { threadId: 1, state: { done: true } } });
    expect(getState().inboxFavorites.ids).toEqual([3]);
  });

  it('follows a channel being unfavorited', () => {
    setup();
    A.handleEvent({ type: 'channel.updated', workspaceId: 1, data: { id: 5, workspaceId: 1, name: 'fav', favorited: false } });
    expect(getState().inboxFavorites.ids).toEqual([]);
  });

  it('pages older favorites and refreshes them on catch-up', async () => {
    setup();
    setState((s) => ({ ...s, inboxFavorites: { ...s.inboxFavorites, hasMore: true } }));
    let favQueries: string[] = [];
    route('GET', /\/workspaces\/1\/inbox$/, (url) => {
      favQueries.push(url.search);
      return { json: { threads: [thread({ id: 8, channelId: 5, lastUpdatedAt: 10 })], hasMore: false } };
    });
    await A.loadOlderInbox('favorites');
    expect(favQueries[0]).toContain('favorites=1');
    expect(favQueries[0]).toContain('before=1000');
    expect(getState().inboxFavorites.ids).toEqual([1, 8]);
    expect(getState().inboxFavorites.hasMore).toBe(false);
    favQueries = [];
    await A.catchUp();
    expect(favQueries.some((q) => q.includes('favorites=1'))).toBe(true);
  });
});
