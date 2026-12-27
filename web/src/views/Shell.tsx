import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Navigate, Route, Routes, useLocation, useNavigate, useParams, useSearchParams } from 'react-router';
import type { Id } from '../api/types.ts';
import { applyAccent } from '../lib/accent.ts';
import { BRAND } from '../brand.ts';
import { nativeSetBadge } from '../lib/native.ts';
import { useBackClose } from '../lib/backStack.ts';
import { badgeCount, getUnreadBadge, usePref } from '../lib/prefs.ts';
import { titleWithCount, totalUnread } from '../lib/unread.ts';
import { readOnlyMessage } from '../lib/billing.ts';
import { enterWorkspace, onChannelDeleted, startRealtime, toast } from '../store/actions.ts';
import { isReadOnly, useReadOnly } from '../store/billing.ts';
import { useStore } from '../store/store.ts';
import { SidebarGlyph } from '../ui/Icon.tsx';
import { ProfilePopover } from '../ui/ProfilePopover.tsx';
import { ReportDialog } from '../ui/ReportDialog.tsx';
import { Tour } from '../ui/Tour.tsx';
import { LaterMenuHost } from '../ui/RemindMenu.tsx';
import { listPath, type ListContext } from '../ui/nav.ts';
import { ReadOnlyBanner } from './ReadOnlyBanner.tsx';
import { ChannelPane, FollowUpsPane, InboxPane, MentionsPane, SavedPane, ScheduledPane, AlertsPane } from './Lists.tsx';
import { FollowUpDialogHost } from '../ui/FollowUpDialog.tsx';
import { MessagesPane } from './MessagesPane.tsx';
import { ShellContext, useShell, type ShellApi } from './shellContext.ts';
import { useShortcutsDialog } from './hooks.ts';
import { lazyDialog, lazyView, preloadWhenIdle } from '../lib/lazy.ts';
import { Loading } from './ListStates.tsx';
import { Sidebar } from './Sidebar.tsx';
import { SidebarResizer } from './SidebarResizer.tsx';
import { ChannelsPage } from './ChannelsPage.tsx';
import { YouPage } from './YouPage.tsx';
import { TabBar, useKeyboardOpen, usePhoneWidth, useRememberTabPath } from './TabBar.tsx';
import { PHONE_QUERY, showsTabBar } from './tabs.ts';
import type { ThreadFrom } from './ThreadView.tsx';
import { ApprovalView } from './lazyDialogs.ts';
import { CommandPalette } from './CommandPalette.tsx';
import { loadShortcuts } from '../lib/shortcuts.ts';
import { TOGGLE_SIDEBAR_EVENT, useHotkeys } from './useHotkeys.ts';
import { t } from '../i18n/index.ts';

const NewThreadDialog = lazyDialog(() => import('./Dialogs.tsx').then((m) => ({ default: m.NewThreadDialog })));
const ShortcutsDialog = lazyDialog(() => import('./ShortcutsDialog.tsx').then((m) => ({ default: m.ShortcutsDialog })));
const ThreadView = lazyView(() => import('./ThreadView.tsx').then((m) => ({ default: m.ThreadView })), <Loading />);
const ConversationView = lazyView(() => import('./ConversationView.tsx').then((m) => ({ default: m.ConversationView })), <Loading />);
const SearchPage = lazyView(() => import('./Search.tsx').then((m) => ({ default: m.SearchPage })), <Loading />);

let previousPath = '';

function EmptyConversation() {
  return (
    <section className="pane pane-main pane-empty" aria-label={t('shell.noConversationSelected')}>
      <div className="state">
        <h3>{t('shell.pickAConversation')}</h3>
        <p>{t('shell.yourDirectAndGroup')}</p>
      </div>
    </section>
  );
}

// A list page fills the main area on its own; an open thread replaces it, as in Twist. Only Messages keeps two panes.
function Layout({ list, detail, mode, className = '' }: { list?: ReactNode; detail?: ReactNode; mode: 'list' | 'detail'; className?: string }) {
  return (
    <div className={'content' + (list && detail ? ' has-list' : ' no-list') + (className ? ' ' + className : '')} data-pane={mode}>
      {list}
      {detail}
    </div>
  );
}

function ListFor({ from, ws, channelId, activeThreadId }: { from: ListContext; ws: Id; channelId?: Id; activeThreadId?: Id }) {
  const { newThread } = useShell();
  if (from === 'inbox' || from === 'done') return <InboxPane ws={ws} activeThreadId={activeThreadId} filterOverride={from === 'done' ? 'done' : 'active'} />;
  if (from === 'mentions') return <MentionsPane ws={ws} activeThreadId={activeThreadId} />;
  if (from === 'favorites') return <InboxPane ws={ws} activeThreadId={activeThreadId} filterOverride="favorites" />;
  if (from === 'saved') return <SavedPane ws={ws} activeThreadId={activeThreadId} />;
  if (from === 'alerts') return <AlertsPane ws={ws} activeThreadId={activeThreadId} />;
  return <ChannelPane ws={ws} channelId={channelId!} activeThreadId={activeThreadId} onNewThread={() => newThread(channelId)} />;
}


