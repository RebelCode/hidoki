import { useEffect, useMemo, useState } from 'react';
import { NavLink, useLocation, useSearchParams } from 'react-router';
import type { Id } from '../api/types.ts';
import { useOnline } from '../lib/online.ts';
import { messagesUnreadCount, nextMuteEnd, showsUnread } from '../lib/unread.ts';
import { getShowFormerMembers, usePref } from '../lib/prefs.ts';
import { readOnlyMessage } from '../lib/billing.ts';
import { useReadOnly } from '../store/billing.ts';
import { useStore } from '../store/store.ts';
import { Avatar } from '../ui/Avatar.tsx';
import { ChannelIcon, Icon, SidebarGlyph } from '../ui/Icon.tsx';
import { Menu } from '../ui/Menu.tsx';
import { conversationKind, conversationTitle, isWithFormerMember } from './ConversationDialogs.tsx';
import { TOGGLE_SIDEBAR_EVENT } from './useHotkeys.ts';
import { ChannelMenu, CreateChannelDialog } from './ChannelDialogs.tsx';
import { sidebarText } from './channelText.ts';
import { SnoozeMenu } from './SnoozeMenu.tsx';
import { CHANNEL_BROWSER_EVENT } from './useHotkeys.ts';
import { WorkspaceMenu } from './WorkspaceMenu.tsx';
import { ChannelBrowser, NewMessageDialog } from './lazyDialogs.ts';
import { t } from '../i18n/index.ts';
import { openAssignedCount } from '../store/followUps.ts';

export function Count({ n }: { n: number }) {
  if (n <= 0) return null;
  return <span className="side-count">{n > 99 ? '99+' : n}</span>;
}

const INBOX_SOURCES = new Set(['inbox', 'done', 'mentions', 'favorites']);

type LinkClass = (a: { isActive: boolean }) => string;

// One of the Messages subsections: People (one-on-one and notes to self) or Groups, in list order.
function SideConversations({ section, label, ids, ws, link, onNavigate, nowSec }: { section: 'people' | 'groups'; label: string; ids: Id[]; ws: Id; link: LinkClass; onNavigate?: () => void; nowSec: number }) {
  const conversations = useStore((s) => s.conversations);
  const users = useStore((s) => s.users);
  const meId = useStore((s) => s.me?.id);
  const headId = `side-convs-${section}`;
  return (
    <>
      <h3 className="side-subhead" id={headId}>{label}</h3>
      <ul className="side-list" aria-labelledby={headId}>
        {ids.map((id) => {
          const c = conversations[id]!;
          const kind = conversationKind(c);
          const other = c.userIds.find((u) => u !== meId);
          const unreadC = showsUnread(c, nowSec);
          return (
            <li key={id}>
              <NavLink to={`/w/${ws}/msg/${id}`} className={(a) => link(a) + (unreadC ? ' is-unread' : '')} onClick={onNavigate}>
                {kind === 'group'
                  ? <span className="group-badge group-badge-s" aria-hidden="true">{c.userIds.length}</span>
                  : <Avatar user={users[kind === 'self' || other === undefined ? (meId as Id) : other]} size="s" />}
                <span className="side-label">{conversationTitle(c, users, meId)}</span>
                {unreadC && <span className="side-dot" aria-label={t('sidebar.unread')} />}
              </NavLink>
            </li>
          );
        })}
      </ul>
    </>
  );
}

// Unread conversations for the Messages badge. A mute running out changes it with no new data, so it draws again when the next one ends.
export function useMessagesUnread(): number {
  const conversations = useStore((s) => s.conversations);
  const convIds = useStore((s) => s.conversationList.ids);
  const [, rerender] = useState(0);
  const nowSec = Math.floor(Date.now() / 1000);
  const count = messagesUnreadCount(convIds, conversations, nowSec);
  const muteEnds = nextMuteEnd(convIds, conversations, nowSec);
  useEffect(() => {
    if (muteEnds === null) return;
    const wait = Math.min(muteEnds * 1000 - Date.now() + 20, 2 ** 31 - 1);
    const timer = setTimeout(() => rerender((n) => n + 1), Math.max(0, wait));
    return () => clearTimeout(timer);
  });
  return count;
}

export function useMyChannels() {
  const channels = useStore((s) => s.channels);
  return useMemo(() => {
    const mine = Object.values(channels).filter((c) => c.isMember && !c.archived).sort((a, b) => a.name.localeCompare(b.name));
    // Alerts channels live only in their own section, even when favorited.
    const plain = mine.filter((c) => !c.alerts);
    return { alerts: mine.filter((c) => c.alerts), favorites: plain.filter((c) => c.favorited), rest: plain.filter((c) => !c.favorited) };
  }, [channels]);
}

export function useAlertsUnread(): number {
  const { alerts } = useMyChannels();
  return useStore((s) => alerts.reduce((n, c) => n + (s.unread?.channels[c.id] ?? 0), 0));
}

