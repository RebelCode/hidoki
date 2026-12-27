import { useState } from 'react';
import { NavLink } from 'react-router';
import type { Id } from '../api/types.ts';
import { enterWorkspace } from '../store/actions.ts';
import { openAssignedCount } from '../store/followUps.ts';
import { useStore } from '../store/store.ts';
import { Icon } from '../ui/Icon.tsx';
import { t } from '../i18n/index.ts';
import { CreateChannelDialog } from './ChannelDialogs.tsx';
import { ChannelBrowser } from './lazyDialogs.ts';
import { EmptyState, ErrorState, Loading } from './ListStates.tsx';
import { PhoneLogo, PhoneTopActions } from './PageTop.tsx';
import { useShell } from './shellContext.ts';
import { sidebarText } from './channelText.ts';
import { ChannelSections, Count, useAlertsUnread, useMyChannels } from './Sidebar.tsx';

// The phone Channels tab: Saved, Follow-ups, Favorites, your channels, then Browse channels and New channel, as the iOS Channels tab has them.
export function ChannelsPage({ ws }: { ws: Id }) {
  const { openSidebar, newThread } = useShell();
  const status = useStore((s) => s.channelsStatus);
  const { alerts, favorites, rest } = useMyChannels();
  const alertsUnread = useAlertsUnread();
  const openFollowUps = useStore((s) => openAssignedCount(s.followUps.items, s.me?.id));
  const [browse, setBrowse] = useState(false);
  const [create, setCreate] = useState<null | string>(null);
  const none = !alerts.length && !favorites.length && !rest.length;

  return (
    <section className="pane pane-list pane-page tab-page" aria-label={t('channelsPage.title')}>
      <div className="pane-scroll">
        <div className="page-top">
          <button type="button" className="icon-btn only-narrow" onClick={openSidebar} aria-label={t('lists.openNavigation')}><Icon name="menu" /></button>
          <PhoneLogo ws={ws} />
          <PhoneTopActions ws={ws} onNewThread={() => newThread()} />
        </div>
        <div className="page-col">
          <header className="page-head">
            <div className="page-head-text"><h1 className="page-title">{t('channelsPage.title')}</h1></div>
          </header>
          {status === 'error' && none ? (
            <ErrorState onRetry={() => void enterWorkspace(ws)} />
          ) : (status === 'loading' || status === 'idle') && none ? (
            <Loading />
          ) : (
            <nav className="tab-list" aria-label={t('channelsPage.title')}>
              <ul className="side-list">
                <li><NavLink to={`/w/${ws}/saved`} className="side-link"><Icon name="bookmark" /><span className="side-label">{t('sidebar.saved')}</span></NavLink></li>
                <li><NavLink to={`/w/${ws}/follow-ups`} className="side-link"><Icon name="doneCircle" /><span className="side-label">{t('followUps.title')}</span><Count n={openFollowUps} /></NavLink></li>
                {alerts.length > 0 && <li><NavLink to={`/w/${ws}/alerts`} className={'side-link' + (alertsUnread ? ' is-unread' : '')}><Icon name="bell" /><span className="side-label">{sidebarText.alerts}</span><Count n={alertsUnread} /></NavLink></li>}
              </ul>
              {none ? (
                <EmptyState title={t('channelsPage.empty')} action={<button type="button" className="btn btn-primary" onClick={() => setBrowse(true)}>{sidebarText.browseChannels}</button>}>{t('channelsPage.emptyHint')}</EmptyState>
              ) : (
                <ChannelSections ws={ws} variant="page" onBrowse={() => setBrowse(true)} onCreate={() => setCreate('')} />
              )}
            </nav>
          )}
        </div>
      </div>
      <ChannelBrowser open={browse} onClose={() => setBrowse(false)} ws={ws} onCreate={(name) => setCreate(name)} />
      <CreateChannelDialog open={create !== null} initialName={create ?? ''} onClose={() => setCreate(null)} ws={ws} />
    </section>
  );
}
