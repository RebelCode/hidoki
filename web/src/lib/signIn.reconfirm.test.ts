import { describe, expect, it } from 'vitest';
import { api, setTransport } from '../api/client.ts';
import { reconfirmProviders } from './signIn.ts';

const calls: unknown[] = [];
setTransport({
  fetch: async (_url, init) => {
    calls.push(typeof init.body === 'string' ? JSON.parse(init.body) : undefined);
    return new Response('{}', { status: 200 });
  },
});

describe('confirming a deletion without a password', () => {
  it('names the logins to sign in again with only when the account has no password', () => {
    const login = { email: 'a@example.com', connectedAt: 1, lastUsedAt: null };
    expect(reconfirmProviders({ available: ['google'], hasPassword: false, logins: [{ provider: 'google', ...login }] })).toEqual(['google']);
    expect(reconfirmProviders({ available: ['google'], hasPassword: true, logins: [{ provider: 'google', ...login }] })).toBeNull();
    expect(reconfirmProviders(null)).toBeNull();
  });

  it('sends no password field when there is none', async () => {
    calls.length = 0;
    await api.deleteAccount();
    await api.deleteWorkspace(3);
    expect(calls).toEqual([{}, {}]);
  });
});
