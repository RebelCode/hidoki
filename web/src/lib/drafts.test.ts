import { beforeEach, describe, expect, it } from 'vitest';
import { setTransport } from '../api/client.ts';
import { logout } from '../store/actions.ts';
import { initialState } from '../store/state.ts';
import { getState, setState } from '../store/store.ts';
import { draftStorageKey, loadPollDraft, savePollDraft } from './drafts.ts';
import { hasDraft } from './composerBus.ts';
import { rememberFailed } from './failedPosts.ts';

const store = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  get length() { return store.size; },
  key: (i: number) => [...store.keys()][i] ?? null,
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k),
};

setTransport({ fetch: async () => new Response('{}', { status: 200 }) });

const signIn = (id: number) => setState(() => ({ ...initialState(), auth: 'authed', me: { id, email: 'a@example.com', name: 'A', shortName: 'A' } }));

beforeEach(() => {
  store.clear();
  setState(() => initialState());
});

describe('drafts belong to the signed-in user', () => {
  it('keys a draft by user id, so the next user does not see it', () => {
    signIn(7);
    const mine = draftStorageKey('t5');
    store.set(mine, 'half a thought');
    expect(hasDraft('t5')).toBe(true);
    signIn(8);
    expect(draftStorageKey('t5')).not.toBe(mine);
    expect(hasDraft('t5')).toBe(false);
  });

  it('clears unsent drafts and failed posts on sign-out, and leaves other settings alone', async () => {
    signIn(7);
    store.set(draftStorageKey('t5'), 'private reply');
    store.set(draftStorageKey('new-thread-title'), 'private title');
    rememberFailed({ key: 'k1', userId: 7, threadId: 5, input: { content: 'unsent' }, postedAt: 1 });
    store.set('hidoki-theme', 'dark');
    expect([...store.keys()].length).toBe(4);

    await logout();

    expect(getState().me).toBeNull();
    expect([...store.keys()]).toEqual(['hidoki-theme']);
  });
});

describe('a poll waiting in the composer', () => {
  it('is kept beside the text draft, per user, and goes on logout', async () => {
    signIn(7);
    const poll = { question: 'Which day?', options: ['Tue', 'Fri'], multiple: false, anonymous: false, closesAt: null, addToSummary: true };
    savePollDraft('t5', poll);
    expect(loadPollDraft('t5')).toEqual(poll);
    expect(loadPollDraft('t6')).toBeNull();
    signIn(8);
    expect(loadPollDraft('t5')).toBeNull();
    signIn(7);
    savePollDraft('t5', null);
    expect(loadPollDraft('t5')).toBeNull();
    savePollDraft('t5', poll);
    await logout();
    expect([...store.keys()].some((k) => k.endsWith(':poll'))).toBe(false);
  });
});
