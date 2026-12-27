import { beforeEach, describe, expect, it } from 'vitest';
import { setTransport } from '../api/client.ts';
import type { SavedItem, Thread } from '../api/types.ts';
import * as A from './actions.ts';
import * as L from './later.ts';
import { initialState, savedKey, upsertThread } from './state.ts';
import { getState, setState } from './store.ts';

// Undo in Saved against a server that keeps the items, and refuses a reminder that isn't in the future.

const now = () => Math.floor(Date.now() / 1000);
const DAY = 86_400;
const thread = (id: number, starred: boolean): Thread => ({
  id, workspaceId: 1, channelId: 5, creator: 2, title: 'T' + id, content: 'op', postedAt: 1, lastUpdatedAt: 1000, pinned: false, closed: false,
  commentCount: 0, lastObjIndex: 0, attachments: [], reactions: {}, lastReadObjIndex: 0, inInbox: true, done: false, starred,
});
const item = (over: Partial<SavedItem> = {}): SavedItem => ({
  targetType: 'thread', targetId: 1, threadId: 1, conversationId: null, state: 'open', dueAt: null, remindAt: null, remindedAt: null, savedAt: 1, completedAt: null, ...over,
});

let stored = new Map<string, SavedItem>();
let refuseLists = false;
let writes: string[] = [];
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

setTransport({
  fetch: async (input, init) => {
    const url = new URL(input, 'http://test');
    const path = url.pathname.replace('/api/v1', '');
    const method = init.method ?? 'GET';
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : {};
    if (method !== 'GET') writes.push(method + ' ' + path);
    if (path.endsWith('/unread')) return json({ inbox: 0, messages: 0, channels: {} });
    if (path.endsWith('/starred')) return json({ threads: [] });
    const flag = /^\/threads\/(\d+)\/(star|unstar)$/.exec(path);
    const ids: number[] = path.endsWith('/inbox/bulk') ? body.threadIds : flag ? [Number(flag[1])] : [];
    if (ids.length) {
      const action = flag?.[2] ?? body.action;
      for (const id of ids) {
        if (action === 'star') stored.set('thread:' + id, item({ targetId: id, threadId: id }));
        if (action === 'unstar') stored.delete('thread:' + id);
      }
      return json({ ok: true, count: ids.length });
    }
    const saved = /^\/saved-items\/(\w+)\/(\d+)$/.exec(path);
    if (saved) {
      const key = saved[1] + ':' + saved[2];
      if (method === 'DELETE') {
        stored.delete(key);
        return json({ ok: true });
      }
      if (body.remindAt && body.remindAt <= now() + 60) return json({ code: 'validation', status: 422, detail: 'Pick a time in the future.' }, 422);
      const cur = stored.get(key) ?? item({ targetType: saved[1] as SavedItem['targetType'], targetId: Number(saved[2]) });
      const next = { ...cur, ...body, ...(body.state === 'completed' ? { remindAt: null, completedAt: now() } : {}) };
      stored.set(key, next);
      return json(next);
    }
    if (refuseLists) return json({ error: { code: 'x', message: 'Nope' } }, 500);
    return json({ data: [...stored.values()].filter((i) => i.state === url.searchParams.get('state')), nextCursor: null });
  },
});

const flush = async () => { for (let i = 0; i < 30; i++) await new Promise((r) => setTimeout(r, 0)); };
const lastToast = () => getState().toasts.at(-1)!;
const undo = async () => { lastToast().action!(); await flush(); };
const on = (id: number) => stored.get('thread:' + id);

// What the server has, and whether this device has opened Saved.
function seed(items: SavedItem[], threads: Thread[], opened: boolean) {
  A.resetSession('authed');
  stored = new Map(items.map((i) => [savedKey(i.targetType, i.targetId), i]));
  refuseLists = false;
  writes = [];
  setState(() => {
    const s = threads.reduce(upsertThread, { ...initialState(), wsId: 1, me: { id: 9, email: 'me@example.com', name: 'Me', shortName: 'Me' } });
    return opened ? { ...s, savedItems: { items: Object.fromEntries(stored), open: 'ready', completed: 'ready' } } : s;
  });
}

beforeEach(() => seed([], [], true));

