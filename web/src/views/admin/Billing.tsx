import { useEffect, useRef, useState } from 'react';
import { Navigate, useSearchParams } from 'react-router';
import { api } from '../../api/client.ts';
import type { BillingInfo, Id } from '../../api/types.ts';
import { intlLocale, t } from '../../i18n/index.ts';
import { describeBilling } from '../../lib/billing.ts';
import { errorMessage } from '../../store/actions.ts';
import { refreshWorkspaces } from '../../store/billing.ts';
import { ResourceView, Section, useResource, type Resource } from '../settings/common.tsx';

const POLL_MS = 2000;
const POLL_LIMIT = 15;

type Checkout = 'idle' | 'confirming' | 'done' | 'slow';

function useCheckoutReturn(r: Resource<BillingInfo | null>): Checkout {
  const [params, setParams] = useSearchParams();
  const returned = useRef(params.get('checkout'));
  const [state, setState] = useState<Checkout>(returned.current === 'success' ? 'confirming' : 'idle');
  const subscribed = r.data?.hasSubscription === true;
  const reload = useRef(r.reload);
  reload.current = r.reload;

  useEffect(() => {
    if (returned.current) setParams({}, { replace: true });
  }, [setParams]);

  useEffect(() => {
    if (state !== 'confirming') return;
    if (subscribed) {
      void refreshWorkspaces().catch(() => {});
      setState('done');
      return;
    }
    let polls = 0;
    const timer = setInterval(() => {
      polls++;
      if (polls > POLL_LIMIT) {
        clearInterval(timer);
        setState('slow');
        return;
      }
      reload.current();
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [state, subscribed]);

  return state;
}

const notice = (checkout: Exclude<Checkout, 'idle'>): string =>
  checkout === 'confirming' ? t('billing.confirming') : checkout === 'done' ? t('billing.subscribed') : t('billing.stillConfirming');

function BillingCard({ ws, b, checkout }: { ws: Id; b: BillingInfo; checkout: Checkout }) {
  const view = describeBilling(b, undefined, intlLocale());
  const [busy, setBusy] = useState<'checkout' | 'portal' | null>(null);
  const [error, setError] = useState('');
  const go = async (kind: 'checkout' | 'portal') => {
    setBusy(kind);
    setError('');
    try {
      const { url } = kind === 'checkout' ? await api.billingCheckout(ws) : await api.billingPortal(ws);
      window.location.assign(url);
    } catch (e) {
      setError(errorMessage(e));
      setBusy(null);
    }
  };
  const covered = b.hasSubscription && b.status !== 'canceled' && b.seats > 0;
  return (
    <Section title={t('billing.title')} description={t('billing.description')}>
      {checkout !== 'idle' && <p className="billing-notice" role="status">{notice(checkout)}</p>}
      <div className="billing-status" data-tone={view.tone}>
        <span className="billing-dot" aria-hidden="true" />
        <div>
          <p className="billing-label">{view.label}</p>
          {view.detail && <p className="muted">{view.detail}</p>}
        </div>
      </div>
      <dl className="billing-facts">
        <div>
          <dt>{t('billing.seatsOnPlan')}</dt>
          <dd>{covered ? b.seats : t('billing.notSubscribed')}</dd>
        </div>
        <div>
          <dt>{t('billing.membersUsingSeat')}</dt>
          <dd>{b.billableMembers}</dd>
        </div>
      </dl>
      {view.canSubscribe && !covered && b.billableMembers > 0 && (
        <p className="muted small">{t('billing.checkoutStartsWith', { count: b.billableMembers })}</p>
      )}
      <div className="row billing-actions">
        {view.canSubscribe && (
          <button type="button" className="btn btn-primary btn-l" onClick={() => void go('checkout')} disabled={busy !== null} aria-busy={busy === 'checkout'}>
            {busy === 'checkout' ? t('billing.openingCheckout') : t('billing.subscribe')}
          </button>
        )}
        {view.canManage && (
          <button type="button" className="btn btn-l" onClick={() => void go('portal')} disabled={busy !== null} aria-busy={busy === 'portal'}>
            {busy === 'portal' ? t('billing.opening') : t('billing.manage')}
          </button>
        )}
      </div>
      {error && <p className="billing-error" role="alert">{t('billing.errorTryAgain', { error })}</p>}
    </Section>
  );
}

export function Billing({ ws, r }: { ws: Id; r: Resource<BillingInfo | null> }) {
  const checkout = useCheckoutReturn(r);
  return (
    <ResourceView r={r} skeleton={2}>
      {(b) => (b === null ? <Navigate to={`/w/${ws}/settings`} replace /> : <BillingCard ws={ws} b={b} checkout={checkout} />)}
    </ResourceView>
  );
}

export function BillingPane({ ws }: { ws: Id }) {
  const r = useResource(() => api.billing(ws), [ws]);
  return <Billing ws={ws} r={r} />;
}
