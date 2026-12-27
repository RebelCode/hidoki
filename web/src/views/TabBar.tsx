import { useEffect, useState, type MouseEvent } from 'react';
import { Link, useLocation, useNavigate } from 'react-router';
import type { Id } from '../api/types.ts';
import { useStore } from '../store/store.ts';
import { Avatar } from '../ui/Avatar.tsx';
import { Icon, type IconName } from '../ui/Icon.tsx';
import { useMediaQuery } from '../ui/useLongPress.ts';
import { t } from '../i18n/index.ts';
import { useMessagesUnread } from './Sidebar.tsx';
import { badgeText, currentTab, isTextEntry, PHONE_QUERY, rememberTabPath, TABS, tabTarget, type TabId } from './tabs.ts';

function storage(): Storage | null {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

// True while the width is a phone's. The tab bar follows space, not input, so a narrow desktop window gets it too.
export function usePhoneWidth(): boolean {
  return useMediaQuery(PHONE_QUERY);
}

// The Android shell resizes the page for the keyboard, so a fixed bar would ride above it. Treat focus in a text field as the keyboard being open.
export function useKeyboardOpen(): boolean {
  const [open, setOpen] = useState(() => typeof document !== 'undefined' && isTextEntry(document.activeElement as HTMLElement | null));
  useEffect(() => {
    const check = () => setOpen(isTextEntry(document.activeElement as HTMLElement | null));
    // On focusout the next field isn't focused yet, so look once focus has settled.
    const later = () => setTimeout(check, 0);
    document.addEventListener('focusin', check);
    document.addEventListener('focusout', later);
    return () => {
      document.removeEventListener('focusin', check);
      document.removeEventListener('focusout', later);
    };
  }, []);
  return open;
}

// Keeps each tab's last list page, so a tab returns to where you were in it during this session.
export function useRememberTabPath(ws: Id) {
  const { pathname, search } = useLocation();
  useEffect(() => rememberTabPath(storage(), ws, pathname, search), [ws, pathname, search]);
}

const ICONS: Record<Exclude<TabId, 'you'>, IconName> = { inbox: 'inbox', channels: 'hash', messages: 'messages' };

export function TabBar({ ws, hidden }: { ws: Id; hidden?: boolean }) {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const me = useStore((s) => s.me);
  const inboxUnread = useStore((s) => s.unread?.inbox ?? 0);
  const messagesUnread = useMessagesUnread();
  const current = currentTab(pathname);
  const counts: Partial<Record<TabId, number>> = { inbox: inboxUnread, messages: messagesUnread };
  const label: Record<TabId, string> = { inbox: t('tabs.inbox'), channels: t('tabs.channels'), messages: t('tabs.messages'), you: t('tabs.you') };

  const onTap = (tab: TabId, to: string) => (e: MouseEvent<HTMLAnchorElement>) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    if (tab === current) {
      // Tapping the tab you're on goes to its root and back to the top of the list.
      if (pathname + window.location.search !== to) navigate(to);
      requestAnimationFrame(() => document.querySelectorAll<HTMLElement>('.content .pane-scroll').forEach((el) => el.scrollTo({ top: 0 })));
    } else {
      navigate(to);
    }
  };

  return (
    <nav className={'tabbar' + (hidden ? ' is-hidden' : '')} aria-label={t('tabs.main')} hidden={hidden}>
      {TABS.map((tab) => {
        const on = tab === current;
        const to = tabTarget(storage(), ws, tab, on);
        const n = counts[tab] ?? 0;
        const name = label[tab];
        return (
          <Link
            key={tab}
            data-tour={'tab-' + tab}
            to={to}
            className={'tab' + (on ? ' is-current' : '')}
            aria-current={on ? 'page' : undefined}
            aria-label={n > 0 ? name + ', ' + t('tabs.unread', { count: badgeText(n) }) : name}
            onClick={onTap(tab, to)}
          >
            <span className="tab-icon">
              {tab === 'you' ? <Avatar user={me} size="s" noAway /> : <Icon name={ICONS[tab]} />}
              {n > 0 && <span className="tab-badge" aria-hidden="true">{badgeText(n)}</span>}
            </span>
            <span className="tab-label" aria-hidden="true">{name}</span>
          </Link>
        );
      })}
    </nav>
  );
}
