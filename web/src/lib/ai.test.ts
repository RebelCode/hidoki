import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api/client.ts';
import { MockServer } from '../mock/server.ts';
import * as A from '../store/actions.ts';
import { canSuggest, errorKind } from '../store/followUpSuggestions.ts';
import { initialState } from '../store/state.ts';
import { getState, setState } from '../store/store.ts';
import { aiChange } from '../views/admin/Audit.tsx';
import { butlerOn, summariesOn, workspaceAi } from './ai.ts';

const inboxCalls: string[] = [];
const put = (aiEnabled: boolean | undefined) =>
  setState(() => ({
    ...initialState(), auth: 'authed', wsId: 1, butler: true, summaries: true,
    workspaces: [{ id: 1, name: 'Acme', role: 'ADMIN', aiEnabled }, { id: 2, name: 'Beta', role: 'ADMIN', aiEnabled: true }] as never,
    inbox: { ...initialState().inbox, active: { ids: [], status: 'ready', hasMore: false } },
  }) as never);

beforeEach(() => {
  inboxCalls.length = 0;
  vi.stubGlobal('fetch', async (url: string) => {
    if (String(url).includes('/inbox')) inboxCalls.push(String(url));
    return new Response(JSON.stringify({ threads: [], data: [], nextCursor: null }), { status: 200, headers: { 'content-type': 'application/json' } });
  });
});

describe('the workspace AI switch in the web app', () => {
  it('hides every AI control while the open workspace has it off, whatever another workspace has', () => {
    put(false);
    expect([workspaceAi(getState()), butlerOn(getState()), summariesOn(getState()), canSuggest(getState())]).toEqual([false, false, false, false]);
    put(true);
    expect([workspaceAi(getState()), butlerOn(getState()), summariesOn(getState()), canSuggest(getState())]).toEqual([true, true, true, true]);
  });

  it('follows the server capability on a server that does not send the switch, and never shows AI without a model', () => {
    put(undefined);
    expect(butlerOn(getState())).toBe(true);
    put(true);
    expect(butlerOn({ ...getState(), butler: false })).toBe(false);
  });

  it("takes an admin's change live and lists the inbox again in its new order", async () => {
    put(true);
    A.handleEvent({ type: 'workspace.updated', workspaceId: 1, data: { id: 1, name: 'Acme', aiEnabled: false } } as never);
    expect(butlerOn(getState())).toBe(false);
    await vi.waitFor(() => expect(inboxCalls.length).toBeGreaterThan(0));
    const listed = inboxCalls.length;
    A.handleEvent({ type: 'workspace.updated', workspaceId: 1, data: { id: 1, name: 'Acme Ltd', aiEnabled: false } } as never);
    A.handleEvent({ type: 'workspace.updated', workspaceId: 2, data: { id: 2, name: 'Beta', aiEnabled: false } } as never);
    await new Promise((r) => setTimeout(r, 20));
    expect(inboxCalls.length).toBe(listed);
  });

  it('says AI is off, in the reader\'s language, when the server refuses a call', () => {
    const e = new ApiError(403, 'ai_off', 'server text');
    expect(A.errorMessage(e)).toBe('AI is off for this workspace. An admin can turn it on in the workspace settings.');
    expect(errorKind(e)).toBe('aiOff');
  });

  it('reads the change out of the audit log', () => {
    const on = { operationId: 'updateWorkspace', detail: { aiEnabled: true, provider: { host: 'api.anthropic.com' } } };
    expect(aiChange(on)).toBe(' · AI on, sent to api.anthropic.com');
    expect(aiChange({ operationId: 'updateWorkspace', detail: { aiEnabled: false } })).toBe(' · AI off');
    expect(aiChange({ operationId: 'updateWorkspace', detail: null })).toBe('');
    expect(aiChange({ ...on, operationId: 'createThread' })).toBe('');
  });

  it('starts off on the mock server', () => {
    expect(new MockServer().aiEnabled).toBe(false);
  });
});
