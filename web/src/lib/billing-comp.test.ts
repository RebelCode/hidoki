import { describe, expect, it } from 'vitest';
import type { BillingInfo } from '../api/types.ts';
import { describeBilling } from './billing.ts';

const comp: BillingInfo = {
  enabled: true, status: 'comp', trialEndsAt: null, currentPeriodEnd: null, seats: 0, billableMembers: 3, readOnly: false, readOnlyAt: null, hasSubscription: false,
};

describe('describeBilling for a complimentary workspace', () => {
  it('shows it as active with nothing to buy or manage', () => {
    const v = describeBilling(comp, 1_700_000_000);
    expect(v.label).toBe('Complimentary');
    expect(v.tone).toBe('ok');
    expect(v.canSubscribe).toBe(false);
    expect(v.canManage).toBe(false);
  });
});