// Alerts, Favorites and Channels, shared by the side menu and the phone Channels page. The parent owns the browse and create dialogs.
export function ChannelSections({ ws, variant, highlight = true, onNavigate, onBrowse, onCreate }: { ws: Id; variant: 'side' | 'page'; highlight?: boolean; onNavigate?: () => void; onBrowse: () => void; onCreate: () => void }) {
  const unread = useStore((s) => s.unread);
  const readOnly = useReadOnly();
  const { alerts, favorites, rest } = useMyChannels();
  const link = ({ isActive }: { isActive: boolean }) => 'side-link' + (isActive ? ' is-active' : '');
  const page = variant === 'page';

  const channelLink = (c: (typeof favorites)[number]) => {
    const n = unread?.channels[c.id] ?? 0;
    return (
      <li key={c.id} className="side-item">
        <NavLink to={`/w/${ws}/ch/${c.id}`} className={({ isActive }) => link({ isActive: isActive && highlight }) + (n ? ' is-unread' : '')} onClick={onNavigate}>
          <ChannelIcon channel={c} label={c.public === false ? t('channelText.private') : undefined} />
          <span className="side-label">{c.name}</span>
          <Count n={n} />
        </NavLink>
        <div className="side-item-menu">
          <ChannelMenu channel={c} align="right-start" triggerClassName="icon-btn icon-btn-s" trigger={<Icon name="dotsFilled" />} />
        </div>
      </li>
    );
  };

  const newChannel = (
    <li>
      <button type="button" className="side-link" onClick={onCreate} disabled={readOnly} title={readOnly ? readOnlyMessage() : undefined}>
        <Icon name="plus" /><span className="side-label">{sidebarText.newChannelItem}</span>
      </button>
    </li>
  );

  return (
    <>
      {alerts.length > 0 && (
        <section className="side-section">
          <header className="side-head"><h2>{sidebarText.alerts}</h2></header>
          <ul className="side-list">{alerts.map(channelLink)}</ul>
        </section>
      )}

      {favorites.length > 0 && (
        <section className="side-section">
          <header className="side-head"><h2>{sidebarText.favorites}</h2></header>
          <ul className="side-list">{favorites.map(channelLink)}</ul>
        </section>
      )}

      {page ? (
        <>
          {rest.length > 0 && (
            <section className="side-section">
              <header className="side-head"><h2>{sidebarText.channels}</h2></header>
              <ul className="side-list">{rest.map(channelLink)}</ul>
            </section>
          )}
          <ul className="side-list channels-page-actions">
            <li>
              <button type="button" className="side-link" onClick={onBrowse}>
                <Icon name="search" /><span className="side-label">{sidebarText.browseChannels}</span>
              </button>
            </li>
            {newChannel}
          </ul>
        </>
      ) : (
        <section className="side-section" data-tour="channels">
          <header className="side-head">
            {/* Twist: the "Channels" heading opens the channel browser; the ••• menu creates or browses. */}
            <h2><button type="button" className="side-head-btn" onClick={onBrowse} title={sidebarText.browseChannels}>{sidebarText.channels}</button></h2>
            <Menu
              label={sidebarText.channelOverflowMenuTooltip}
              align="start"
              triggerClassName="icon-btn icon-btn-s"
              trigger={<Icon name="dotsFilled" />}
              items={[
                ...(readOnly ? [] : [{ label: sidebarText.createNewChannel, icon: 'plus' as const, onSelect: onCreate }]),
                { label: sidebarText.browseChannels, icon: 'hash', onSelect: onBrowse },
              ]}
            />
          </header>
          <ul className="side-list">
            {rest.map(channelLink)}
            {newChannel}
          </ul>
        </section>
      )}
    </>
  );
}

