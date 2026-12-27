import { useState } from 'react';
import { Link, useParams } from 'react-router';
import { api } from '../../api/client.ts';
import type { Id, WebhookDelivery } from '../../api/types.ts';
import { errorMessage, toast } from '../../store/actions.ts';
import { useStore } from '../../store/store.ts';
import { ResourceView, Section, useResource } from '../settings/common.tsx';
import { grantSummary, typeLabel } from './webhooks.ts';
import { joinList, t, intlLocale } from '../../i18n/index.ts';
import { getTimeFormat, hour12For } from '../../lib/prefs.ts';
import { formatDay } from '../../lib/time.ts';

const STATUS_LABEL: Record<WebhookDelivery['status'], string> = { get pending() { return t('admin.webhookDeliveries.pending'); }, get delivered() { return t('admin.webhookDeliveries.delivered'); }, get failed() { return t('admin.webhookDeliveries.failed'); }, get dropped() { return t('admin.webhookDeliveries.notSent'); } };

// Why a delivery was dropped rather than sent, in words.
const DROP_REASON: Record<string, string> = {
  get unauthorized() { return t('admin.webhookDeliveries.drop.unauthorized'); },
  get endpoint_disabled() { return t('admin.webhookDeliveries.drop.endpoint_disabled'); },
  get event_gone() { return t('admin.webhookDeliveries.drop.event_gone'); },
  get object_gone() { return t('admin.webhookDeliveries.drop.object_gone'); },
  get object_moved() { return t('admin.webhookDeliveries.drop.object_moved'); },
  get duplicate() { return t('admin.webhookDeliveries.drop.duplicate'); },
  get system_row() { return t('admin.webhookDeliveries.drop.system_row'); },
};

const when = (at: number) => formatDay(at) + ', ' + new Date(at * 1000).toLocaleTimeString(intlLocale(), { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: hour12For(getTimeFormat()) });

function outcome(d: WebhookDelivery): string {
  if (d.status === 'dropped') return DROP_REASON[d.lastError ?? ''] ?? d.lastError ?? t('admin.webhookDeliveries.notSent');
  if (d.status === 'pending') return d.nextAttemptAt ? t('admin.webhookDeliveries.nextAttempt', { when: when(d.nextAttemptAt) }) : t('admin.webhookDeliveries.queued');
  const code = d.lastStatus != null ? t('admin.webhookDeliveries.http', { status: d.lastStatus }) : '';
  return [code, d.status === 'failed' && d.lastError && d.lastError !== code ? d.lastError : ''].filter(Boolean).join(' · ') || '—';
}

// Why the server turned the endpoint off.
const OFF_REASON: Record<string, string> = {
  get gone() { return t('admin.webhookDeliveries.off.gone'); },
  get failing() { return t('admin.webhookDeliveries.off.failing'); },
  get inactive() { return t('admin.webhookDeliveries.off.inactive'); },
  get credential_revoked() { return t('admin.webhookDeliveries.off.credential_revoked'); },
  get credential_expired() { return t('admin.webhookDeliveries.off.credential_expired'); },
};

type Page = { data: WebhookDelivery[]; nextCursor: string | null };

