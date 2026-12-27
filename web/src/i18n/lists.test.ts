import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Approval, Credential, WebhookEndpoint } from '../api/types.ts';
import { notifySummary } from '../lib/notify.ts';
import { approversText } from '../views/approvals.ts';
import { grantSummary } from '../views/admin/webhooks.ts';
import { channelSummary, passwordResetLead } from '../views/settings/credentials.ts';
import { formatList, joinList, setLocale } from './index.ts';

// Test-only catalogs: any English word left in the output was joined in by code, not by a translator.
vi.mock('./locales/de.ts', () => ({
  default: {
    'approvals.anyAdminLower': 'jeder Admin',
    'admin.webhooks.conversationCount_one': '{count} Unterhaltung',
    'settings.credentials.agentKeysCreated_other': '{count} Agent-Schlüssel',
    'settings.credentials.webhookEndpointsSetUp_one': '{count} Webhook-Endpunkt',
    'settings.credentials.keysAndHooksStoppedToo': ' Auch {keys} und {hooks} gehen nicht mehr.',
    'settings.credentials.youReSignedOut': 'Abgemeldet.{extra}{logins}',
  },
}));
vi.mock('./locales/ja.ts', () => ({ default: { 'i18n.listSeparator': '、' } }));

afterEach(async () => {
  await setLocale('en');
});

describe('lists follow the chosen language', () => {
  it('keeps English lists without an Oxford comma', () => {
    expect(formatList(['Ada', 'Leads', 'any admin'], 'disjunction')).toBe('Ada, Leads or any admin');
    expect(formatList(['A', 'B', 'C'])).toBe('A, B and C');
    expect(joinList(['#dev', '#ops'])).toBe('#dev, #ops');
  });

  it('joins approvers, webhook grants and reset notes with German words', async () => {
    await setLocale('de');
    const approvers = { approvers: { users: [2], groups: [5], admins: true } } as Pick<Approval, 'approvers'>;
    expect(approversText(approvers, () => 'Ada', () => 'Leads')).toBe('Ada, Leads oder jeder Admin');
    const ep = { kind: 'workspace', channelIds: [1], conversationIds: [9] } as WebhookEndpoint;
    expect(grantSummary(ep, () => 'dev', () => 'Ada')).toBe('#dev und 1 Unterhaltung');
    expect(passwordResetLead({ ok: true, agentKeysRevoked: 2, webhookEndpointsDisabled: 1 })).toBe('Abgemeldet. Auch 2 Agent-Schlüssel und 1 Webhook-Endpunkt gehen nicht mehr.');
  });

  it('separates plain lists the Japanese way', async () => {
    await setLocale('ja');
    const names = new Map([[5, 'general'], [6, 'dev']]);
    expect(channelSummary({ channelIds: [5, 6] } as Pick<Credential, 'channelIds'>, names)).toBe('#general、#dev');
    expect(notifySummary({ mode: 'custom', userIds: [2], groupIds: [9] }, 'x', { users: (id) => 'U' + id, groups: (id) => 'G' + id })).toBe('G9、U2');
    expect(formatList(['A', 'B', 'C'])).toBe('A、B、C');
  });
});
