import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, ApiError, setTransport } from '../api/client.ts';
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

const assign = vi.fn();
beforeEach(() => {
  calls.length = 0;
  assign.mockClear();
  reply = { status: 200, body: {} };
  vi.stubGlobal('window', { location: { assign }, addEventListener: () => {}, removeEventListener: () => {} });
  A.resetSession('authed');
  setState((s) => ({
    ...initialState(), ...s, auth: 'authed', wsId: 1,
    workspaces: [{ id: 1, name: 'Acme', role: 'ADMIN' }, { id: 2, name: 'Beta', role: 'USER' }] as never,
  }));
});
afterEach(() => vi.unstubAllGlobals());

describe('deleting an account or a team', () => {
  it('sends the password to the delete routes and reads what the account deletion would do', async () => {
    reply = { status: 200, body: { blockedBy: [{ id: 1, name: 'Acme' }], willDelete: [] } };
    expect(await api.accountDeletion()).toEqual({ blockedBy: [{ id: 1, name: 'Acme' }], willDelete: [] });
    await api.deleteAccount('hunter2!');
    await api.deleteWorkspace(7, 'hunter2!');
    expect(calls.map((c) => [c.method, c.url, c.body])).toEqual([
      ['GET', '/api/v1/me/deletion', undefined],
      ['POST', '/api/v1/me/delete', { password: 'hunter2!' }],
      ['POST', '/api/v1/workspaces/7/delete', { password: 'hunter2!' }],
    ]);
  });

  it('turns a wrong password into the invalid_credentials error the dialog words', async () => {
    reply = { status: 401, body: { error: { code: 'invalid_credentials', message: 'Current password is wrong' } } };
    await expect(api.deleteWorkspace(1, 'nope')).rejects.toMatchObject({ status: 401, code: 'invalid_credentials' });
    expect(new ApiError(401, 'invalid_credentials', '')).toBeInstanceOf(Error);
  });

  it('drops a deleted team from the list, and sends you home only when you were inside it', () => {
    A.handleEvent({ type: 'workspace.deleted', workspaceId: null, data: { id: 2 } } as never);
    expect(getState().workspaces.map((w) => w.id)).toEqual([1]);
    expect(assign).not.toHaveBeenCalled();
    A.handleEvent({ type: 'workspace.deleted', workspaceId: null, data: { id: 1 } } as never);
    expect(getState().workspaces).toEqual([]);
    expect(assign).toHaveBeenCalledWith('/');
  });
});