function useLeaveDeletedChannel(ws: Id, channelId: Id, threadId?: Id) {
  const navigate = useNavigate();
  useEffect(() => onChannelDeleted((gone) => {
    if (gone.channelId === channelId || (threadId !== undefined && gone.threadIds.includes(threadId))) navigate(`/w/${ws}/inbox`, { replace: true });
  }), [ws, channelId, threadId, navigate]);
}

// Where an approval push lands: the card beside the inbox.
function ApprovalRoute({ ws }: { ws: Id }) {
  const approvalId = Number(useParams().approvalId);
  const navigate = useNavigate();
  return <Layout mode="detail" list={<InboxPane ws={ws} />} detail={<ApprovalView key={approvalId} ws={ws} approvalId={approvalId} onBack={() => navigate(`/w/${ws}/inbox`)} />} />;
}

function ThreadRoute({ ws }: { ws: Id }) {
  const params = useParams();
  const [search] = useSearchParams();
  const navigate = useNavigate();
  const channelId = Number(params.channelId);
  const threadId = Number(params.threadId);
  const location = useLocation();
  const inParam = search.get('in');
  const from: ListContext = inParam === 'inbox' || inParam === 'done' || inParam === 'mentions' || inParam === 'favorites' || inParam === 'saved' || inParam === 'alerts' ? inParam : 'channel';
  const shownFrom: ThreadFrom = !inParam && /\/search$/.test(previousPath) ? 'search' : from;
  const onBack = () => (location.key !== 'default' ? navigate(-1) : navigate(listPath(ws, from, channelId)));
  useLeaveDeletedChannel(ws, channelId, threadId);
  return (
    <Layout
      mode="detail"
      list={<ListFor from={from} ws={ws} channelId={channelId} activeThreadId={threadId} />}
      detail={<ThreadView key={threadId} ws={ws} threadId={threadId} from={shownFrom} onBack={onBack} />}
    />
  );
}

function ChannelRoute({ ws }: { ws: Id }) {
  const channelId = Number(useParams().channelId);
  useLeaveDeletedChannel(ws, channelId);
  return <Layout mode="list" list={<ListFor from="channel" ws={ws} channelId={channelId} />} />;
}

function ConversationRoute({ ws }: { ws: Id }) {
  const id = Number(useParams().conversationId);
  const navigate = useNavigate();
  return <Layout mode="detail" className="content-msgs" list={<MessagesPane ws={ws} activeId={id} />} detail={<ConversationView key={id} conversationId={id} onBack={() => navigate(`/w/${ws}/msg`)} />} />;
}

