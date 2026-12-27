import { beforeEach, describe, expect, it } from 'vitest';
import { setTransport } from '../api/client.ts';
import * as A from './actions.ts';
import { initialState, type State } from './state.ts';
import { getState, setState } from './store.ts';

const store = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k),
};

let status = 404;
setTransport({
  fetch: async () => new Response(JSON.stringify({ error: { code: status === 404 ? 'not_found' : 'internal', message: 'nope' } }), { status }),
});

beforeEach(() => {
  A.resetSession('authed');
  const s: State = { ...initialState(), auth: 'authed', wsId: 1, me: { id: 9, email: 'me@example.com', name: 'Me', shortName: 'Me' } };
  setState(() => s);
});

describe('opening a thread that is gone', () => {
  it('marks a 404 as not found so the screen can say so', async () => {
    status = 404;
    await A.openThread(55);
    expect(getState().comments[55]).toMatchObject({ status: 'error', notFound: true });
  });

  it('leaves other failures as plain errors with a retry', async () => {
    status = 500;
    await A.openThread(55);
    expect(getState().comments[55]?.status).toBe('error');
    expect(getState().comments[55]?.notFound).toBeUndefined();
  });
});
