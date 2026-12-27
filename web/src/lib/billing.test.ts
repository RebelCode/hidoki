import { describe, expect, it } from 'vitest';
import type { BillingInfo } from '../api/types.ts';
import { billingReturnPath, describeBilling, trialDaysLeft } from './billing.ts';

const NOW = 1_800_000_000;
const base: BillingInfo = { enabled: true, status: 'trialing', trialEndsAt: NOW + 9 * 86400, currentPeriodEnd: null, seats: 0, billableMembers: 6, readOnly: false, hasSubscription: false };

describe('describeBilling', () => {
  it('counts trial days left, rounding a partial day up', () => {
    expect(trialDaysLeft(NOW + 86400 * 2 + 5, NOW)).toBe(3);
    expect(trialDaysLeft(NOW - 10, NOW)).toBe(0);
    const v = describeBilling(base, NOW);
    expect(v.label).toBe('Free trial');
    expect(v.detail).toContain('9 days left');
    expect(v.canSubscribe).toBe(true);
    expect(v.canManage).toBe(false);
  });

  it('makes Subscribe the next step for a workspace that never had a trial', () => {
    for (const status of ['incomplete', 'trialing'] as const) {
      const v = describeBilling({ ...base, status, trialEndsAt: null, readOnly: true }, NOW);
      expect(v.label).toBe('Subscribe to get started');
      expect(v.canSubscribe).toBe(true);
      expect(v.canManage).toBe(false);
      expect(v.label + v.detail).not.toMatch(/ended/i);
    }
  });

  it('says 1 day left in the singular', () => {
    expect(describeBilling({ ...base, trialEndsAt: NOW + 3600 }, NOW).detail).toContain('1 day left');
  });

  it('shows a finished trial as read-only with Subscribe', () => {
    const v = describeBilling({ ...base, trialEndsAt: NOW - 86400, readOnly: true }, NOW);
    expect(v.label).toBe('Trial ended');
    expect(v.tone).toBe('bad');
    expect(v.canSubscribe).toBe(true);
  });

  it('offers Manage billing and a renewal date when active', () => {
    const v = describeBilling({ ...base, status: 'active', hasSubscription: true, seats: 6, currentPeriodEnd: NOW + 86400 * 20 }, NOW, 'en-GB');
    expect(v.label).toBe('Active');
    expect(v.detail).toMatch(/^Renews on .*2027/);
    expect(v.canManage).toBe(true);
    expect(v.canSubscribe).toBe(false);
  });

  it('treats past_due inside the grace period as a warning and after it as bad', () => {
    const due: BillingInfo = { ...base, status: 'past_due', hasSubscription: true, seats: 6 };
    expect(describeBilling(due, NOW).tone).toBe('warn');
    expect(describeBilling({ ...due, readOnly: true }, NOW).tone).toBe('bad');
    expect(describeBilling(due, NOW).canManage).toBe(true);
  });

  it('names the date a past_due workspace turns read-only when the server sends it, and falls back without it', () => {
    const due: BillingInfo = { ...base, status: 'past_due', hasSubscription: true, seats: 6 };
    const withDate = describeBilling({ ...due, readOnlyAt: NOW + 4 * 86400 }, NOW, 'en-GB').detail;
    expect(withDate).toMatch(/ by \d{2}\/\d{2}\/\d{4} to keep the workspace fully active\.$/);
    expect(describeBilling({ ...due, readOnlyAt: null }, NOW).detail).toBe('Update the payment method in Manage billing to keep the workspace fully active.');
    expect(describeBilling(due, NOW).detail).not.toContain(' by ');
  });

  it('lets a canceled workspace subscribe again but not open the portal', () => {
    const v = describeBilling({ ...base, status: 'canceled', hasSubscription: true, readOnly: true }, NOW);
    expect(v.canSubscribe).toBe(true);
    expect(v.canManage).toBe(false);
  });

  it('never blames the user or uses an em dash', () => {
    const statuses = ['trialing', 'active', 'past_due', 'canceled', 'unpaid', 'incomplete'] as const;
    for (const status of statuses) {
      const v = describeBilling({ ...base, status, readOnly: true, hasSubscription: true }, NOW);
      expect(v.label + v.detail).not.toMatch(/—|you failed|your fault/i);
    }
  });
});

describe('billingReturnPath', () => {
  const workspaces = [{ id: 3, role: 'USER' as const }, { id: 7, role: 'ADMIN' as const }];

  it('passes the checkout result to the workspace that started the checkout', () => {
    expect(billingReturnPath(workspaces, '?checkout=success&workspace=3')).toBe('/w/3/settings/billing?checkout=success');
    expect(billingReturnPath(workspaces, '?workspace=7&checkout=cancel')).toBe('/w/7/settings/billing?checkout=cancel');
    expect(billingReturnPath(workspaces, '?workspace=7&checkout=other')).toBe('/w/7/settings/billing');
  });

  it('never applies a checkout result to a workspace it was not for', () => {
    expect(billingReturnPath(workspaces, '?checkout=success&workspace=999')).toBe('/');
    expect(billingReturnPath(workspaces, '?checkout=success&workspace=')).toBe('/');
    expect(billingReturnPath(workspaces, '?checkout=success')).toBe('/w/7/settings/billing');
  });

  it('opens a workspace you run when the return names none, as the billing portal does', () => {
    expect(billingReturnPath(workspaces, '')).toBe('/w/7/settings/billing');
    expect(billingReturnPath([{ id: 3, role: 'USER' }], '')).toBe('/w/3/settings/billing');
    expect(billingReturnPath([], '')).toBe('/');
  });
});