export function Shell() {
  const params = useParams();
  const ws = Number(params.ws);
  const navigate = useNavigate();
  const location = useLocation();
  const workspaces = useStore((s) => s.workspaces);
  const unread = useStore((s) => s.unread);
  const tracked = useRef({ current: location.pathname, previous: '' });
  if (tracked.current.current !== location.pathname) tracked.current = { current: location.pathname, previous: tracked.current.current };
  previousPath = tracked.current.previous;
  const [drawer, setDrawer] = useState(false);
  const [composeFor, setComposeFor] = useState<{ channelId?: Id } | null>(null);
  const readOnly = useReadOnly();
  // A read-only workspace (hosted billing lapsed) can't post, so starting a thread says why instead.
  const compose = (channelId?: Id) => {
    if (isReadOnly()) toast({ message: readOnlyMessage() });
    else setComposeFor({ channelId });
  };

  useEffect(() => {
    void enterWorkspace(ws);
    void loadShortcuts(ws);
    startRealtime();
  }, [ws]);

  useEffect(() => setDrawer(false), [location.pathname]);
  useBackClose(drawer, () => setDrawer(false));
  useEffect(() => preloadWhenIdle(), []);

  const workspace = workspaces.find((w) => w.id === ws);
  const badgeOn = usePref(getUnreadBadge);
  const total = badgeCount(totalUnread(unread), badgeOn);
  useEffect(() => {
    document.title = titleWithCount([workspace?.name, BRAND.name].filter(Boolean).join(' · '), total);
  }, [workspace?.name, total]);
  useEffect(() => nativeSetBadge(total), [total]);
  // The workspace's accent colours the app while it's open; leaving the shell (signing out) takes it off.
  useEffect(() => applyAccent(workspace?.accent), [workspace?.accent]);
  useEffect(() => () => applyAccent(null), []);
  useEffect(() => () => nativeSetBadge(0), []);

  // At phone width the tab bar takes the drawer's place, so nothing opens it there.
  const phone = usePhoneWidth();
  const keyboard = useKeyboardOpen();
  useRememberTabPath(ws);
  const tabbar = phone && showsTabBar(location.pathname);
  useEffect(() => {
    if (phone) setDrawer(false);
  }, [phone]);
  // Toasts live outside the shell, so the space the bar takes is set on the root.
  const barShown = tabbar && !keyboard;
  useEffect(() => {
    document.documentElement.classList.toggle('has-tabbar', barShown);
    return () => document.documentElement.classList.remove('has-tabbar');
  }, [barShown]);

  const api = useMemo<ShellApi>(() => ({
    openSidebar: () => {
      if (!window.matchMedia(PHONE_QUERY).matches) setDrawer(true);
    },
    newThread: compose,
  }), []);

  const [hidden, setHidden] = useState(false);
  useEffect(() => {
    const toggle = () => {
      if (window.matchMedia(PHONE_QUERY).matches) return;
      if (window.matchMedia('(max-width: 63.99rem)').matches) setDrawer((d) => !d);
      else setHidden((h) => !h);
    };
    window.addEventListener(TOGGLE_SIDEBAR_EVENT, toggle);
    return () => window.removeEventListener(TOGGLE_SIDEBAR_EVENT, toggle);
  }, []);
  const [shortcuts, setShortcuts] = useShortcutsDialog();

  useHotkeys({ ws, pathname: location.pathname, search: location.search, navigate, newThread: compose, drawerOpen: drawer, closeDrawer: () => setDrawer(false) });

  if (workspaces.length && !workspace) return <Navigate to={`/w/${workspaces[0].id}/inbox`} replace />;

  return (
    <ShellContext.Provider value={api}>
      <div className={'app-frame' + (readOnly ? ' is-readonly' : '')}>
      <ReadOnlyBanner ws={ws} />
      <div className={'shell' + (drawer ? ' drawer-open' : '') + (hidden ? ' sidebar-hidden' : '')}>
        <div className="drawer-scrim" onClick={() => setDrawer(false)} aria-hidden="true" />
        <Sidebar ws={ws} onNavigate={() => setDrawer(false)} />
        <SidebarResizer />
        {hidden && (
          <div className="side-rail">
            <button type="button" className="icon-btn" onClick={() => window.dispatchEvent(new Event(TOGGLE_SIDEBAR_EVENT))} aria-label={t('shell.showSidebar')} title={t('shell.showSidebar2')}><SidebarGlyph /></button>
          </div>
        )}
        <Routes>
          <Route path="inbox" element={<Layout mode="list" list={<InboxPane ws={ws} />} />} />
          <Route path="mentions" element={<Layout mode="list" list={<MentionsPane ws={ws} />} />} />
          <Route path="saved" element={<Layout mode="list" list={<SavedPane ws={ws} />} />} />
          <Route path="alerts" element={<Layout mode="list" list={<AlertsPane ws={ws} />} />} />
          <Route path="saved/completed" element={<Layout mode="list" list={<SavedPane ws={ws} tab="completed" />} />} />
          <Route path="saved/scheduled" element={<Layout mode="list" list={<ScheduledPane ws={ws} />} />} />
          <Route path="follow-ups" element={<Layout mode="list" list={<FollowUpsPane ws={ws} />} />} />
          <Route path="ch/:channelId" element={<ChannelRoute ws={ws} />} />
          <Route path="ch/:channelId/t/:threadId" element={<ThreadRoute ws={ws} />} />
          <Route path="msg" element={<Layout mode="list" className="content-msgs" list={<MessagesPane ws={ws} />} detail={<EmptyConversation />} />} />
          <Route path="msg/:conversationId" element={<ConversationRoute ws={ws} />} />
          <Route path="approvals/:approvalId" element={<ApprovalRoute ws={ws} />} />
          <Route path="channels" element={<Layout mode="list" list={<ChannelsPage ws={ws} />} />} />
          <Route path="you" element={<Layout mode="list" list={<YouPage ws={ws} />} />} />
          <Route path="search" element={<Layout mode="detail" detail={<SearchPage ws={ws} />} />} />
          <Route path="*" element={<Navigate to={`/w/${ws}/inbox`} replace />} />
        </Routes>
        {tabbar && <TabBar ws={ws} hidden={keyboard} />}
        <NewThreadDialog open={!!composeFor} onClose={() => setComposeFor(null)} ws={ws} channelId={composeFor?.channelId} />
        <ShortcutsDialog open={shortcuts} onClose={() => setShortcuts(false)} />
        <CommandPalette ws={ws} />
        <ProfilePopover ws={ws} />
        <ReportDialog />
        <Tour />
        <LaterMenuHost />
        <FollowUpDialogHost />
      </div>
      </div>
    </ShellContext.Provider>
  );
}
