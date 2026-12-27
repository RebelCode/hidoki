import type { BillingInfo, Workspace } from '../api/types.ts';
import { t } from '../i18n/index.ts';
import { formatDay } from './time.ts';

export const readOnlyMessage = (): string => t('billing.readOnly');

// Where Stripe's return to /settings/billing lands. A checkout result only goes to the workspace that
// started the checkout; a return that names no workspace (the billing portal's) opens one you run.
export function billingReturnPath(workspaces: Pick<Workspace, 'id' | 'role'>[], search: string): string {
  const params = new URLSearchParams(search);
  const requested = params.get('workspace');
  if (requested !== null) {
    const ws = workspaces.find((w) => String(w.id) === requested);
    if (!ws) return '/';
    const checkout = params.get('checkout');
    return `/w/${ws.id}/settings/billing` + (checkout === 'success' || checkout === 'cancel' ? '?checkout=' + checkout : '');
  }
  const target = workspaces.find((w) => w.role === 'ADMIN') ?? workspaces[0];
  return target ? `/w/${target.id}/settings/billing` : '/';
}

export interface BillingView {
  label: string;
  detail: string;
  tone: 'ok' | 'info' | 'warn' | 'bad';
  canSubscribe: boolean;
  canManage: boolean;
}

export function trialDaysLeft(trialEndsAt: number, now: number = Date.now() / 1000): number {
  return Math.max(0, Math.ceil((trialEndsAt - now) / 86400));
}

const day = (at: number, _locale?: string): string => formatDay(at);
const shortDay = day;

export function describeBilling(b: BillingInfo, now: number = Date.now() / 1000, locale?: string): BillingView {
  const canManage = b.hasSubscription && b.status !== 'canceled';
  const canSubscribe = !b.hasSubscription || b.status === 'canceled';
  const renews = b.currentPeriodEnd ? t('billing.renewsOn', { date: day(b.currentPeriodEnd, locale) }) : '';
  const noPlan: BillingView = { label: t('billing.subscribeToStart'), detail: t('billing.noPlanYet'), tone: 'info', canSubscribe, canManage };
  switch (b.status) {
    case 'trialing': {
      if (b.hasSubscription) return { label: t('billing.active'), detail: renews, tone: 'ok', canSubscribe, canManage };
      const end = b.trialEndsAt;
      if (end === null) return noPlan;
      const left = trialDaysLeft(end, now);
      if (b.readOnly || left === 0) {
        return { label: t('billing.trialEnded'), detail: t('billing.trialEndedDetail'), tone: 'bad', canSubscribe, canManage };
      }
      return { label: t('billing.freeTrial'), detail: t('billing.trialDaysLeft', { count: left }), tone: 'info', canSubscribe, canManage };
    }
    case 'active':
      return { label: t('billing.active'), detail: renews, tone: 'ok', canSubscribe, canManage };
    case 'past_due':
      return {
        label: t('billing.paymentFailed'),
        detail: b.readOnly
          ? t('billing.pastDueReadOnly')
          : b.readOnlyAt
            ? t('billing.pastDueBy', { date: shortDay(b.readOnlyAt, locale) })
            : t('billing.pastDue'),
        tone: b.readOnly ? 'bad' : 'warn',
        canSubscribe,
        canManage,
      };
    case 'unpaid':
      return { label: t('billing.overdue'), detail: t('billing.overdueDetail'), tone: 'bad', canSubscribe, canManage };
    case 'incomplete':
      return b.hasSubscription
        ? { label: t('billing.setupNotFinished'), detail: t('billing.setupNotFinishedDetail'), tone: 'bad', canSubscribe, canManage }
        : noPlan;
    case 'comp':
      return { label: t('billing.complimentary'), detail: t('billing.complimentaryDetail'), tone: 'ok', canSubscribe: false, canManage: false };
    case 'canceled':
      return { label: t('billing.ended'), detail: t('billing.endedDetail'), tone: 'bad', canSubscribe, canManage };
  }
}
