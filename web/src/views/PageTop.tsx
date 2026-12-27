import type { ReactNode } from 'react';
import { Link } from 'react-router';
import type { Id } from '../api/types.ts';
import { Icon } from '../ui/Icon.tsx';
import { t } from '../i18n/index.ts';
import { usePhoneWidth } from './TabBar.tsx';
import { WorkspaceMenu } from './WorkspaceMenu.tsx';
import { listText } from './channelText.ts';

// At phone width the tab bar replaces the drawer, so ☰ becomes the workspace logo, which opens the workspace menu.
export function PhoneLogo({ ws }: { ws: Id }) {
  const phone = usePhoneWidth();
  if (!phone) return null;
  return <span className="phone-logo anchor"><WorkspaceMenu ws={ws} compact /></span>;
}

// Search, then New thread (or the page's own action), on the right of a phone top bar.
export function PhoneTopActions({ ws, onNewThread, children }: { ws: Id; onNewThread?: () => void; children?: ReactNode }) {
  const phone = usePhoneWidth();
  if (!phone) return null;
  return (
    <span className="phone-top-actions">
      <Link className="icon-btn" data-tour="topbar-search" to={`/w/${ws}/search`} aria-label={t('sidebar.search')} title={t('sidebar.search')}><Icon name="search" /></Link>
      {onNewThread && (
        <button type="button" className="icon-btn" onClick={onNewThread} aria-label={listText.newThread} title={listText.newThread}><Icon name="newThread" /></button>
      )}
      {children}
    </span>
  );
}
