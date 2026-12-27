import { beforeEach, expect, it } from 'vitest';
import { api, setTransport } from '../api/client.ts';
import { MockServer } from '../mock/server.ts';
import { bulkThreads, resetSession, setDone } from './actions.ts';
import { initialState, upsertThread } from './state.ts';
import { getState, setState } from './store.ts';

// Undo of Done on threads a reminder brought back, against the mock server.

const AT = Math.floor(Date.now() / 1000) - 600;
let server: MockServer;
let ids: number[] = [];
setTransport({
  fetch: async (input, init) => {
    const url = new URL(input, 'http://test');
    const r = server.handle(init.method ?? 'GET', url.pathname + url.search, typeof init.body === 'string' ? JSON.parse(init.body) : undefined);
    return new Response(JSON.stringify(r.body ?? {}), { status: r.status });
  },
});
const settle = () => new Promise((r) => setTimeout(r, 20));
const onServer = () => ids.map((id) => server.db.threads.find((t) => t.id === id)!.reminderAt ?? null);
const here = () => ids.map((id) => getState().threads[id]!.reminderAt ?? null);
const undo = async () => { getState().toasts.at(-1)!.action!(); await settle(); };

beforeEach(async () => {
  server = new MockServer();
  resetSession('authed');
  const picked = server.db.threads.filter((t) => t.inInbox && !t.done).slice(0, 3);
  ids = picked.map((t) => t.id);
  picked.forEach((t, i) => { t.reminderAt = i < 2 ? AT + i : null; });
  setState(() => ({ ...initialState(), auth: 'authed', wsId: 1 }));
  for (const id of ids) { const t = await api.thread(id); setState((s) => upsertThread(s, t)); }
  expect(here()).toEqual([AT, AT + 1, null]);
});

it('brings one label back', async () => {
  await setDone(ids[0]!, true);
  await settle();
  expect(onServer()[0], 'control: Done clears it').toBeNull();
  await undo();
  expect([onServer()[0], here()[0], getState().threads[ids[0]!]!.done]).toEqual([AT, AT, false]);
});

it('brings each label back after a bulk Done, to the threads that had one', async () => {
  await bulkThreads(ids, 'done');
  await settle();
  expect(onServer()).toEqual([null, null, null]);
  await undo();
  expect(onServer()).toEqual([AT, AT + 1, null]);
  expect(here()).toEqual([AT, AT + 1, null]);
});

it('marking it not done later, without Undo, leaves the label off', async () => {
  await setDone(ids[0]!, true);
  await settle();
  await setDone(ids[0]!, false);
  expect(onServer()[0]).toBeNull();
});