export function WebhookDeliveries({ ws }: { ws: Id }) {
  const id = Number(useParams().endpointId);
  const channels = useStore((s) => s.channels);
  const users = useStore((s) => s.users);
  const endpoint = useResource(() => api.webhookEndpoint(id), [id]);
  const r = useResource<Page>(() => api.webhookDeliveries(id), [id]);
  const [busy, setBusy] = useState<Id | 'test' | null>(null);
  const [more, setMore] = useState(false);
  const replace = (d: WebhookDelivery) => r.set((cur) => ({ ...cur, data: cur.data.map((x) => (x.id === d.id ? d : x)) }));
  const redeliver = async (d: WebhookDelivery) => {
    setBusy(d.id);
    try {
      replace(await api.redeliverWebhook(d.id));
      toast({ message: t('admin.webhookDeliveries.queuedToSendAgain') });
    } catch (err) {
      toast({ message: errorMessage(err) });
    } finally {
      setBusy(null);
    }
  };
  const test = async () => {
    setBusy('test');
    try {
      const d = await api.testWebhookEndpoint(id);
      r.set((cur) => ({ ...cur, data: [d, ...cur.data] }));
      toast({ message: t('admin.webhookDeliveries.testEventQueued') });
    } catch (err) {
      toast({ message: errorMessage(err) });
    } finally {
      setBusy(null);
    }
  };
  const loadMore = async () => {
    const cursor = r.data?.nextCursor;
    if (!cursor) return;
    setMore(true);
    try {
      const next = await api.webhookDeliveries(id, cursor);
      r.set((cur) => ({ data: [...cur.data, ...next.data], nextCursor: next.nextCursor }));
    } catch (err) {
      toast({ message: errorMessage(err) });
    } finally {
      setMore(false);
    }
  };
  const ep = endpoint.data;
  return (
    <div className="stack-l">
      <Link className="back-link" to={`/w/${ws}/settings/integrations`}>{t('admin.webhookDeliveries.integrations')}</Link>
      <Section title={t('admin.webhookDeliveries.deliveries')}
        description={ep ? <><span className="mono">{ep.url}</span><br />{joinList(ep.types.map(typeLabel))} · {grantSummary(ep, (cid) => channels[cid]?.name ?? t('admin.integrations.channelFallback'), (uid) => users[uid]?.name ?? t('lists.someone'))}{ep.kind === 'legacy' ? t('admin.webhookDeliveries.legacySignature') : ''}</> : undefined}
        action={ep?.status === 'enabled' && ep.kind !== 'twist' ? <button type="button" className="btn btn-s" onClick={test} disabled={busy === 'test'}>{busy === 'test' ? t('admin.webhookDeliveries.sending') : t('admin.webhookDeliveries.sendTestEvent')}</button> : undefined}>
        {ep?.status === 'disabled' && <p className="banner banner-info">{t('admin.webhookDeliveries.thisWebhookIsTurned')}{ep.disabledReason ? t('admin.webhookDeliveries.because', { value: OFF_REASON[ep.disabledReason] ?? ep.disabledReason.replace(/_/g, ' ') }) : ''}{t('admin.webhookDeliveries.soNothingIsSent')}</p>}
        <ResourceView r={r} skeleton={4}>
          {(page) => page.data.length ? (
            <ul className="rows">
              {page.data.map((d) => (
                <li key={d.id} className="item-row">
                  <span className={'delivery-status is-' + d.status}>{STATUS_LABEL[d.status]}</span>
                  <div className="item-main">
                    <span className="item-title">{typeLabel(d.eventType)}</span>
                    <span className="muted small">
                      {when(d.updatedAt)} · {t('admin.webhookDeliveries.attemptCount', { count: d.attempt })} · {outcome(d)}
                    </span>
                    <code className="muted small truncate" title="webhook-id">{d.eventId}</code>
                  </div>
                  {d.status !== 'pending' && ep?.status === 'enabled' && (
                    <div className="item-actions">
                      <button type="button" className="btn btn-s" onClick={() => redeliver(d)} disabled={busy === d.id}>{busy === d.id ? t('admin.webhookDeliveries.queuing') : t('admin.webhookDeliveries.sendAgain')}</button>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          ) : <p className="muted small">{t('admin.webhookDeliveries.nothingSentYetDeliveries')}</p>}
        </ResourceView>
        {r.data?.nextCursor && <div className="row"><button type="button" className="btn" onClick={loadMore} disabled={more}>{more ? t('admin.webhookDeliveries.loading') : t('admin.webhookDeliveries.loadMore')}</button></div>}
      </Section>
    </div>
  );
}
