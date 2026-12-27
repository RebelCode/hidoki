import { beforeEach, expect, it } from 'vitest';
import { setTransport } from '../api/client.ts';
import * as A from './actions.ts';
import { initialState } from './state.ts';
import { getState, setState } from './store.ts';

let status = 200;
setTransport({ fetch: async () => new Response(JSON.stringify(status === 200 ? { inbox: 0, messages: 0, channels: {} } : { error: { code: 'x', message: 'Nope' } }), { status }) });

beforeEach(() => {
  A.resetSession('authed');
  status = 200;
  setState(() => ({
    ...initialState(), wsId: 1, me: { id: 9, email: 'me@example.com', name: 'Me', shortName: 'Me' },
    conversations: { 7: { id: 7, workspaceId: 1, title: null, userIds: [9, 2], lastActiveAt: 100, lastObjIndex: 4, lastReadObjIndex: 4 } },
  }));
});

it('remembers a conversation marked unread until it is read or left', async () => {
  expect(A.isKeptUnread(7)).toBe(false);
  await A.markConversationUnread(7, 2);
  expect(A.isKeptUnread(7)).toBe(true);
  await A.markConversationRead(7);
  expect(A.isKeptUnread(7)).toBe(false);
  await A.setConversationRead(7, false);
  expect(A.isKeptUnread(7)).toBe(true);
  A.releaseUnread(7);
  expect(A.isKeptUnread(7)).toBe(false);
});

it('forgets it when the server refuses, and when the session ends', async () => {
  status = 500;
  await A.markConversationUnread(7, 2);
  expect(getState().conversations[7]!.lastReadObjIndex).toBe(4);
  expect(A.isKeptUnread(7)).toBe(false);
  status = 200;
  await A.markConversationUnread(7, 2);
  A.resetSession('authed');
  expect(A.isKeptUnread(7)).toBe(false);
});
