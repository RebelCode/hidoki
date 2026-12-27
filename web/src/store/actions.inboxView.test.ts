import { beforeEach, describe, expect, it } from 'vitest';
import { setTransport } from '../api/client.ts';
import * as A from './actions.ts';
import { initialState } from './state.ts';
import { getState, setState } from './store.ts';

// The inbox view's saved settings and the list they shape: the server lists by what's saved.

let calls: { method: string; path: string }[] = [];
let releaseSave: () => void = () => {};

setTransport({
  fetch: async (input, init) => {
    const url = new URL(input, 'http://test');
    const method = init.method ?? 'GET';
    calls.push({ method, path: url.pathname });
    if (method === 'PATCH' && url.pathname.endsWith('/inbox-settings')) {
      await new Promise<void>((r) => (releaseSave = r));
      return new Response(JSON.stringify({ groupBy: 'date', quietDays: 7 }), { status: 200 });
    }
    if (method === 'GET' && url.pathname.endsWith('/inbox')) return new Response(JSON.stringify({ threads: [], hasMore: false }), { status: 200 });
    return new Response(JSON.stringify({}), { status: 200 });
  },
});

const flush = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0)); };

beforeEach(() => {
  A.resetSession('authed');
  calls = [];
  setState(() => ({
    ...initialState(), auth: 'authed', wsId: 1, me: { id: 9, email: 'me@example.com', name: 'Me', shortName: 'Me' },
    inbox: { active: { ids: [], status: 'ready' }, done: { ids: [], status: 'ready' } },
  }));
});

describe('setInboxView', () => {
  it('drops the old list\'s paging cursor while it relists', async () => {
    setState((s) => ({ ...s, inbox: { ...s.inbox, active: { ids: [4], status: 'ready', hasMore: true, next: { before: 400, beforeId: 7 } } } }));
    await A.setInboxView({ unreadOnly: true });
    const a = getState().inbox.active;
    expect(a.hasMore).toBe(false);
    expect(a.next).toBeUndefined();
    await A.loadOlderInbox('active');
    expect(calls.filter((c) => c.method === 'GET' && c.path.endsWith('/inbox'))).toHaveLength(1);
  });


  it('saves a new quiet window before it lists the inbox again', async () => {
    const done = A.setInboxView({ quietDays: 7 });
    await flush();
    const lists = () => calls.filter((c) => c.method === 'GET' && c.path.endsWith('/inbox'));
    expect(calls.some((c) => c.method === 'PATCH')).toBe(true);
    expect(lists()).toHaveLength(0);
    releaseSave();
    await done;
    await flush();
    expect(lists().length).toBeGreaterThan(0);
    expect(getState().inboxView.quietDays).toBe(7);
  });

  it('a filter alone lists at once, with nothing to save', async () => {
    await A.setInboxView({ unreadOnly: true });
    await flush();
    expect(calls.some((c) => c.method === 'PATCH')).toBe(false);
    expect(calls.filter((c) => c.method === 'GET' && c.path.endsWith('/inbox'))).toHaveLength(1);
  });
});
