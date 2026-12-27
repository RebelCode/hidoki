import { beforeEach, describe, expect, it } from 'vitest';
import { setTransport } from '../api/client.ts';
import type { SavedItem, Thread } from '../api/types.ts';
import * as A from './actions.ts';
import { initialState, savedKey, upsertThread } from './state.ts';
import { getState, setState } from './store.ts';

const key = savedKey('thread', 1);
const later = Math.floor(Date.now() / 1000) + 86400;
const thread: Thread = {
  id: 1, workspaceId: 1, channelId: 5, creator: 2, title: 'T', content: 'op', postedAt: 1, lastUpdatedAt: 1000, pinned: false, closed: false,
  commentCount: 3, lastObjIndex: 3, attachments: [], reactions: {}, lastReadObjIndex: 3, inInbox: true, done: false, starred: true,
};
const item: SavedItem = { targetType: 'thread', targetId: 1, threadId: 1, conversationId: null, state: 'open', dueAt: later, remindAt: later, savedAt: 1, completedAt: null };

let calls: { method: string; path: string; body: unknown }[] = [];
let refuse: RegExp | null = null;
let stored: SavedItem[] = [];
setTransport({
  fetch: async (input, init) => {
    const url = new URL(input, 'http://test');
    const method = init.method ?? 'GET';
    const path = url.pathname.replace('/api/v1', '');
    calls.push({ method, path, body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined });
    if (refuse?.test(path)) return new Response(JSON.stringify({ error: { code: 'x', message: 'Nope' } }), { status: 500 });
    if (path.endsWith('/unread')) return new Response(JSON.stringify({ inbox: 0, messages: 0, channels: {} }));
    if (method === 'GET') return new Response(JSON.stringify({ data: stored.filter((i) => i.state === url.searchParams.get('state')), nextCursor: null }));
    return new Response(JSON.stringify(method === 'PUT' ? item : { thread }));
  },
});

const writes = () => calls.filter((c) => c.method !== 'GET');
const flush = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0)); };
const undo = async () => { getState().toasts.at(-1)!.action!(); await flush(); };

function seed(items: Record<string, SavedItem>) {
  A.resetSession('authed');
  calls = [];
  refuse = null;
  stored = [];
  setState(() => {
    const s = upsertThread({ ...initialState(), wsId: 1, me: { id: 9, email: 'me@example.com', name: 'Me', shortName: 'Me' } }, thread);
    return { ...s, saved: { ...s.saved, ids: [3, 1, 2], status: 'ready' }, savedItems: { ...s.savedItems, items } };
  });
}

describe('unsaving a thread with a due date and a reminder', () => {
  beforeEach(() => seed({ [key]: item }));

  it('keeps them when the server refuses', async () => {
    refuse = /unstar$/;
    await A.setStarred(1, false);
    expect(getState().threads[1]!.starred).toBe(true);
    expect(getState().savedItems.items[key]).toEqual(item);
    expect(getState().saved.ids).toEqual([3, 1, 2]);
  });

  it('puts them back on Undo', async () => {
    await A.setStarred(1, false);
    expect(getState().savedItems.items[key]).toBeUndefined();
    await undo();
    expect(writes().map((c) => c.method + ' ' + c.path)).toEqual(['POST /threads/1/unstar', 'PUT /saved-items/thread/1']);
    expect(writes()[1]!.body).toEqual({ state: 'open', dueAt: later, remindAt: later });
    expect(getState().threads[1]!.starred).toBe(true);
    expect(getState().savedItems.items[key]).toMatchObject({ dueAt: later, remindAt: later });
  });

  it('leaves out a reminder that has already passed', async () => {
    seed({ [key]: { ...item, remindAt: 100 } });
    await A.setStarred(1, false);
    await undo();
    expect(writes()[1]!.body).toEqual({ state: 'open', dueAt: later, remindAt: null });
  });
});

describe('unsaving a thread before Saved has been opened', () => {
  beforeEach(() => seed({}));

  it('reads its details from the server first, completed ones too', async () => {
    stored = [{ ...item, state: 'completed', remindAt: null }];
    await A.setStarred(1, false);
    expect(calls.findIndex((c) => c.path.endsWith('/saved-items'))).toBeLessThan(calls.findIndex((c) => c.path.endsWith('/unstar')));
    await undo();
    expect(writes()[1]!.body).toEqual({ state: 'completed', dueAt: later, remindAt: null });
  });

  it('still unsaves when they cannot be read', async () => {
    refuse = /saved-items$/;
    await A.setStarred(1, false);
    await undo();
    expect(writes().map((c) => c.path)).toEqual(['/threads/1/unstar', '/threads/1/star']);
  });

  it('leaves the thread saved when it was saved again meanwhile', async () => {
    const unsaving = A.setStarred(1, false);
    await A.setStarred(1, true);
    await unsaving;
    expect(getState().threads[1]!.starred).toBe(true);
    expect(writes().map((c) => c.path)).toEqual(['/threads/1/star']);
  });
});
