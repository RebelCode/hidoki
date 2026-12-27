import { useEffect, useId, useState } from 'react';
import { Link } from 'react-router';
import type { Id } from '../api/types.ts';
import { logout } from '../store/actions.ts';
import { useStore } from '../store/store.ts';
import { AppearanceControl } from '../ui/AppearanceControl.tsx';
import { Avatar } from '../ui/Avatar.tsx';
import { Icon } from '../ui/Icon.tsx';
import { t } from '../i18n/index.ts';
import { InviteDialog } from './lazyDialogs.ts';
import { PhoneLogo, PhoneTopActions } from './PageTop.tsx';
import { settingsState } from './settings/open.ts';
import { useShell } from './shellContext.ts';
import { SnoozeMenu } from './SnoozeMenu.tsx';
import { AccountItem, copyVersionLine, CreateTeamDialog, CreateTeamItem, InviteItem, versionLine, WorkspaceList, WorkspaceSettingsItem } from './WorkspaceMenu.tsx';

// The phone You tab, in the order of the iOS You tab: profile, snooze, teams, invite, settings, appearance, sign out, then the version.
export function YouPage({ ws }: { ws: Id }) {
  const { openSidebar } = useShell();
  const me = useStore((s) => s.me);
  const [creating, setCreating] = useState(false);
  const [inviting, setInviting] = useState(false);
  const appearanceId = useId();
  const [version, setVersion] = useState('');
  useEffect(() => {
    let live = true;
    void versionLine().then((v) => live && setVersion(v));
    return () => {
      live = false;
    };
  }, []);
  const host = typeof window !== 'undefined' ? window.location.host : '';

  return (
    <section className="pane pane-list pane-page tab-page you-page" aria-label={t('youPage.title')}>
      <div className="pane-scroll">
        <div className="page-top">
          <button type="button" className="icon-btn only-narrow" onClick={openSidebar} aria-label={t('lists.openNavigation')}><Icon name="menu" /></button>
          <PhoneLogo ws={ws} />
          <PhoneTopActions ws={ws} />
        </div>
        <div className="page-col">
          <header className="page-head">
            <div className="page-head-text"><h1 className="page-title">{t('youPage.title')}</h1></div>
          </header>

          {me && (
            <Link className="you-profile" to="/settings/profile" state={settingsState()}>
              <Avatar user={me} size="xl" noAway />
              <span className="you-profile-text">
                <span className="you-profile-name">{me.name}</span>
                {me.profession && <span className="you-profile-sub">{me.profession}</span>}
                <span className="you-profile-sub">{[me.email, host].filter(Boolean).join(' · ')}</span>
              </span>
              <Icon name="chevron" />
            </Link>
          )}

          <ul className="menu-list">
            <li><SnoozeMenu row /></li>
          </ul>

          <WorkspaceList ws={ws}><CreateTeamItem onCreate={() => setCreating(true)} /></WorkspaceList>

          <ul className="menu-list">
            <InviteItem ws={ws} onInvite={() => setInviting(true)} />
            <WorkspaceSettingsItem ws={ws} />
            <AccountItem />
          </ul>

          <ul className="menu-list">
            <li className="ws-menu-appearance">
              <Icon name="contrast" />
              <span className="ws-menu-name" id={appearanceId}>{t('appearance.label')}</span>
              <AppearanceControl labelledBy={appearanceId} />
            </li>
          </ul>

          <ul className="menu-list">
            <li><button type="button" className="menu-item you-signout" onClick={() => void logout()}><Icon name="logout" />{t('workspaceMenu.logOut')}</button></li>
          </ul>

          <p className="you-version">
            <button type="button" className="link-btn" title={t('workspaceMenu.copyVersionNumber')} onClick={() => void copyVersionLine(version)}>{version || t('workspaceMenu.copyVersionNumber')}</button>
          </p>
        </div>
      </div>
      <CreateTeamDialog open={creating} onClose={() => setCreating(false)} />
      <InviteDialog open={inviting} onClose={() => setInviting(false)} ws={ws} />
    </section>
  );
}
