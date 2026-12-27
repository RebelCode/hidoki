import { describe, expect, it } from 'vitest';
import type { Credential } from '../../api/types.ts';
import { ApiError, request, setTransport } from '../../api/client.ts';
import { SCOPES } from '../../../../server/src/auth/credentials.ts';
import { LOCALES, setLocale } from '../../i18n/index.ts';
import { audienceLabel, channelSummary, expiryText, passwordResetLead, scopeLabel, scopeSummary, SCOPE_GROUPS } from './credentials.ts';

const NOW = Date.UTC(2026, 10, 24, 12) / 1000;
const DAY = 86400;
const fmt = (at: number) => new Date(at * 1000).toISOString().slice(0, 10);

const cred = (over: Partial<Credential>): Credential => ({
  object: 'credential', id: 1, kind: 'pat', name: 'ci', scopes: ['threads:read'], channelIds: null, workspaceId: null,
  resources: ['api'], legacy: false, apiVersion: '2026-11-24', createdAt: NOW - DAY, expiresAt: NOW + 89 * DAY, lastUsedAt: null,
  ...over,
});

describe('API token settings', () => {
  it('names the scopes, and legacy tokens as full access', () => {
    expect(scopeSummary(cred({ scopes: ['threads:read', 'threads:write'] }))).toBe('Read threads, Post in threads');
    expect(scopeSummary(cred({ legacy: true, scopes: ['*'] }))).toBe('Full access (legacy)');
    expect(scopeSummary(cred({ scopes: ['made:up'] }))).toBe('made:up');
  });

  it('names every scope there is in plain words, in every language', async () => {
    expect(SCOPES.length).toBeGreaterThan(20);
    for (const locale of LOCALES.map((l) => l.code)) {
      await setLocale(locale, false);
      const labels = SCOPES.map((s) => scopeLabel(s));
      expect(SCOPES.filter((s, i) => labels[i] === s || labels[i]!.includes(':')), locale).toEqual([]);
      expect(new Set(labels).size, locale).toBe(labels.length);
      expect(scopeSummary(cred({ scopes: ['runs:write'] }))).toBe(scopeLabel('runs:write'));
    }
    await setLocale('en', false);
    expect(scopeSummary(cred({ scopes: ['approvals:request', 'runs:write', 'users:email'] }))).toBe("Ask for approval, Take on tasks and report back, See people's email addresses");
  });

  it('shows the audience', () => {
    expect(audienceLabel(['api'])).toBe('REST API');
    expect(audienceLabel(['mcp'])).toBe('MCP');
    expect(audienceLabel(['api', 'mcp'])).toBe('REST API and MCP');
  });

  it('shows the channel allowlist by name', () => {
    const names = new Map([[5, 'general'], [6, 'dev']]);
    expect(channelSummary(cred({}), names)).toBe('All channels you can see');
    expect(channelSummary(cred({ channelIds: [5, 6] }), names)).toBe('#general, #dev');
    expect(channelSummary(cred({ channelIds: [7] }), names)).toBe('1 channel');
  });

  it('shows expiry, no expiry, expired, and the legacy cut-off', () => {
    expect(expiryText(cred({}), NOW, fmt)).toBe('Expires 2027-02-21');
    expect(expiryText(cred({ expiresAt: null }), NOW, fmt)).toBe('Never expires');
    expect(expiryText(cred({ expiresAt: NOW - DAY }), NOW, fmt)).toBe('Expired 2026-11-23');
    expect(expiryText(cred({ legacy: true, scopes: ['*'], expiresAt: NOW + 90 * DAY }), NOW, fmt)).toBe('Stops working 2027-02-22. Replace it with a scoped token.');
  });

  it('offers every grantable read, write and admin scope once', () => {
    const all = SCOPE_GROUPS.flatMap((g) => g.scopes.map((s) => s.scope));
    expect(new Set(all).size).toBe(all.length);
    expect(all).toContain('threads:read');
    expect(all).toContain('members:admin');
    expect(all).not.toContain('approvals:decide');
  });
});

describe('problem+json errors', () => {
  it('reads code and detail from a problem body', async () => {
    setTransport({
      fetch: async () => new Response(JSON.stringify({ type: '/problems/reauth-required', title: 'Sign in again to do this', status: 403, detail: 'Confirm your password to continue', code: 'reauth_required' }), {
        status: 403, headers: { 'content-type': 'application/problem+json' },
      }),
    });
    const err = await request<ApiError>('POST', '/me/credentials', {}).catch((e: ApiError) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.code).toBe('reauth_required');
    expect(err.message).toBe('Confirm your password to continue');
    setTransport({ fetch: (input, init) => globalThis.fetch(input, init) });
  });
});

describe('password reset confirmation', () => {
  it('says which agent keys and webhook endpoints the reset ended', () => {
    expect(passwordResetLead({ ok: true })).toBe("You're signed out everywhere else. Sign in with your new password.");
    expect(passwordResetLead({ ok: true, agentKeysRevoked: 2, webhookEndpointsDisabled: 1 })).toBe(
      "You're signed out everywhere else. Sign in with your new password. The 2 agent keys you created and the 1 webhook endpoint you set up stopped working too; make new ones where you still need them.");
    expect(passwordResetLead({ ok: true, agentKeysRevoked: 1 })).toContain('The 1 agent key you created stopped working too');
  });
});

