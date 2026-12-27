import { useState } from 'react';
import { api } from '../../api/client.ts';
import type { Id, Report, ReportReason } from '../../api/types.ts';
import { fullDate } from '../../lib/time.ts';
import { errorMessage, toast } from '../../store/actions.ts';
import { Section, ResourceView, useResource } from '../settings/common.tsx';
import { t } from '../../i18n/index.ts';

const reasonLabel = (r: ReportReason) => ({
  spam: t('safety.reasonSpam'), harassment: t('safety.reasonHarassment'), inappropriate: t('safety.reasonInappropriate'), other: t('safety.reasonOther'),
})[r];

const targetLabel = (r: Report) => ({
  thread: t('safety.targetThread'), comment: t('safety.targetComment'), message: t('safety.targetMessage'), user: t('safety.targetUser'),
})[r.targetType];

function whereTo(ws: Id, r: Report): string | null {
  if (r.threadId && r.channelId) return `/w/${ws}/ch/${r.channelId}/t/${r.threadId}`;
  if (r.conversationId) return `/w/${ws}/msg/${r.conversationId}`;
  return null;
}

export function ReportsPane({ ws }: { ws: Id }) {
  const [status, setStatus] = useState<'open' | 'resolved'>('open');
  const [busy, setBusy] = useState<Id | null>(null);
  const r = useResource(() => api.reports(ws, status), [ws, status]);
  const resolve = async (id: Id) => {
    setBusy(id);
    try {
      await api.resolveReport(ws, id);
      r.set((cur) => cur.filter((x) => x.id !== id));
      toast({ message: t('safety.resolved') });
    } catch (e) {
      toast({ tone: 'error', message: errorMessage(e) });
    } finally {
      setBusy(null);
    }
  };
  return (
    <Section title={t('safety.reports')} description={t('safety.reportsHint')}
      action={
        <select className="input" aria-label={t('safety.reportStatus')} value={status} onChange={(e) => setStatus(e.target.value as 'open' | 'resolved')}>
          <option value="open">{t('safety.statusOpen')}</option>
          <option value="resolved">{t('safety.statusResolved')}</option>
        </select>
      }>
      <ResourceView r={r}>
        {(reports) => reports.length === 0 ? (
          <p className="muted">{status === 'open' ? t('safety.noOpenReports') : t('safety.noResolvedReports')}</p>
        ) : (
          <ul className="report-list">
            {reports.map((rep) => {
              const link = whereTo(ws, rep);
              return (
                <li key={rep.id} className="report-item">
                  <div className="report-item-head">
                    <strong>{reasonLabel(rep.reason)} · {targetLabel(rep)}</strong>
                    <span className="muted small">{fullDate(rep.createdAt)}</span>
                  </div>
                  <p className="muted small">{t('safety.reportedBy', { name: rep.reporter.name })}{rep.author ? ' · ' + t('safety.postedBy', { name: rep.author.name }) : ''}</p>
                  {rep.excerpt && <p className="report-excerpt">{rep.excerpt}</p>}
                  {rep.note && <p className="report-excerpt muted">{rep.note}</p>}
                  <div className="report-item-actions">
                    {link && <a className="btn btn-s" href={link}>{t('safety.open')}</a>}
                    {!rep.resolvedAt && <button type="button" className="btn btn-s" disabled={busy === rep.id} onClick={() => void resolve(rep.id)}>{t('safety.markResolved')}</button>}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </ResourceView>
    </Section>
  );
}
