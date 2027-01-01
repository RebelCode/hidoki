import { useState } from 'react';
import { BRAND } from '../../brand.ts';
import { toast } from '../../store/actions.ts';
import { Icon } from '../../ui/Icon.tsx';
import { EmptyState } from '../ListStates.tsx';
import { ConfirmDialog, ResourceView, Section, formatDate, useResource } from './common.tsx';
import { accessText, appSubtitle, disconnectApp, listConnectedApps, resourceText, workspaceText, type ConnectedApp } from './connectedApps.ts';
import { t } from '../../i18n/index.ts';

export function ConnectedApps() {
  const r = useResource(() => listConnectedApps(), []);
  const [revoking, setRevoking] = useState<ConnectedApp | null>(null);
  const revoke = async (a: ConnectedApp) => {
    await disconnectApp(a.id);
    r.set((cur) => cur.filter((x) => x.id !== a.id));
    setRevoking(null);
    toast({ message: t('settings.connectedApps.disconnected', { name: a.app.name }) });
  };
  return (
    <Section title={t('settings.connectedApps.connectedApps')} description={<>{t('settings.connectedApps.appsYouVeAllowed', { name: BRAND.name })}</>}>
      <ResourceView r={r}>
        {(apps) => apps.length ? (
          <ul className="rows">
            {apps.map((a) => {
              const sub = appSubtitle(a);
              return (
                <li key={a.id} className="item-row">
                  <Icon name="lock" />
                  <div className="item-main">
                    <span className="item-title">{a.app.name}{sub && <span className="muted small"> · {sub}</span>}</span>
                    <span className="small">{accessText(a)}</span>
                    <span className="muted small">{resourceText(a)} · {workspaceText(a)}{!a.agent ? '' : a.agent.ai === false ? t('settings.connectedApps.asTheApp', { name: a.agent.name }) : t('settings.connectedApps.asTheAgent', { name: a.agent.name })}{a.channelIds ? ' · ' + t('settings.connectedApps.channelCount', { count: a.channelIds.length }) : ''}</span>
                    <span className="muted small">{t('settings.connectedApps.connectedLastUsed', { date: formatDate(a.createdAt) })} {a.lastUsedAt ? formatDate(a.lastUsedAt) : t('settings.connectedApps.never')}</span>
                  </div>
                  <button type="button" className="btn btn-s btn-quiet-danger" onClick={() => setRevoking(a)}>{t('settings.connectedApps.revoke')}</button>
                </li>
              );
            })}
          </ul>
        ) : (
          <EmptyState title={t('settings.connectedApps.noConnectedApps')}>{t('settings.connectedApps.whenYouAllowAn')}</EmptyState>
        )}
      </ResourceView>
      <ConfirmDialog
        open={!!revoking}
        title={t('settings.connectedApps.revoke2', { value: revoking?.app.name ?? t('settings.connectedApps.thisApp') })}
        confirmLabel={t('settings.connectedApps.revoke')}
        danger
        onConfirm={() => (revoking ? revoke(revoking) : undefined)}
        onClose={() => setRevoking(null)}
      >
        {t('settings.connectedApps.itLosesAccessRight')}
      </ConfirmDialog>
    </Section>
  );
}
