import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { api, setTransport } from '../api/client.ts';
import './actions.ts';
import { isReadOnly, syncReadOnly } from './billing.ts';
import { getState, resetState, setState } from './store.ts';

let server: { readOnly: Record<number, boolean>; meFails: boolean; meCalls: number };

function serve() {
  setTransport({
    fetch: async (url) => {
      if (url.endsWith('/auth/me')) {
        server.meCalls++;
        if (server.meFails) return new Response(JSON.stringify({ error: { code: 'internal', message: 'Down' } }), { status: 500 });
        const workspaces = Object.entries(server.readOnly).map(([id, readOnly]) => ({ id: Number(id), name: 'W' + id, readOnly }));
        return new Response(JSON.stringify({ user: { id: 1, name: 'Ada' }, workspaces }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: { code: 'payment_required', message: 'Read-only' } }), { status: 402 });
    },
  });
}

const flags = () => getState().workspaces.map((w) => [w.id, w.readOnly === true]);

describe('read-only state', () => {
  beforeEach(() => {
    resetState();
    setState((s) => ({ ...s, wsId: 1, workspaces: [{ id: 1, name: 'Acme' }, { id: 2, name: 'Other', readOnly: true }] }));
    server = { readOnly: { 1: false, 2: true }, meFails: false, meCalls: 0 };
    serve();
  });
  afterEach(() => setTransport({ fetch: (input, init) => globalThis.fetch(input, init) }));

  it('treats a missing readOnly as false', () => {
    expect(isReadOnly()).toBe(false);
  });

  it('follows the current workspace only', () => {
    setState((s) => ({ ...s, wsId: 2 }));
    expect(isReadOnly()).toBe(true);
  });

  it('a 402 for another workspace does not lock the one on screen', async () => {
    server.readOnly = { 1: false, 2: true };
    await api.addComment(9, { content: 'hi' }).catch(() => {});
    await syncReadOnly();
    expect(flags()).toEqual([[1, false], [2, true]]);
  });

  it('a 402 from a request that started before payment does not turn a paid workspace read-only', async () => {
    setState((s) => ({ ...s, workspaces: s.workspaces.map((w) => ({ ...w, readOnly: false })) }));
    server.readOnly = { 1: false, 2: false };
    await api.addComment(9, { content: 'hi' }).catch(() => {});
    await syncReadOnly();
    expect(flags()).toEqual([[1, false], [2, false]]);
  });

  it('turns the workspace read-only when the server says it is', async () => {
    server.readOnly = { 1: true, 2: true };
    await api.addComment(9, { content: 'hi' }).catch(() => {});
    await syncReadOnly();
    expect(isReadOnly()).toBe(true);
    expect(server.meCalls).toBeGreaterThan(0);
  });

  it('a failed check leaves the flags alone and does not throw', async () => {
    server.meFails = true;
    await api.addComment(9, { content: 'hi' }).catch(() => {});
    await expect(syncReadOnly()).resolves.toBeUndefined();
    expect(flags()).toEqual([[1, false], [2, true]]);
  });
});