export function Sidebar({ ws, onNavigate }: { ws: Id; onNavigate?: () => void }) {
  const unread = useStore((s) => s.unread);
  const conversations = useStore((s) => s.conversations);
  const convIds = useStore((s) => s.conversationList.ids);
  const users = useStore((s) => s.users);
  const meId = useStore((s) => s.me?.id);
  const showFormer = usePref(getShowFormerMembers);
  const realtime = useStore((s) => s.realtime);
  const online = useOnline();
  const [browse, setBrowse] = useState(false);
  const [create, setCreate] = useState<null | string>(null);
  const [newMsg, setNewMsg] = useState(false);
  const readOnly = useReadOnly();
  // An open thread keeps the list it was opened from highlighted, as Twist does; `?in=` names that list.
  const { pathname } = useLocation();
  const [params] = useSearchParams();
  const source = /\/ch\/\d+\/t\/\d+/.test(pathname) ? params.get('in') : null;
  const fromInbox = source !== null && INBOX_SOURCES.has(source);
  const fromList = fromInbox || source === 'saved' || source === 'alerts';
  useEffect(() => {
    const open = () => setBrowse(true);
    window.addEventListener(CHANNEL_BROWSER_EVENT, open);
    return () => window.removeEventListener(CHANNEL_BROWSER_EVENT, open);
  }, []);

  const { alerts } = useMyChannels();
  const alertsUnread = useAlertsUnread();
  const unreadMessages = useMessagesUnread();
  const nowSec = Math.floor(Date.now() / 1000);
  const openFollowUps = useStore((s) => openAssignedCount(s.followUps.items, s.me?.id));
  const link = ({ isActive }: { isActive: boolean }) => 'side-link' + (isActive ? ' is-active' : '');
  const sideConvs = { people: [] as Id[], groups: [] as Id[] };
  const openConv = Number(/\/msg\/(\d+)/.exec(pathname)?.[1]);
  for (const id of convIds) {
    const c = conversations[id];
    if (!c || c.archived) continue;
    // An unread or open chat stays, so the unread count always has a row to match.
    if (!showFormer && id !== openConv && !showsUnread(c, nowSec) && isWithFormerMember(c, users, meId)) continue;
    sideConvs[conversationKind(c) === 'group' ? 'groups' : 'people'].push(id);
  }
  const sourceLink = (on: boolean) => ({ isActive }: { isActive: boolean }) => link({ isActive: isActive || on });

  return (
    <nav id="sidebar" className="sidebar" aria-label={t('sidebar.workspace')}>
      <div className="side-top anchor">
        <WorkspaceMenu ws={ws} onNavigate={onNavigate} />
        <SnoozeMenu />
        <button type="button" className="icon-btn side-hide" onClick={() => window.dispatchEvent(new Event(TOGGLE_SIDEBAR_EVENT))} aria-label={t('sidebar.hideSidebar')} title={t('sidebar.hideSidebar2')}><SidebarGlyph /></button>
      </div>

      <div className="side-scroll">
        <ul className="side-list">
          <li><NavLink to={`/w/${ws}/search`} className={link} onClick={onNavigate} data-tour="search"><Icon name="search" /><span className="side-label">{t('sidebar.search')}</span><kbd className="side-kbd">/</kbd></NavLink></li>
          <li>
            <NavLink to={`/w/${ws}/inbox`} className={sourceLink(fromInbox)} onClick={onNavigate}>
              <Icon name="inbox" /><span className="side-label">{t('sidebar.inbox')}</span><Count n={unread?.inbox ?? 0} />
            </NavLink>
          </li>
          <li><NavLink to={`/w/${ws}/saved`} className={sourceLink(source === 'saved')} onClick={onNavigate}><Icon name="bookmark" /><span className="side-label">{t('sidebar.saved')}</span></NavLink></li>
          <li><NavLink to={`/w/${ws}/follow-ups`} className={link} onClick={onNavigate}><Icon name="doneCircle" /><span className="side-label">{t('followUps.title')}</span><Count n={openFollowUps} /></NavLink></li>
          <li>
            <NavLink to={`/w/${ws}/msg`} className={(a) => link(a) + (unreadMessages ? ' is-unread' : '')} onClick={onNavigate}>
              <Icon name="messages" /><span className="side-label">{t('sidebar.messages')}</span><Count n={unreadMessages} />
            </NavLink>
          </li>
          {alerts.length > 0 && (
            <li>
              <NavLink to={`/w/${ws}/alerts`} className={(a) => sourceLink(source === 'alerts')(a) + (alertsUnread ? ' is-unread' : '')} onClick={onNavigate}>
                <Icon name="bell" /><span className="side-label">{sidebarText.alerts}</span><Count n={alertsUnread} />
              </NavLink>
            </li>
          )}
        </ul>

        <section className="side-section">
          <header className="side-head">
            <h2>{t('sidebar.messages')}</h2>
            <button type="button" className="icon-btn icon-btn-s" onClick={() => setNewMsg(true)} disabled={readOnly} aria-label={t('sidebar.newMessage')} title={readOnly ? readOnlyMessage() : t('sidebar.newMessage')}><Icon name="plus" /></button>
          </header>
          {sideConvs.people.length > 0 && <SideConversations section="people" label={t('sidebar.people')} ids={sideConvs.people} ws={ws} link={link} onNavigate={onNavigate} nowSec={nowSec} />}
          {sideConvs.groups.length > 0 && <SideConversations section="groups" label={t('sidebar.groups')} ids={sideConvs.groups} ws={ws} link={link} onNavigate={onNavigate} nowSec={nowSec} />}
          {!sideConvs.people.length && !sideConvs.groups.length && <ul className="side-list"><li className="side-empty">{t('sidebar.noMessagesYet')}</li></ul>}
        </section>

        <ChannelSections ws={ws} variant="side" highlight={!fromList} onNavigate={onNavigate} onBrowse={() => setBrowse(true)} onCreate={() => setCreate('')} />
      </div>

      <div className="side-foot" role="status">
        {!online ? <p className="conn">{t('sidebar.noConnection')}</p> : realtime === 'reconnecting' && <p className="conn">{t('sidebar.reconnecting')}</p>}
      </div>

      <ChannelBrowser open={browse} onClose={() => { setBrowse(false); onNavigate?.(); }} ws={ws} onCreate={(name) => setCreate(name)} />
      <CreateChannelDialog open={create !== null} initialName={create ?? ''} onClose={() => { setCreate(null); onNavigate?.(); }} ws={ws} />
      <NewMessageDialog open={newMsg} onClose={() => { setNewMsg(false); onNavigate?.(); }} ws={ws} />
    </nav>
  );
}
