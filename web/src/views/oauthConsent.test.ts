import { afterEach, describe, expect, it } from 'vitest';
import { setTransport } from '../api/client.ts';
import { setLocale } from '../i18n/index.ts';
import { decide, decisionFor, fetchConsent, hostOf, scopeGroups } from './oauthConsent.ts';

describe('OAuth consent', () => {
  afterEach(() => setTransport({ fetch: (input, init) => fetch(input, init) }));

  it('groups requested scopes in plain words and keeps unknown ones visible', () => {
    expect(scopeGroups(['threads:read', 'threads:write', 'members:admin'])).toEqual([
      { title: 'Read', scopes: [{ scope: 'threads:read', label: 'Read threads' }] },
      { title: 'Write', scopes: [{ scope: 'threads:write', label: 'Post in threads' }] },
      { title: 'Admin', scopes: [{ scope: 'members:admin', label: 'Manage members' }] },
    ]);
    expect(scopeGroups(['future:thing']).at(-1)).toEqual({ title: 'Other', scopes: [{ scope: 'future:thing', label: 'future:thing' }] });
  });

  it("names users:email, which only an app asks for, next to reading people", () => {
    expect(scopeGroups(['users:read', 'users:email'])).toEqual([
      { title: 'Read', scopes: [{ scope: 'users:read', label: 'Read people' }, { scope: 'users:email', label: "See people's email addresses" }] },
    ]);
  });

  it('groups them the same in another language', async () => {
    const scopes = ['users:read', 'users:email', 'runs:write', 'approvals:request'];
    const names = (groups: ReturnType<typeof scopeGroups>) => groups.map((g) => g.scopes.map((s) => s.scope));
    expect(names(scopeGroups(scopes))).toEqual([['users:read', 'users:email'], ['runs:write', 'approvals:request']]);
    await setLocale('de', false);
    expect(names(scopeGroups(scopes))).toEqual([['users:read', 'users:email'], ['runs:write', 'approvals:request']]);
    expect(scopeGroups(['approvals:request'])[0]!.scopes[0]!.label).toBe('Um Genehmigung bitten');
    await setLocale('en', false);
  });

  it('sends no channel list for every channel, and scopes only when narrowed', () => {
    const requested = ['threads:read', 'threads:write'];
    expect(decisionFor({ workspaceId: 1, channelIds: [], scopes: requested, requested })).toEqual({ approve: true, workspaceId: 1, channelIds: null });
    expect(decisionFor({ workspaceId: 1, channelIds: [4], scopes: ['threads:read'], requested }))
      .toEqual({ approve: true, workspaceId: 1, channelIds: [4], scopes: ['threads:read'] });
    expect(decisionFor({ workspaceId: null, channelIds: [], scopes: requested, requested })).toEqual({ approve: true, workspaceId: null, channelIds: null });
  });

  it('passes the authorization request through untouched', async () => {
    const calls: { url: string; body: unknown }[] = [];
    setTransport({
      fetch: async (url, init) => {
        calls.push({ url, body: init.body ? JSON.parse(String(init.body)) : null });
        return new Response(JSON.stringify({ redirectTo: 'https://app.example/cb?code=x' }), { status: 200 });
      },
    });
    const search = '?response_type=code&client_id=https%3A%2F%2Fapp.example%2Fc.json&scope=threads%3Aread+threads%3Awrite&state=a%26b';
    await fetchConsent(search);
    expect(calls[0]!.url).toBe('/api/v1/oauth/authorization' + search);
    const res = await decide(search, { approve: false });
    expect(res.redirectTo).toBe('https://app.example/cb?code=x');
    expect(calls[1]!.body).toEqual({ request: search.slice(1), approve: false });
  });

  it('shows hosts', () => {
    expect(hostOf('https://claude.ai/oauth/callback')).toBe('claude.ai');
    expect(hostOf('http://localhost:6274/cb')).toBe('localhost:6274');
    expect(hostOf('not a url')).toBe('not a url');
  });
});
