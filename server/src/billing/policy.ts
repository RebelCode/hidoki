import type { WorkspaceRow } from '../db/rows.ts';

// comp is set by an operator (cli.ts billing-comp), never by Stripe: the workspace is never billed and never read-only.
export type BillingStatus = 'trialing' | 'active' | 'past_due' | 'canceled' | 'unpaid' | 'incomplete' | 'comp';

export const DAY = 86400;

export function mapStripeStatus(status: unknown): BillingStatus | null {
  switch (status) {
    case 'trialing': return 'trialing';
    case 'active': return 'active';
    case 'past_due': return 'past_due';
    case 'canceled':
    case 'incomplete_expired': return 'canceled';
    case 'unpaid':
    case 'paused': return 'unpaid';
    case 'incomplete': return 'incomplete';
    default: return null;
  }
}

export function readOnlyAt(w: WorkspaceRow, graceDays: number, nowSec: number): number | null {
  if (isReadOnly(w, graceDays, nowSec)) return null;
  if (w.billing_status === 'past_due' && w.past_due_since !== null) return w.past_due_since + graceDays * DAY;
  if (w.billing_status === 'trialing' && !w.stripe_subscription_id) return w.trial_ends_at;
  return null;
}

export function isReadOnly(w: WorkspaceRow, graceDays: number, nowSec: number): boolean {
  switch (w.billing_status) {
    case 'comp': return false;
    case 'trialing': return !w.stripe_subscription_id && w.trial_ends_at !== null && nowSec >= w.trial_ends_at;
    case 'incomplete': return w.trial_ends_at !== null && nowSec >= w.trial_ends_at;
    case 'canceled':
    case 'unpaid': return true;
    case 'past_due': return w.past_due_since !== null && nowSec > w.past_due_since + graceDays * DAY;
    default: return false;
  }
}