import { beforeEach, describe, expect, it, vi } from 'vitest';
import { setTransport } from '../api/client.ts';
import type { Comment, Thread } from '../api/types.ts';
import * as A from './actions.ts';
import { initialState, upsertThread, type State } from './state.ts';
import { getState, setState } from './store.ts';

type Handler = (url: URL, body: any) => unknown;
let routes: [string, RegExp, Handler][] = [];
let calls: { method: string; path: string; query: string; body: any }[] = [];

const route = (method: string, re: RegExp, h: Handler) => routes.unshift([method, re, h]);
const sent = (method: string, path: string) => calls.filter((c) => c.method === method && c.path === '/api/v1' + path);

setTransport({
  fetch: async (input, init) => {
    const url = new URL(input, 'http://test');
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    const method = init.method ?? 'GET';
    calls.push({ method, path: url.pathname, query: url.search, body });
    const hit = routes.find(([m, re]) => m === method && re.test(url.pathname));
    if (!hit) return new Response(JSON.stringify({ error: { code: 'not_found', message: 'no route' } }), { status: 404 });
    return new Response(JSON.stringify(hit[2](url, body) ?? {}), { status: 200 });
  },
});

const flush = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0)); };

const thread = (over: Partial<Thread> = {}): Thread => ({
  id: 1, workspaceId: 1, channelId: 5, creator: 9, title: 'T', content: 'op', postedAt: 1, lastUpdatedAt: 1000, pinned: false, closed: false,
  commentCount: 2, lastObjIndex: 2, attachments: [], reactions: {}, lastReadObjIndex: 2, inInbox: true, done: false, ...over,
});
const comment = (over: Partial<Comment> = {}): Comment => ({
  id: 50, threadId: 1, channelId: 5, workspaceId: 1, creator: 2, content: 'hello there', postedAt: 2, objIndex: 1, attachments: [], reactions: {}, ...over,
});

beforeEach(() => {
  A.resetSession('authed');
  routes = [];
  calls = [];
  route('GET', /\/unread$/, () => ({ inbox: 0, messages: 0, channels: {} }));
  let s: State = { ...initialState(), auth: 'authed', wsId: 1, me: { id: 9, email: 'me@example.com', name: 'Me', shortName: 'Me' } };
  s = upsertThread(s, thread());
  s = { ...s, comments: { 1: { items: [comment(), comment({ id: 51, objIndex: 2, content: 'second' })], status: 'ready' } } };
  setState(() => s);
});

const items = () => getState().comments[1].items;

describe('live comment deletes', () => {
  it('leaves the placeholder in place when the server says a comment was deleted', () => {
    A.handleEvent({ type: 'comment.deleted', workspaceId: 1, data: { id: 50, threadId: 1, channelId: 5 } });
    expect(items().map((c) => [c.id, !!c.deleted, c.content])).toEqual([[50, true, ''], [51, false, 'second']]);
    expect(items()[0].objIndex).toBe(1);
  });

  it('does nothing for a comment that is not on screen', () => {
    const before = items();
    A.handleEvent({ type: 'comment.deleted', workspaceId: 1, data: { id: 999, threadId: 1, channelId: 5 } });
    expect(items()).toEqual(before);
  });

  it('shows the placeholder at once for your own delete and brings the comment back on undo', () => {
    A.deleteComment(items()[0]);
    expect(items()[0]).toMatchObject({ id: 50, deleted: true, content: '' });
    const undo = getState().toasts.at(-1)!;
    expect(undo.actionLabel).toBe('Undo');
    undo.action!();
    expect(items()[0]).toMatchObject({ id: 50, content: 'hello there' });
    expect(items()[0].deleted).toBeFalsy();
  });

  it('asks for tombstones when it loads comments so a reload keeps the placeholder', async () => {
    setState((s) => ({ ...s, comments: {} }));
    route('GET', /\/threads\/1$/, () => ({ thread: thread() }));
    route('GET', /\/threads\/1\/comments$/, () => ({ comments: [{ id: 50, objIndex: 1, deleted: true }, { ...comment({ id: 51, objIndex: 2 }) }] }));
    await A.openThread(1);
    await flush();
    const reads = sent('GET', '/threads/1/comments');
    expect(reads.length).toBeGreaterThan(0);
    for (const r of reads) expect(r.query).toContain('includeDeleted=1');
    expect(items().map((c) => [c.id, !!c.deleted])).toEqual([[50, true], [51, false]]);
  });
});

describe('snooze toast chrome', () => {
  it('keeps an Undo action on an undoable toast', () => {
    const id = A.undoToast('Thread saved', vi.fn());
    const t = getState().toasts.find((x) => x.id === id)!;
    expect(t).toMatchObject({ message: 'Thread saved', actionLabel: 'Undo' });
    A.dismissToast(id);
    expect(getState().toasts.find((x) => x.id === id)).toBeUndefined();
  });
});
