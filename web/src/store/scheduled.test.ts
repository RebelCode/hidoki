import { beforeEach, describe, expect, it } from 'vitest';
import { setTransport } from '../api/client.ts';
import type { ScheduledPost } from '../api/types.ts';
import { resetSession } from './actions.ts';
import { updateScheduled } from './scheduled.ts';
import { initialState } from './state.ts';
import { getState, setState } from './store.ts';

const post: ScheduledPost = {
  id: 4, workspaceId: 1, kind: 'comment', channelId: 5, threadId: 1, conversationId: null, title: null, content: 'before', attachments: [],
  recipients: null, groups: null, notifyAudience: null, sendAt: 2_000_000_000, status: 'scheduled', error: null, attempts: 0, createdAt: 1, updatedAt: 1,
} as ScheduledPost;

let status = 200;
setTransport({
  fetch: async () => new Response(JSON.stringify(status === 200 ? { ...post, content: 'after' } : { error: { code: 'x', message: 'Nope' } }), { status }),
});

beforeEach(() => {
  resetSession('authed');
  status = 200;
  setState(() => ({ ...initialState(), wsId: 1, scheduled: { status: 'ready', items: { 4: post } } }));
});

describe('changing a scheduled post', () => {
  it('keeps what the server saved', async () => {
    await updateScheduled(4, { content: 'after' });
    expect(getState().scheduled.items[4]!.content).toBe('after');
  });

  it('says it was already sent, and takes it off the list, when it went out first', async () => {
    status = 404;
    await expect(updateScheduled(4, { content: 'after' })).rejects.toThrow('Already sent');
    expect(getState().scheduled.items[4]).toBeUndefined();
  });

  it('leaves the post alone on any other failure', async () => {
    status = 500;
    await expect(updateScheduled(4, { content: 'after' })).rejects.toThrow('Nope');
    expect(getState().scheduled.items[4]!.content).toBe('before');
  });
});
