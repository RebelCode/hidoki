import { beforeEach, describe, expect, it, vi } from 'vitest';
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

const thread = (over: Partial<Thread> = {}): Thread => ({
  id: 1, workspaceId: 1, channelId: 5, creator: 9, title: 'T', content: 'op', postedAt: 1, lastUpdatedAt: 1000, pinned: false, closed: false,
  commentCount: 3, lastObjIndex: 3, attachments: [], reactions: {}, lastReadObjIndex: 3, inInbox: true, done: false, ...over,
});
const comment = (objIndex: number): Comment => ({
  id: 100 + objIndex, threadId: 1, channelId: 5, workspaceId: 1, creator: 9, content: 'c' + objIndex, postedAt: objIndex, objIndex, attachments: [], reactions: {},
});

let server: Thread;
let log: string[];
let releaseThread: (() => void) | null;

setTransport({
  fetch: async (input) => {
    const url = new URL(input, 'http://test');
    if (url.pathname.endsWith('/threads/1')) {
      log.push('thread asked');
      await new Promise<void>((r) => (releaseThread = r));
      log.push('thread answered');
      return new Response(JSON.stringify({ thread: server }));
    }
    if (url.pathname.endsWith('/threads/1/comments')) {
      log.push('comments ' + url.searchParams.toString());
      const before = Number(url.searchParams.get('beforeObjIndex') ?? Infinity);
      const after = Number(url.searchParams.get('afterObjIndex') ?? -Infinity);
      const all = Array.from({ length: server.lastObjIndex }, (_, i) => comment(i + 1));
      return new Response(JSON.stringify({ comments: all.filter((c) => c.objIndex < before && c.objIndex > after) }));
    }
    return new Response(JSON.stringify({ error: { code: 'not_found', message: 'no route' } }), { status: 404 });
  },
});

function boot(known: Thread) {
  A.resetSession('authed');
  const s: State = { ...initialState(), auth: 'authed', wsId: 1, me: { id: 9, email: 'me@example.com', name: 'Me', shortName: 'Me' } };
  setState(() => upsertThread(s, known));
}

const open = async () => {
  const done = A.openThread(1);
  await vi.waitFor(() => expect(releaseThread).toBeTypeOf('function'));
  await new Promise((r) => setTimeout(r, 10));
  releaseThread!();
  await done;
};

beforeEach(() => {
  store.clear();
  log = [];
  releaseThread = null;
});

describe('opening a thread the lists already know', () => {
  it('asks for its comments alongside the thread and uses them when nothing changed', async () => {
    server = thread();
    boot(thread());
    await open();
    expect(log.indexOf('thread answered')).toBeGreaterThan(log.findIndex((l) => l.startsWith('comments')));
    expect(log.filter((l) => l.startsWith('comments'))).toHaveLength(1);
    expect(getState().comments[1]?.items.map((c) => c.objIndex)).toEqual([1, 2, 3]);
  });

  it('fetches again when the fresh thread asks for other pages', async () => {
    server = thread({ lastObjIndex: 5, commentCount: 5, lastReadObjIndex: 3 });
    boot(thread());
    await open();
    const asked = log.filter((l) => l.startsWith('comments'));
    expect(asked[0]).toContain('beforeObjIndex=4');
    expect(asked.slice(1).some((l) => l.includes('afterObjIndex=3'))).toBe(true);
    expect(getState().comments[1]?.items.map((c) => c.objIndex)).toEqual([1, 2, 3, 4, 5]);
  });

  it('waits for the thread when the lists never saw it', async () => {
    server = thread();
    A.resetSession('authed');
    setState(() => ({ ...initialState(), auth: 'authed', wsId: 1, me: { id: 9, email: 'me@example.com', name: 'Me', shortName: 'Me' } }));
    await open();
    expect(log.indexOf('thread answered')).toBeGreaterThanOrEqual(0);
    expect(log.indexOf('thread answered')).toBeLessThan(log.findIndex((l) => l.startsWith('comments')));
    expect(getState().comments[1]?.items.map((c) => c.objIndex)).toEqual([1, 2, 3]);
  });
});
