import { beforeEach, describe, expect, it } from 'vitest';
import { setTransport } from '../api/client.ts';
import type { Conversation } from '../api/types.ts';
import { reopenedConversation } from '../lib/directChat.ts';
import * as A from './actions.ts';
import { initialState } from './state.ts';
import { setState } from './store.ts';

const conv = (id: number, over: Partial<Conversation> = {}): Conversation => ({
  id, workspaceId: 1, userIds: [9, 2], private: true, lastActiveAt: id, lastObjIndex: -1, lastReadObjIndex: -1, ...over,
});

let answer: () => Response;
setTransport({ fetch: async () => answer() });

const seed = (...list: Conversation[]) => setState(() => ({
  ...initialState(), auth: 'authed' as const, wsId: 1, me: { id: 9, email: 'me@example.com', name: 'Me', shortName: 'Me' },
  conversations: Object.fromEntries(list.map((c) => [c.id, c])),
}));

describe('which chat opens for a set of people', () => {
  beforeEach(() => A.resetSession('authed'));

  it('asks the server even when this page already holds a chat with them', async () => {
    seed(conv(1));
    answer = () => new Response(JSON.stringify({ conversation: conv(7, { lastObjIndex: 3 }) }), { status: 200 });
    expect((await A.startConversation([2])).id).toBe(7);
  });

  it('opens the chat it has by the same rule when the server refuses', async () => {
    seed(conv(1), conv(2, { private: false, lastObjIndex: 40 }), conv(3, { lastObjIndex: 5 }), conv(4, { title: 'Plans', lastObjIndex: 90 }));
    answer = () => new Response(JSON.stringify({ error: { code: 'forbidden', message: 'no' } }), { status: 403 });
    expect((await A.startConversation([2])).id).toBe(3);
    await expect(A.startConversation([5])).rejects.toThrow();
  });

  it('ranks private, then posts, then history, then age', () => {
    const pick = (...list: Conversation[]) => reopenedConversation(list, 1, [9, 2])?.id;
    expect(pick(conv(1, { private: false, lastObjIndex: 8 }), conv(2))).toBe(2);
    expect(pick(conv(1), conv(2, { lastObjIndex: 0 }))).toBe(2);
    expect(pick(conv(1, { lastObjIndex: 0 }), conv(2, { lastObjIndex: 6 }))).toBe(2);
    expect(pick(conv(2), conv(1))).toBe(1);
    expect(pick(conv(1, { userIds: [9, 2, 3] }))).toBeUndefined();
  });
});
