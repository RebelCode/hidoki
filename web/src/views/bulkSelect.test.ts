import { beforeEach, describe, expect, it } from 'vitest';
import { setTransport } from '../api/client.ts';
import type { Thread } from '../api/types.ts';
import { clearPicks, enter, isSelecting, NO_SELECTION, selectAll, toggle, visiblePicks } from '../lib/selection.ts';
import { MockServer } from '../mock/server.ts';
import { BULK_MOVE_CHUNK, BULK_STATE_CHUNK, bulkMoveThreads, bulkThreads, chunked } from '../store/actions.ts';
import { initialState, upsertThread, type State } from '../store/state.ts';
import { getState, setState } from '../store/store.ts';

const ids = [1, 2, 3, 4, 5];

describe('select mode', () => {
  it('can be on with nothing picked, from a menu', () => {
    const s = enter(NO_SELECTION);
    expect(isSelecting(s)).toBe(true);
    expect(s.picked).toEqual([]);
    expect(isSelecting(NO_SELECTION)).toBe(false);
  });

  it('enters with a row picked from its checkbox or long-press menu', () => {
    const s = enter(NO_SELECTION, 3);
    expect(s).toEqual({ mode: true, picked: [3], anchor: 3 });
    expect(enter(s, 3).picked).toEqual([3]);
  });

  it('stays on when the last row is unchecked', () => {
    const s = toggle(toggle(NO_SELECTION, ids, 2, false), ids, 2, false);
    expect(s.picked).toEqual([]);
    expect(isSelecting(s)).toBe(true);
  });

  it('picks a range with Shift from the last row clicked', () => {
    let s = toggle(enter(NO_SELECTION), ids, 2, false);
    s = toggle(s, ids, 4, true);
    expect(s.picked.sort()).toEqual([2, 3, 4]);
    s = toggle(s, ids, 1, true);
    expect(s.picked.sort()).toEqual([1, 2, 3, 4]);
  });

  it('selects every loaded row, and clears', () => {
    const s = selectAll(enter(NO_SELECTION), ids);
    expect(s.picked).toEqual(ids);
    const cleared = clearPicks(s);
    expect(cleared.picked).toEqual([]);
    expect(cleared.mode).toBe(true);
  });

  it('drops rows that left the list', () => {
    const s = selectAll(NO_SELECTION, ids);
    expect(visiblePicks(s, [1, 3])).toEqual([1, 3]);
  });
});

describe('bulk actions in chunks', () => {
  let server: MockServer;
  let calls: { path: string; count: number }[] = [];
  let failAt = -1;

  setTransport({
    fetch: async (input, init) => {
      const url = new URL(input, 'http://test');
      const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
      const method = init.method ?? 'GET';
      const bulk = /\/(inbox\/bulk|bulk-move)$/.test(url.pathname);
      if (bulk) {
        calls.push({ path: url.pathname.replace('/api/v1', ''), count: body.threadIds.length });
        if (calls.length - 1 === failAt) return new Response(JSON.stringify({ error: { code: 'x', message: 'Nope' } }), { status: 500 });
      }
      const r = server.handle(method, url.pathname + url.search, body);
      return new Response(JSON.stringify(r.body ?? {}), { status: r.status });
    },
  });

  // n of my own threads, in the Inbox and in the store.
  function seed(n: number): number[] {
    server = new MockServer();
    const template = server.db.threads.find((t) => t.inInbox && !t.done)!;
    const made = Array.from({ length: n }, (_, i) => ({ ...template, id: 50_000 + i, creator: server.db.meId, done: false, inInbox: true, starred: false }));
    server.db.threads.push(...made);
    let s: State = { ...initialState(), auth: 'authed', wsId: 1, me: { id: server.db.meId, email: 'me@example.com', name: 'Me', shortName: 'Me' } };
    for (const t of made) s = upsertThread(s, t as Thread);
    setState(() => s);
    return made.map((t) => t.id);
  }

  beforeEach(() => {
    calls = [];
    failAt = -1;
  });

  it('splits a list into the server caps', () => {
    expect(chunked([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
    expect(BULK_STATE_CHUNK).toBe(500);
    expect(BULK_MOVE_CHUNK).toBe(200);
  });

  it('marks 1,200 threads done in three calls of at most 500', async () => {
    const picked = seed(1200);
    const r = await bulkThreads(picked, 'done');
    expect(calls.map((c) => c.count)).toEqual([500, 500, 200]);
    expect(r).toEqual({ changed: 1200, left: [] });
    expect(picked.every((id) => getState().threads[id]?.done)).toBe(true);
    expect(getState().toasts.at(-1)?.message).toBe('1,200 threads marked done');
  }, 30_000);

  it('stops at a refused chunk, rolls it and the rest back, and says how many changed', async () => {
    const picked = seed(1200);
    failAt = 1;
    const r = await bulkThreads(picked, 'done');
    expect(calls.map((c) => c.count)).toEqual([500, 500]);
    expect(r.changed).toBe(500);
    expect(r.left).toEqual(picked.slice(500));
    expect(picked.slice(0, 500).every((id) => getState().threads[id]?.done)).toBe(true);
    expect(picked.slice(500).some((id) => getState().threads[id]?.done)).toBe(false);
    expect(getState().toasts.at(-1)?.message).toBe('Changed 500 of 1,200 threads. Try the rest again.');
  }, 30_000);

  it('rolls everything back when the first call fails', async () => {
    const picked = seed(3);
    failAt = 0;
    const r = await bulkThreads(picked, 'star');
    expect(r).toEqual({ changed: 0, left: picked });
    expect(picked.some((id) => getState().threads[id]?.starred)).toBe(false);
    expect(getState().toasts.at(-1)?.tone).toBe('error');
  });

  it('moves in calls of at most 200', async () => {
    const picked = seed(450);
    const to = server.db.channels.find((c) => c.isMember && !c.archived && c.id !== server.db.threads.find((t) => t.id === picked[0])!.channelId)!;
    const r = await bulkMoveThreads(picked, to.id);
    expect(calls.map((c) => c.count)).toEqual([200, 200, 50]);
    expect(r).toEqual({ changed: 450, left: [] });
    expect(server.db.threads.filter((t) => picked.includes(t.id)).every((t) => t.channelId === to.id)).toBe(true);
  }, 30_000);
});