describe('Undo once the old reminder has passed', () => {
  const old = () => item({ targetType: 'comment', targetId: 40, dueAt: now() + DAY, remindAt: now() - 60, remindedAt: now() - 60 });
  const target = { type: 'comment' as const, id: 40, threadId: 1 };

  it.each([
    ['Remove', () => L.unsaveItem(target)],
    ['Mark complete', () => L.setCompleted(target, true)],
    ['Remind me', () => L.setReminder(target, now() + 3600)],
  ])('%s puts the rest back', async (_name, act) => {
    seed([old()], [], true);
    const due = old().dueAt;
    await act();
    await undo();
    expect(stored.get('comment:40')).toMatchObject({ state: 'open', dueAt: due, remindAt: null });
    expect(getState().savedItems.items['comment:40']).toMatchObject({ state: 'open', dueAt: due, remindAt: null });
    expect(getState().toasts.filter((t) => t.tone === 'error')).toEqual([]);
  });

  it('puts back a reminder still to come', async () => {
    const at = now() + 7200;
    seed([{ ...old(), remindAt: at, remindedAt: null }], [], true);
    await L.setCompleted(target, true);
    expect(stored.get('comment:40')).toMatchObject({ state: 'completed', remindAt: null });
    await undo();
    expect(stored.get('comment:40')).toMatchObject({ state: 'open', remindAt: at });
  });
});
describe('before Saved has been opened', () => {
  const due = now() + DAY;

  it('Undo of a reminder keeps the due date of a saved thread, and the reminder it had', async () => {
    const at = now() + 7200;
    seed([item({ dueAt: due, remindAt: at })], [thread(1, true)], false);
    await L.setReminder({ type: 'thread', id: 1 }, now() + 3600);
    await undo();
    expect(on(1)).toMatchObject({ dueAt: due, remindAt: at });
    expect(getState().savedItems.items['thread:1']).toMatchObject({ dueAt: due, remindAt: at });
  });

  it("keeps the due date when the details can't be read first", async () => {
    seed([item({ dueAt: due })], [thread(1, true)], false);
    refuseLists = true;
    await L.setReminder({ type: 'thread', id: 1 }, now() + 3600);
    await undo();
    expect(on(1)).toMatchObject({ dueAt: due, remindAt: null });
  });

  it('Undo of a reminder on a saved comment does not remove it from Saved', async () => {
    seed([item({ targetType: 'comment', targetId: 40, dueAt: due })], [], false);
    await L.setReminder({ type: 'comment', id: 40, threadId: 1 }, now() + 3600);
    await undo();
    expect(stored.get('comment:40')).toMatchObject({ dueAt: due, remindAt: null });
  });

  it('a thread that was not saved is taken out again', async () => {
    seed([], [thread(1, false)], false);
    await L.setReminder({ type: 'thread', id: 1 }, now() + 3600);
    expect(on(1)).toBeDefined();
    await undo();
    expect(on(1)).toBeUndefined();
    expect(getState().threads[1]!.starred).toBe(false);
  });

  it('Save offers no Undo for a comment that was saved already', async () => {
    seed([item({ targetType: 'comment', targetId: 40, dueAt: due })], [], false);
    await L.saveItem({ type: 'comment', id: 40, threadId: 1 });
    expect(lastToast().action).toBeUndefined();
    expect(stored.get('comment:40')!.dueAt).toBe(due);
  });
});

describe('Undo of a bulk action', () => {
  const due = now() + DAY;

  it('Save takes out only the threads it saved', async () => {
    seed([item({ dueAt: due })], [thread(1, true), thread(2, false)], true);
    await A.bulkThreads([1, 2], 'star');
    expect([!!on(1), !!on(2)]).toEqual([true, true]);
    await undo();
    expect([!!on(1), !!on(2)]).toEqual([true, false]);
    expect([getState().threads[1]!.starred, getState().threads[2]!.starred]).toEqual([true, false]);
  });

  it('Mark done and Mark read put back only the threads they changed', async () => {
    seed([], [{ ...thread(1, false), done: true }, thread(2, false)], true);
    await A.bulkThreads([1, 2], 'done');
    await undo();
    expect([getState().threads[1]!.done, getState().threads[2]!.done]).toEqual([true, false]);
    seed([], [thread(1, false), { ...thread(2, false), lastReadObjIndex: -1 }], true);
    await A.bulkThreads([1, 2], 'read');
    await undo();
    expect([getState().threads[1]!.lastReadObjIndex, getState().threads[2]!.lastReadObjIndex]).toEqual([0, -1]);
  });

  it('offers no Undo when every thread was that way already', async () => {
    seed([], [{ ...thread(1, false), done: true }], true);
    await A.bulkThreads([1], 'done');
    expect(lastToast().message).toBeTruthy();
    expect(lastToast().action).toBeUndefined();
  });
});

describe('Undo of a bulk unsave', () => {
  const due = now() + DAY;
  const all = () => [
    item({ dueAt: due, remindAt: due }),
    item({ targetId: 2, threadId: 2, state: 'completed', completedAt: 5 }),
    item({ targetId: 3, threadId: 3 }),
    item({ targetId: 4, threadId: 4, dueAt: due, remindAt: 100 }),
  ];
  const threads = () => [1, 2, 3, 4].map((id) => thread(id, true));

  it.each([['with Saved opened', true], ['before Saved has been opened', false]])('brings back due dates, reminders and completed threads, %s', async (_name, opened) => {
    seed(all(), threads(), opened);
    await A.bulkThreads([1, 2, 3, 4], 'unstar');
    expect(stored.size).toBe(0);
    await undo();
    expect(on(1)).toMatchObject({ state: 'open', dueAt: due, remindAt: due });
    expect(on(2)).toMatchObject({ state: 'completed' });
    expect(on(3)).toMatchObject({ state: 'open', dueAt: null, remindAt: null });
    expect(on(4)).toMatchObject({ dueAt: due, remindAt: null });
    expect([1, 2, 3, 4].every((id) => getState().threads[id]!.starred)).toBe(true);
    expect(writes.filter((w) => w.startsWith('PUT'))).toHaveLength(3);
  });

  it('leaves a thread saved when it was saved again meanwhile', async () => {
    seed(all(), threads(), false);
    const unsaving = A.bulkThreads([1, 3], 'unstar');
    await A.setStarred(3, true);
    await unsaving;
    expect([!!on(1), !!on(3)]).toEqual([false, true]);
    expect(getState().threads[3]!.starred).toBe(true);
  });
});
