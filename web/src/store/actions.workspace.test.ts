import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, setTransport } from '../api/client.ts';
import * as A from './actions.ts';
import { initialState } from './state.ts';
import { getState, setState } from './store.ts';

const calls: { method: string; url: string; body: unknown }[] = [];
let reply: { status: number; body: unknown } = { status: 200, body: {} };

setTransport({
  fetch: async (url, init) => {
    calls.push({ method: init.method ?? 'GET', url, body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined });
    return new Response(JSON.stringify(reply.body), { status: reply.status });
  },
});

beforeEach(() => {
  calls.length = 0;
  vi.stubGlobal('window', { location: { assign: () => {} }, addEventListener: () => {}, removeEventListener: () => {} });
  A.resetSession('authed');
  setState((s) => ({
    ...initialState(), ...s, auth: 'authed', wsId: 1,
    workspaces: [{ id: 1, name: 'Acme', role: 'ADMIN', accent: 'blue' }, { id: 2, name: 'Beta', role: 'USER' }] as never,
  }));
});
afterEach(() => vi.unstubAllGlobals());

describe('workspace appearance', () => {
  it('sends the accent with the workspace update', async () => {
    reply = { status: 200, body: { workspace: { id: 1, name: 'Acme', accent: 'green', role: 'ADMIN' } } };
    const saved = await api.updateWorkspace(1, { accent: 'green' });
    expect(calls.map((c) => [c.method, c.url, c.body])).toEqual([['PATCH', '/api/v1/workspaces/1', { accent: 'green' }]]);
    expect(saved.accent).toBe('green');
  });

  it("applies another admin's change from workspace.updated and keeps the viewer's own role", () => {
    A.handleEvent({ type: 'workspace.updated', workspaceId: 1, data: { id: 1, name: 'RebelCode', accent: 'teal', avatarUrl: '/logo.png' } } as never);
    expect(getState().workspaces[0]).toMatchObject({ id: 1, name: 'RebelCode', accent: 'teal', avatarUrl: '/logo.png', role: 'ADMIN' });
    expect(getState().workspaces[1]).toMatchObject({ id: 2, name: 'Beta' });
  });

  it('updates a workspace the viewer is not looking at too, so the menu shows its new name', () => {
    A.handleEvent({ type: 'workspace.updated', workspaceId: 2, data: { id: 2, name: 'Beta Labs', accent: 'rust', role: 'ADMIN' } } as never);
    expect(getState().workspaces[1]).toMatchObject({ name: 'Beta Labs', accent: 'rust', role: 'USER' });
  });
});
