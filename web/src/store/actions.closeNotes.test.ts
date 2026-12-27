import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setTransport } from '../api/client.ts';
import * as A from './actions.ts';
import { initialState } from './state.ts';
import { getState, setState } from './store.ts';

const calls: { method: string; url: string }[] = [];
let reply: { status: number; body: unknown } = { status: 201, body: {} };

setTransport({
  fetch: async (url, init) => {
    calls.push({ method: init.method ?? 'GET', url });
    return new Response(JSON.stringify(reply.body), { status: reply.status });
  },
});

beforeEach(() => {
  calls.length = 0;
  reply = { status: 201, body: { object: 'notion_page', url: 'https://www.notion.so/p', title: 'T', drafted: 'text', note: null } };
  vi.stubGlobal('window', { location: { assign: vi.fn() }, addEventListener: () => {}, removeEventListener: () => {} });
  A.resetSession('authed');
  setState((s) => ({ ...initialState(), ...s, auth: 'authed', wsId: 1 }));
});
afterEach(() => vi.unstubAllGlobals());

describe('saving notes to Notion after a close', () => {
  it('posts to the Notion route of the thread and says where the notes went', async () => {
    expect(await A.saveNotesToNotion(5, 'Team notes')).toBe(true);
    expect(calls).toEqual([{ method: 'POST', url: '/api/v1/threads/5/notion' }]);
    expect(getState().toasts.at(-1)?.message).toBe('Saved notes to Team notes.');
    expect(getState().toasts.at(-1)?.tone).not.toBe('error');
  });

  it('keeps the thread closed and shows an error toast with a retry when Notion refuses', async () => {
    reply = { status: 409, body: { error: { code: 'integration_not_configured', message: 'No Notion page is set for this channel.' } } };
    expect(await A.saveNotesToNotion(5, 'Team notes')).toBe(false);
    const last = getState().toasts.at(-1)!;
    expect(last.tone).toBe('error');
    expect(last.message).toContain("The thread is closed, but the notes weren't saved to Notion.");
    expect(last.message).toContain('No Notion page is set for this channel.');
    expect(last.action).toBeTypeOf('function');
  });
});
