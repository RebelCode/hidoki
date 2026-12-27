import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type UIEvent } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import type { Channel, Id, InboxGroupBy, MentionItem } from '../api/types.ts';
import { sharedLabel } from '../lib/files.ts';
import { bulkMoveThreads, bulkThreads, channelAction, type BulkAction, type BulkResult, loadAlerts, loadChannelThreads, loadClosedChannelThreads, loadInbox, loadInboxFavorites, loadInboxSettings, loadMentions, loadOlderAlerts, loadOlderChannelThreads, loadOlderInbox, markAlertsRead, markAllDone, markAllRead, setInboxView, showsQuiet } from '../store/actions.ts';
import { alertChannelList, joinedAlertChannels } from '../lib/alerts.ts';
import { groupInbox, whyText } from '../lib/inboxView.ts';
import type { ListState } from '../store/state.ts';
import { useStore } from '../store/store.ts';
import { readOnlyMessage } from '../lib/billing.ts';
import { useReadOnly } from '../store/billing.ts';
import { inboxSubtext } from '../lib/inboxText.ts';
import { groupThreads, type InboxTab } from '../lib/threadGroups.ts';
import { isThreadUnread } from '../lib/unread.ts';
import { Avatar } from '../ui/Avatar.tsx';
import { ChannelIcon, Icon } from '../ui/Icon.tsx';
import { hasSymbol } from '../lib/channelSymbols.ts';
import { useMediaQuery } from '../ui/useLongPress.ts';
import { ConfirmDialog } from '../ui/ConfirmDialog.tsx';
import { Menu, type MenuEntry } from '../ui/Menu.tsx';
import { RelativeTime } from '../ui/Time.tsx';
import { CHANNEL_EMPTY, EMPTY_CHANNEL_LABEL, emptyChannelActions } from '../lib/emptyStates.ts';
import { ArchivedFooter, ChannelInfoSheet, ChannelMenu, EditChannelDialog, useChannelPower, useShowClosed } from './ChannelDialogs.tsx';
import { InviteDialog } from './lazyDialogs.ts';
import { inboxText, listText, menuText, previewText } from './channelText.ts';
import { setListNav, threadPath, type ListContext } from '../ui/nav.ts';
import { BrokenLink, EmptyState, ErrorState, Loading } from './ListStates.tsx';
import { ChannelChip, ThreadRow } from './ThreadRow.tsx';
import { shortForm } from '../lib/names.ts';
import { useBackClose } from '../lib/backStack.ts';
import { nativeHaptic } from '../lib/native.ts';
import { Dialog } from '../ui/Dialog.tsx';
import { isTypingTarget } from '../ui/nav.ts';
import { DuskSun } from '../ui/DuskSun.tsx';
import { useShell } from './shellContext.ts';
import { PhoneLogo, PhoneTopActions } from './PageTop.tsx';
import { PHONE_QUERY } from './tabs.ts';
import { ApprovalsInbox } from './lazyDialogs.ts';
import { t as tr } from '../i18n/index.ts';
import { clearPicks, enter as enterSelection, isSelecting, NO_SELECTION, selectAll as selectAllRows, toggle as toggleSelection, visiblePicks, type Selection } from '../lib/selection.ts';
import { ScheduledBody } from './Scheduled.tsx';
import { ScheduledNote } from './scheduledNote.tsx';
import { SavedBody, SavedTabs } from './Saved.tsx';
import { FollowUpsBody, FollowUpsTools } from './FollowUpsPane.tsx';

const scrollMemory = new Map<string, number>();

function useScrollMemory(key: string, ready: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  const restored = useRef(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !ready || restored.current) return;
    restored.current = true;
    const top = scrollMemory.get(key);
    if (top) el.scrollTop = top;
  }, [key, ready]);
  const onScroll = (e: UIEvent<HTMLDivElement>) => {
    if (e.currentTarget.clientHeight > 0) scrollMemory.set(key, e.currentTarget.scrollTop);
  };
  return { ref, onScroll };
}

interface PaneProps {
  ws: Id;
  // After the list, shown even when the list itself is empty (the Inbox's Quiet section).
  tail?: ReactNode;
  // Each row's reason for being where it is, for a tooltip and long-press.
  why?: (id: Id) => string | null;
  title: ReactNode;
  // Phones: the page's heading and actions in the sticky top bar instead of the large header.
  bar?: ReactNode;
  subtitle?: ReactNode;
  headerExtra?: ReactNode;
  toolbar?: ReactNode;
  list: ListState | undefined;
  ids: Id[];
  groups?: { key: string; label: string; ids: Id[] }[];
  from: ListContext;
  activeThreadId?: Id;
  showChannel: boolean;
  showDone: boolean;
  empty: ReactNode;
  onRetry: () => void;
  footer?: ReactNode;
  bottom?: ReactNode;
  body?: ReactNode;
  channelId?: Id;
  mentioned?: Set<Id>;
  label?: string;
  // Rows offer "Select" in their long-press menu (the Inbox).
  selectable?: boolean;
  // Changes each time a menu's "Select" asks the list to enter select mode.
  selectKey?: number;
}

function LoadOlder({ count, onMore }: { count: number; onMore: () => Promise<void> }) {
  const box = useRef<HTMLDivElement>(null);
  const [busy, setBusy] = useState(false);
  const auto = useRef(true);
  const counted = useRef(count);
  counted.current = count;
  const run = useCallback(async () => {
    const before = counted.current;
    setBusy(true);
    try {
      await onMore();
      await new Promise((r) => setTimeout(r, 0));
    } finally {
      // a load that adds nothing (failed or empty) must not retrigger from the observer
      if (counted.current === before) auto.current = false;
      setBusy(false);
    }
  }, [onMore]);
  useEffect(() => {
    const el = box.current;
    if (!el || busy || !auto.current || typeof IntersectionObserver === 'undefined') return;
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) void run();
    }, { rootMargin: '200px' });
    io.observe(el);
    return () => io.disconnect();
  }, [busy, run, count]);
  return (
    <div className="list-end" ref={box}>
      {busy ? <p role="status">{tr('lists.loadingMoreThreads')}</p> : <button type="button" className="btn" onClick={() => { auto.current = true; void run(); }}>{tr('lists.loadOlderThreads')}</button>}
    </div>
  );
}

function MoveDialog({ ws, count, onMove, onClose }: { ws: Id; count: number; onMove: (channelId: Id) => void; onClose: () => void }) {
  const channels = useStore((s) => s.channels);
  const options = Object.values(channels).filter((c) => c.workspaceId === ws && c.isMember && !c.archived).sort((a, b) => a.name.localeCompare(b.name));
  const [target, setTarget] = useState<Id | ''>('');
  return (
    <Dialog open onClose={onClose} title={tr('lists.moveThreads', { count })} className="dialog-move">
      <form className="thread-dialog-body" onSubmit={(e) => { e.preventDefault(); if (target) onMove(target); }}>
        <label className="field">
          <span className="field-label">{tr('lists.toChannel')}</span>
          <select className="input" value={target} onChange={(e) => setTarget(Number(e.target.value) || '')} autoFocus>
            <option value="">{tr('lists.chooseAChannel')}</option>
            {options.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </label>
        <div className="row"><button type="submit" className="btn btn-primary" disabled={!target}>{tr('lists.move2')}</button><button type="button" className="btn" onClick={onClose}>{tr('lists.cancel')}</button></div>
      </form>
    </Dialog>
  );
}

// The selection bar, the same on every app: Close, Select all, the count, then Mark done, Read,
// Save and Move…. At phone width CSS moves it to the bottom of the screen.
function BulkBar({ ws, ids, total, showDone, doneTab, onAll, onClose, onDone }: { ws: Id; ids: Id[]; total: number; showDone: boolean; doneTab: boolean; onAll: () => void; onClose: () => void; onDone: (left: Id[]) => void }) {
  const threads = useStore((s) => s.threads);
  const channels = useStore((s) => s.channels);
  const meId = useStore((s) => s.me?.id);
  const admin = useStore((s) => s.workspaces.find((w) => w.id === s.wsId)?.role === 'ADMIN');
  const [moving, setMoving] = useState(false);
  const picked = ids.map((id) => threads[id]).filter((t) => !!t);
  const n = picked.length;
  const none = n === 0;
  const after = (r: BulkResult) => {
    if (!r.left.length) nativeHaptic('success');
    onDone(r.left);
  };
  const run = (action: BulkAction) => void bulkThreads(ids, action).then(after);
  const all = n > 0 && n === total;
  const notDone = none ? doneTab : picked.every((t) => t.done);
  const read = none || picked.some((t) => isThreadUnread(t));
  const save = none || picked.some((t) => !t.starred);
  // The server's rule (canModerate): you move your own threads, an admin moves anyone's.
  const archived = picked.some((t) => channels[t.channelId]?.archived);
  const notYours = !admin && picked.some((t) => t.creator !== meId);
  const moveWhy = archived ? tr('lists.moveArchived') : notYours ? tr('lists.moveNotYours') : undefined;
  // With nothing picked a button reads as its label; with picks it says how many ("Mark 3 threads done").
  const label = (many: string, short: string) => (none ? short : many);
  return (
    <div className="bulk-bar" role="toolbar" aria-label={tr('lists.selectedThreads')}>
      <button type="button" className="icon-btn bulk-close" onClick={onClose} aria-label={tr('lists.cancelSelection')} title={tr('lists.cancelSelectionEsc')}><Icon name="close" /></button>
      <label className="bulk-all">
        <input type="checkbox" checked={all} disabled={!total} ref={(el) => { if (el) el.indeterminate = n > 0 && n < total; }} onChange={onAll} aria-label={all ? tr('lists.clearTheSelection') : tr('lists.selectAll', { total })} />
        <span aria-hidden="true">{tr('lists.selectAllShort')}</span>
      </label>
      <span className="bulk-count" role="status">{none ? tr('lists.selectThreads') : tr('lists.selected', { length: n })}</span>
      <span className="bulk-actions">
        {showDone && (notDone
          ? <button type="button" className="btn btn-s btn-primary" disabled={none} onClick={() => run('undone')} aria-label={label(tr('lists.markNNotDone', { count: n }), tr('threadView.markNotDone'))}><Icon name="undo" /> <span>{tr('threadView.markNotDone')}</span></button>
          : <button type="button" className="btn btn-s btn-primary" disabled={none} onClick={() => run('done')} aria-label={label(tr('lists.markNDone', { count: n }), tr('threadRow.markDone'))}><Icon name="check" /> <span>{tr('threadRow.markDone')}</span></button>)}
        <button type="button" className="btn btn-s" disabled={none} onClick={() => run(read ? 'read' : 'unread')} aria-label={read ? label(tr('lists.markNRead', { count: n }), tr('lists.read')) : label(tr('lists.markNUnread', { count: n }), tr('lists.unread'))}><Icon name="unread" /> <span>{read ? tr('lists.read') : tr('lists.unread')}</span></button>
        <button type="button" className="btn btn-s" disabled={none} onClick={() => run(save ? 'star' : 'unstar')} aria-label={save ? label(tr('lists.saveN', { count: n }), tr('lists.save')) : label(tr('lists.unsaveN', { count: n }), tr('lists.unsave'))}><Icon name="bookmark" /> <span>{save ? tr('lists.save') : tr('lists.unsave')}</span></button>
        <button type="button" className="btn btn-s" disabled={none || !!moveWhy} title={moveWhy} aria-description={moveWhy} onClick={() => setMoving(true)} aria-label={label(tr('lists.moveN', { count: n }), tr('lists.moveEllipsis'))}><Icon name="moveThread" /> <span>{tr('lists.moveEllipsis')}</span></button>
      </span>
      {moving && <MoveDialog ws={ws} count={ids.length} onClose={() => setMoving(false)} onMove={(channelId) => { setMoving(false); void bulkMoveThreads(ids, channelId).then(after); }} />}
    </div>
  );
}

// Select mode over a list. Esc leaves it, Ctrl/Cmd+A picks every loaded row, and switching list
// (tab, channel) or workspace ends it. enterKey changes when a menu's "Select" asks to enter it.
function useSelection(ids: Id[], resetKey: string, enterKey = 0) {
  const [sel, setSel] = useState<Selection>(NO_SELECTION);
  useEffect(() => { setSel(NO_SELECTION); }, [resetKey]);
  useEffect(() => { if (enterKey) setSel((s) => enterSelection(s)); }, [enterKey]);
  const picked = useMemo(() => visiblePicks(sel, ids), [sel, ids]);
  const selecting = isSelecting(sel);
  const toggle = useCallback((id: Id, range: boolean) => setSel((s) => toggleSelection(s, ids, id, range)), [ids]);
  const enter = useCallback((id?: Id) => setSel((s) => enterSelection(s, id)), []);
  const exit = useCallback(() => setSel(NO_SELECTION), []);
  const all = useCallback(() => setSel((s) => (ids.length && visiblePicks(s, ids).length === ids.length ? clearPicks(s) : selectAllRows(s, ids))), [ids]);
  // After an action: done ends the mode; a partial failure keeps the rest picked to try again.
  const finish = useCallback((left: Id[]) => setSel((s) => (left.length ? { ...s, picked: left } : NO_SELECTION)), []);
  // Select mode is an overlay for Android's Back: Back leaves it and clears the selection.
  useBackClose(selecting, exit);
  useEffect(() => {
    if (!selecting) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isTypingTarget(e.target) || document.querySelector('dialog[open]')) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        exit();
      } else if ((e.key === 'a' || e.key === 'A') && (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey) {
        e.preventDefault();
        setSel((s) => selectAllRows(s, ids));
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [selecting, exit, ids]);
  return { picked, selecting, toggle, enter, exit, all, finish };
}

function ThreadListPane(p: PaneProps) {
  const navigate = useNavigate();
  const { openSidebar, newThread } = useShell();
  const threads = useStore((s) => s.threads);
  const bodyOwnsNav = !!p.body;
  useEffect(() => {
    if (bodyOwnsNav) return;
    setListNav({
      ids: p.ids,
      open: (id, replace) => {
        const t = threads[id];
        if (t) navigate(threadPath(p.ws, t.channelId, id, p.from), { replace });
      },
      context: p.from === 'inbox' ? 'inbox-active' : p.from === 'done' ? 'inbox-done' : p.from,
      channelId: p.channelId,
    });
    return () => setListNav(null);
  }, [p.ids, p.from, p.ws, p.channelId, threads, navigate, bodyOwnsNav]);

  const status = p.list?.status ?? 'idle';
  const memory = useScrollMemory(p.from + ':' + (p.channelId ?? ''), p.ids.length > 0 || !!p.body);
  const wsId = useStore((s) => s.wsId);
  const selection = useSelection(p.ids, p.from + ':' + (p.channelId ?? '') + ':' + wsId, p.body ? 0 : p.selectKey);
  const selecting = !p.body && selection.selecting;
  const pickedSet = new Set(selection.picked);
  const row = (id: Id) => <ThreadRow key={id} id={id} ws={p.ws} from={p.from} active={id === p.activeThreadId} showChannel={p.showChannel} showDone={p.showDone} mentioned={p.mentioned?.has(id)} selected={pickedSet.has(id)} selecting={selecting} onToggle={p.body ? undefined : selection.toggle} onSelectMode={p.selectable && !p.body ? selection.enter : undefined} why={p.why?.(id) ?? undefined} />;
  return (
    <section className={'pane pane-list pane-page' + (selecting ? ' is-selecting' : '')} aria-label={p.label ?? tr('lists.threads')}>
      <div className="pane-scroll" ref={memory.ref} onScroll={memory.onScroll}>
        <div className="page-top">
          <button type="button" className="icon-btn only-narrow" onClick={openSidebar} aria-label={tr('lists.openNavigation')}>
            <Icon name="menu" />
          </button>
          <PhoneLogo ws={p.ws} />
          {p.bar ?? <PhoneTopActions ws={p.ws} onNewThread={() => newThread()} />}
        </div>
        <div className="page-col">
          {p.bar ? (
            <header className="page-head is-compact">
              {p.subtitle}
              {p.headerExtra}
            </header>
          ) : (
            <header className="page-head">
              <div className="page-head-text">
                <h1 className="page-title" data-tour={p.from === 'inbox' ? 'inbox-heading' : undefined}>{p.title}</h1>
                {p.subtitle}
              </div>
              {p.headerExtra}
            </header>
          )}
          {selecting ? <BulkBar ws={p.ws} ids={selection.picked} total={p.ids.length} showDone={p.showDone} doneTab={p.from === 'done'} onAll={selection.all} onClose={selection.exit} onDone={selection.finish} /> : p.toolbar}
          {p.body ? (
            p.body
          ) : status === 'error' && !p.ids.length ? (
            <ErrorState message={p.list?.error} onRetry={p.onRetry} />
          ) : (status === 'loading' || status === 'idle') && !p.ids.length ? (
            <Loading label={tr('lists.loadingThreads')} />
          ) : !p.ids.length ? (
            p.empty
          ) : (
            <>
              {p.groups ? (
                p.groups.map((g) => (
                  <section key={g.key} className="trow-group" aria-label={g.label}>
                    <h2 className="trow-group-head">{g.label}</h2>
                    <ul className="thread-list">{g.ids.map(row)}</ul>
                  </section>
                ))
              ) : (
                <ul className="thread-list">{p.ids.map(row)}</ul>
              )}
              {p.footer}
            </>
          )}
          {!p.body && p.tail}
        </div>
      </div>
      {p.bottom}
    </section>
  );
}

function useMentionedThreads(): Set<Id> {
  const items = useStore((s) => s.mentionItems);
  return useMemo(() => new Set(Object.values(items).flatMap((m) => (m.threadId ? [m.threadId] : []))), [items]);
}

const TAB_LABEL: Record<InboxTab, string> = { active: inboxText.activeTab, done: inboxText.doneTab, mentions: inboxText.mentionsTab, favorites: inboxText.favoritesTab };
// Twist's Inbox tabs: Active and Done. Mentions stays reachable by its hotkey, as in Twist.
const TABS: InboxTab[] = ['active', 'done'];
const tabPath = (ws: Id, t: InboxTab) => (t === 'active' ? `/w/${ws}/inbox` : `/w/${ws}/inbox?filter=${t}`);

export function InboxPane({ ws, activeThreadId, filterOverride }: { ws: Id; activeThreadId?: Id; filterOverride?: InboxTab }) {
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const raw = filterOverride ?? params.get('filter');
  const tab: InboxTab = raw === 'done' || raw === 'mentions' || raw === 'favorites' ? raw : 'active';
  const active = useStore((s) => s.inbox.active);
  const done = useStore((s) => s.inbox.done);
  const favorites = useStore((s) => s.inboxFavorites);
  const threads = useStore((s) => s.threads);
  const mentionList = useStore((s) => s.mentions);
  const unread = useStore((s) => s.unread?.inbox ?? 0);
  const mentioned = useMentionedThreads();
  const channels = useStore((s) => s.channels);
  const view = useStore((s) => s.inboxView);
  const quietList = useStore((s) => s.inboxQuiet);
  const [confirm, setConfirm] = useState<null | 'read' | 'done'>(null);
  const [selectKey, setSelectKey] = useState(0);
  useEffect(() => {
    void loadInboxSettings(ws);
  }, [ws]);
  useEffect(() => {
    if (tab === 'active') void loadInbox('active', false, ws);
    else if (tab === 'done') void loadInbox('done', false, ws);
    else if (tab === 'favorites') void loadInboxFavorites(ws);
    void loadMentions(ws);
  }, [tab, ws]);

  const list = tab === 'done' ? done : tab === 'favorites' ? favorites : active;
  const groupBy: InboxGroupBy = tab === 'active' ? view.groupBy : 'date';
  const groups = useMemo(
    () => (tab === 'mentions' ? undefined
      : groupBy !== 'date' ? groupInbox(list.ids, threads, groupBy, channels)
      // Twist's Priority Unreads, on the Active tab only: unread threads that mention you or sit in a favourite channel.
      : groupThreads(list.ids, threads, { priority: tab === 'active' ? (t) => isThreadUnread(t) && (mentioned.has(t.id) || !!channels[t.channelId]?.favorited) : undefined })),
    [tab, groupBy, list.ids, threads, mentioned, channels],
  );
  const quietOn = tab === 'active' && showsQuiet(view);
  const why = useCallback((id: Id) => { const th = threads[id]; return th ? whyText(th) : null; }, [threads]);
  const ids = useMemo(() => (groups ? groups.flatMap((g) => g.ids) : []), [groups]);
  const count = tab === 'mentions' ? mentionList.ids.length : list.ids.length;
  const sub = inboxSubtext(tab, count, new Date().getHours());

  const viewItems: MenuEntry[] = tab !== 'active' ? [] : [
    { heading: tr('lists.inboxGroupBy') },
    ...GROUP_BY.map((g) => ({ label: groupByLabel(g), checked: view.groupBy === g, onSelect: () => void setInboxView({ groupBy: g }) })),
    { separator: true },
    { heading: tr('lists.inboxShow') },
    { label: tr('lists.inboxUnreadOnly'), checked: view.unreadOnly, onSelect: () => void setInboxView({ unreadOnly: !view.unreadOnly }) },
    { label: tr('lists.inboxMentionsOnly'), checked: view.mentionsOnly, onSelect: () => void setInboxView({ mentionsOnly: !view.mentionsOnly }) },
    { separator: true },
  ];
  const menu = (
    <Menu
      label={inboxText.optionsLabel}
      items={[
        ...viewItems,
        ...(tab === 'mentions' ? [] : [{ label: tr('lists.select'), icon: 'check' as const, disabled: ids.length === 0, onSelect: () => setSelectKey((k) => k + 1) }]),
        { label: inboxText.markAllThreadsDone, icon: 'markAllDone', disabled: active.ids.length === 0, onSelect: () => setConfirm('done') },
        { label: inboxText.markAllThreadsRead, icon: 'markAllRead', disabled: unread === 0, onSelect: () => setConfirm('read') },
      ]}
    />
  );

  const tabs = (
    <div className="page-tools">
      <div className="seg" role="tablist" aria-label={inboxText.tabsLabel}>
        {TABS.map((f) => (
          <Link
            key={f}
            role="tab"
            aria-selected={tab === f}
            className={'seg-item' + (tab === f ? ' is-active' : '')}
            to={tabPath(ws, f)}
            onClick={(e) => {
              e.preventDefault();
              if (filterOverride) navigate(tabPath(ws, f));
              else setParams(f === 'active' ? {} : { filter: f }, { replace: true });
            }}
          >
            {TAB_LABEL[f]}
          </Link>
        ))}
      </div>
      {menu}
    </div>
  );

  const greeting = sub.title ? (
    <p className={'page-sub' + (sub.zero ? ' is-zero' : '')} role="status">
      {tab === 'done' && <span className="page-sub-icon"><Icon name="doneCircle" /></span>}
      {tab === 'mentions' && <span className="page-sub-icon" aria-hidden="true">@</span>}
      <span>{sub.title}</span>
      {sub.quote && <span className="inbox-quote">{sub.quote}</span>}
    </p>
  ) : null;

  return (
    <>
      <ThreadListPane
        ws={ws}
        title={inboxText.header}
        label={tr('lists.inbox')}
        subtitle={greeting}
        toolbar={<>{tabs}{tab === 'active' && <ApprovalsInbox ws={ws} />}</>}
        list={tab === 'mentions' ? mentionList : list}
        ids={ids}
        groups={groups}
        mentioned={mentioned}
        why={tab === 'active' ? why : undefined}
        selectable={tab !== 'mentions'}
        selectKey={selectKey}
        tail={quietOn ? <QuietSection ws={ws} list={quietList} days={view.quietDays} activeThreadId={activeThreadId} why={why} /> : undefined}
        from={tab === 'active' ? 'inbox' : tab}
        activeThreadId={activeThreadId}
        showChannel={groupBy !== 'channel'}
        showDone={tab !== 'mentions'}
        body={tab === 'mentions' ? <MentionsBody ws={ws} activeThreadId={activeThreadId} /> : undefined}
        onRetry={() => (tab === 'favorites' ? loadInboxFavorites(ws) : loadInbox(tab === 'done' ? 'done' : 'active', false, ws))}
        empty={
          tab === 'done' ? (
            <EmptyState title={tr('lists.nothingMarkedDoneYet')}>{tr('lists.threadsYouMarkDone')}</EmptyState>
          ) : tab === 'favorites' ? (
            <EmptyState title={tr('lists.noFavoriteThreads')}>{tr('lists.threadsFromYourFavorite')}</EmptyState>
          ) : view.unreadOnly || view.mentionsOnly ? (
            <EmptyState title={tr('lists.inboxNothingMatches')} action={<button type="button" className="btn" onClick={() => void setInboxView({ unreadOnly: false, mentionsOnly: false })}>{tr('lists.inboxShowEverything')}</button>}>{view.mentionsOnly ? tr('lists.inboxNoMentions') : tr('lists.inboxNoUnread')}</EmptyState>
          ) : (
            <EmptyState title={inboxText.zeroSubtitle} art={tab === 'active' ? <DuskSun /> : undefined}>{inboxText.defaultInboxZeroQuote}</EmptyState>
          )
        }
        footer={
          tab === 'active' || tab === 'done' || tab === 'favorites' ? (
            list.hasMore ? (
              <LoadOlder count={list.ids.length} onMore={() => loadOlderInbox(tab)} />
            ) : (
              quietOn && quietList.ids.length ? null : <p className="list-end">{tab === 'active' ? tr('lists.thatSEverythingIn') : tab === 'done' ? tr('lists.thatSEverythingYou') : tr('lists.thatSEverythingFrom')}</p>
            )
          ) : null
        }
      />
      <ConfirmDialog open={confirm === 'read'} onClose={() => setConfirm(null)} title={inboxText.marAllReadConfirmationTitle} description={inboxText.markAllReadConfirmationDescription} confirmLabel={inboxText.markAllReadConfirmationAction} onConfirm={() => markAllRead()} />
      <ConfirmDialog open={confirm === 'done'} onClose={() => setConfirm(null)} title={inboxText.markAllDoneConfirmationTitle} description={inboxText.markAllDoneConfirmationDescription} confirmLabel={inboxText.markAllDoneConfirmationAction} onConfirm={() => markAllDone()} />
    </>
  );
}

const GROUP_BY: InboxGroupBy[] = ['date', 'channel', 'reason', 'priority'];

function groupByLabel(g: InboxGroupBy): string {
  switch (g) {
    case 'date': return tr('lists.inboxByDate');
    case 'channel': return tr('lists.inboxByChannel');
    case 'reason': return tr('lists.inboxByReason');
    case 'priority': return tr('lists.inboxByPriority');
  }
}

const QUIET_DAYS = [1, 2, 3, 7, 14];

// Read threads with nothing new for a while, folded away at the end of the Inbox. They aren't done:
// a new comment brings one straight back up.
function QuietSection({ ws, list, days, activeThreadId, why }: { ws: Id; list: ListState; days: number; activeThreadId?: Id; why: (id: Id) => string | null }) {
  const [open, setOpen] = useState(false);
  if (!list.ids.length) return null;
  const toggle = tr('lists.inboxQuietToggle', { count: list.ids.length });
  return (
    <section className={'trow-group quiet-group' + (open ? ' is-open' : '')} aria-label={tr('lists.inboxQuiet')}>
      <div className="trow-group-head quiet-head">
        <button type="button" className="quiet-toggle" aria-expanded={open} onClick={() => setOpen(!open)} title={toggle}>
          <Icon name="chevronDown" />
          <span>{tr('lists.inboxQuiet')}</span>
          <span className="quiet-count">{list.ids.length}{list.hasMore ? '+' : ''}</span>
        </button>
        <Menu
          label={tr('lists.inboxQuietOptions')}
          triggerClassName="icon-btn"
          align="end"
          items={[
            { heading: tr('lists.inboxQuietAfter') },
            ...QUIET_DAYS.map((d) => ({ label: tr('lists.inboxQuietDays', { count: d }), checked: days === d, onSelect: () => void setInboxView({ quietDays: d }) })),
            { separator: true },
            { label: tr('lists.inboxQuietOff'), onSelect: () => void setInboxView({ quietDays: 0 }) },
          ]}
        />
      </div>
      {open && (
        <>
          <p className="quiet-note">{tr('lists.inboxQuietNote', { count: days })}</p>
          <ul className="thread-list">
            {list.ids.map((id) => <ThreadRow key={id} id={id} ws={ws} from="inbox" active={id === activeThreadId} showChannel showDone why={why(id) ?? undefined} />)}
          </ul>
          {list.hasMore && <LoadOlder count={list.ids.length} onMore={() => loadOlderInbox('quiet')} />}
        </>
      )}
    </section>
  );
}

function ClosedNote({ onShow }: { onShow: () => void }) {
  return (
    <p className="closed-note">
      <Icon name="lock" /> <span>{listText.closedThreads}</span>
      <button type="button" className="link-btn" onClick={onShow}>{menuText.showClosedThreads}</button>
    </p>
  );
}

function EmptyChannel({ ws, channel, canPost, canEdit, canInvite, onNewThread }: { ws: Id; channel?: Channel; canPost: boolean; canEdit: boolean; canInvite: boolean; onNewThread: () => void }) {
  const [dialog, setDialog] = useState<'invite' | 'members' | null>(null);
  const actions = emptyChannelActions({ canPost, canInvite, canEdit, isPublic: channel?.public === true });
  const run = (a: 'compose' | 'invite' | 'addMembers') => (a === 'compose' ? onNewThread() : setDialog(a === 'invite' ? 'invite' : 'members'));
  return (
    <>
      <EmptyState
        title={CHANNEL_EMPTY.title}
        action={actions.length > 0 ? (
          <div className="state-actions">
            {actions.map((a, i) => <button key={a} type="button" className={i === 0 ? 'btn btn-primary' : 'btn'} onClick={() => run(a)}>{EMPTY_CHANNEL_LABEL[a]}</button>)}
          </div>
        ) : undefined}
      >
        {CHANNEL_EMPTY.description}
      </EmptyState>
      <InviteDialog open={dialog === 'invite'} onClose={() => setDialog(null)} ws={ws} />
      {dialog === 'members' && channel ? <EditChannelDialog channel={channel} open onClose={() => setDialog(null)} tab="members" /> : null}
    </>
  );
}

// Twist's channel facepile: the first four members, then how many more.
function Facepile({ channel, onOpen }: { channel: Channel; onOpen?: () => void }) {
  const users = useStore((s) => s.users);
  const ids = channel.memberIds ?? [];
  const shown = ids.filter((id) => users[id]).slice(0, 4);
  if (!shown.length) return null;
  const rest = ids.length - shown.length;
  const label = tr('members.count', { count: ids.length });
  const faces = (
    <>
      {shown.map((id) => <Avatar key={id} user={users[id]} noAway />)}
      {rest > 0 && <span className="facepile-more">{rest}</span>}
    </>
  );
  return onOpen
    ? <button type="button" className="facepile" onClick={onOpen} aria-label={label} title={label}>{faces}</button>
    : <span className="facepile" role="img" aria-label={label} title={label}>{faces}</span>;
}

export function ChannelPane({ ws, channelId, activeThreadId, onNewThread }: { ws: Id; channelId: Id; activeThreadId?: Id; onNewThread: () => void }) {
  const channel = useStore((s) => s.channels[channelId]);
  const readOnly = useReadOnly();
  const channelsStatus = useStore((s) => s.channelsStatus);
  const list = useStore((s) => s.channelThreads[channelId]);
  const closedList = useStore((s) => s.channelClosed[channelId]);
  const threads = useStore((s) => s.threads);
  const mentioned = useMentionedThreads();
  const { member, canEdit } = useChannelPower(channel);
  const role = useStore((s) => (s.me ? s.users[s.me.id]?.role : undefined));
  const [membersOpen, setMembersOpen] = useState(false);
  useEffect(() => setMembersOpen(false), [channelId]);
  // Phones get a one-line header: the name and actions in the top bar, then "Public · 12 members" and ⓘ.
  const phone = useMediaQuery(PHONE_QUERY);
  const [infoOpen, setInfoOpen] = useState(false);
  useEffect(() => setInfoOpen(false), [channelId]);
  const infoButton = useRef<HTMLButtonElement>(null);
  const [showClosed, setShowClosed] = useShowClosed(channelId);
  useEffect(() => {
    void loadChannelThreads(channelId);
  }, [channelId]);
  useEffect(() => {
    if (showClosed) void loadClosedChannelThreads(channelId);
  }, [channelId, showClosed]);
  const merged = useMemo(() => {
    const raw = [...new Set([...(list?.ids ?? []), ...(showClosed ? closedList?.ids ?? [] : [])])];
    const visible = raw.filter((id) => threads[id] && (showClosed || !threads[id].closed));
    return visible.sort((a, b) => (threads[b].lastUpdatedAt - threads[a].lastUpdatedAt) || b - a);
  }, [list, closedList, threads, showClosed]);
  const hiddenClosed = !showClosed && (list?.ids ?? []).some((id) => threads[id]?.closed);
  const groups = useMemo(() => groupThreads(merged, threads, { pinned: true }), [merged, threads]);
  const ids = useMemo(() => groups.flatMap((g) => g.ids), [groups]);
  if (!channel && channelsStatus === 'ready') {
    return (
      <section className="pane pane-list">
        <BrokenLink kind="channel" ws={ws} />
      </section>
    );
  }
  const notMember = !!channel && !channel.isMember;
  const canPost = !!channel && member && !channel.archived;
  const newThreadTitle = readOnly ? readOnlyMessage() : canPost ? listText.newThread + ' (n)' : notMember ? previewText.replyButtonText : tr('lists.thisChannelIsArchived');
  const members = tr('members.count', { count: channel?.memberIds?.length ?? 0 });
  return (
    <ThreadListPane
      ws={ws}
      channelId={channelId}
      title={channel ? <>{(hasSymbol(channel) || channel.logoUrl) && <span className="page-title-symbol"><ChannelIcon channel={channel} /></span>}{channel.name}</> : tr('lists.channel')}
      label={channel?.name}
      mentioned={mentioned}
      bar={phone ? (
        <>
          <h1 className="page-top-title">
            {channel && <ChannelIcon channel={channel} />}
            <span className="page-top-name">{channel?.name ?? tr('lists.channel')}</span>
          </h1>
          <PhoneTopActions ws={ws}>
            <button type="button" className="icon-btn" onClick={onNewThread} title={newThreadTitle} aria-label={listText.newThread} disabled={!canPost || readOnly}>
              <Icon name="newThread" />
            </button>
            {channel && <ChannelMenu channel={channel} />}
          </PhoneTopActions>
        </>
      ) : undefined}
      subtitle={channel && phone ? (
        <p className="page-sub page-meta page-meta-compact">
          {channel.alerts && <span>{listText.alerts}</span>}
          <span>{channel.public ? listText.public : listText.private}</span>
          <span>{canEdit ? <button type="button" className="link-btn" onClick={() => setMembersOpen(true)}>{members}</button> : members}</span>
          {channel.description && (
            <button ref={infoButton} type="button" className="icon-btn page-info" onClick={() => setInfoOpen(true)} aria-label={tr('lists.aboutChannel')} title={tr('lists.aboutChannel')}>
              <Icon name="info" />
            </button>
          )}
        </p>
      ) : channel && (
        <p className="page-sub page-meta">
          {channel.alerts && <span>{listText.alerts}</span>}
          <span>{channel.public ? listText.public : listText.private}</span>
          {!showClosed && <span>{listText.closedThreads}</span>}
          {channel.description && <span>{channel.description}</span>}
        </p>
      )}
      toolbar={<ScheduledNote ws={ws} channelId={channelId} />}
      headerExtra={phone ? (
        <>
          {membersOpen && channel && <EditChannelDialog channel={channel} open onClose={() => setMembersOpen(false)} tab="members" />}
          {channel && <ChannelInfoSheet channel={channel} canEdit={canEdit} open={infoOpen} returnFocus={infoButton} onClose={() => setInfoOpen(false)} />}
        </>
      ) : (
        <div className="page-head-actions">
          {channel && <Facepile channel={channel} onOpen={canEdit ? () => setMembersOpen(true) : undefined} />}
          <button type="button" className="btn btn-primary btn-sun btn-s" onClick={onNewThread} title={newThreadTitle} aria-label={listText.newThread} disabled={!canPost || readOnly}>
            <Icon name="newThread" /> <span>{listText.newThread}</span>
          </button>
          {channel && <ChannelMenu channel={channel} />}
          {membersOpen && channel && <EditChannelDialog channel={channel} open onClose={() => setMembersOpen(false)} tab="members" />}
        </div>
      )}
      list={list}
      ids={ids}
      groups={groups}
      from="channel"
      activeThreadId={activeThreadId}
      showChannel={false}
      showDone={false}
      onRetry={() => loadChannelThreads(channelId)}
      empty={hiddenClosed ? <EmptyState title={tr('lists.noThreadsYet')}>{listText.closedThreads}</EmptyState> : <EmptyChannel key={channelId} ws={ws} channel={channel} canPost={canPost} canEdit={canEdit} canInvite={!!role && role !== 'GUEST'} onNewThread={onNewThread} />}
      footer={
        <>
          {hiddenClosed && <ClosedNote onShow={() => setShowClosed(true)} />}
          {list?.hasMore ? (
            <LoadOlder count={list.ids.length} onMore={() => loadOlderChannelThreads(channelId)} />
          ) : (
            <p className="list-end">{tr('lists.thatSEveryThread')} {channel?.name ?? tr('lists.thisChannel')}.</p>
          )}
        </>
      }
      bottom={
        channel?.archived ? (
          <ArchivedFooter channel={channel} />
        ) : notMember && channel ? (
          <div className="channel-footer" role="status">
            <p><strong>{previewText.strongText.replace('{{channel_name}}', channel.name)}</strong> <span className="muted">{previewText.subText}</span></p>
            <button type="button" className="btn btn-primary btn-s" onClick={() => channelAction(channelId, 'join')}>{previewText.joinButtonText}</button>
          </div>
        ) : null
      }
    />
  );
}

function mentionPath(ws: Id, m: MentionItem): string | null {
  if (m.conversationId) return `/w/${ws}/msg/${m.conversationId}#m${m.targetId}`;
  if (!m.threadId || !m.channelId) return null;
  return threadPath(ws, m.channelId, m.threadId, 'mentions', m.targetType === 'comment' ? '#c' + m.targetId : '');
}

function MentionRow({ m, ws, active }: { m: MentionItem; ws: Id; active: boolean }) {
  const author = useStore((s) => s.users[m.creator]);
  const meId = useStore((s) => s.me?.id);
  const channel = useStore((s) => (m.channelId ? s.channels[m.channelId] : undefined));
  const unread = useStore((s) => {
    if (m.threadId) {
      const t = s.threads[m.threadId];
      return !!t && (t.lastReadObjIndex ?? -1) < t.lastObjIndex;
    }
    const c = m.conversationId ? s.conversations[m.conversationId] : undefined;
    return !!c && c.lastReadObjIndex < c.lastObjIndex;
  });
  const to = mentionPath(ws, m);
  return (
    <li className={'trow' + (unread ? ' is-unread' : '') + (active ? ' is-active' : '')} data-thread-id={m.threadId ?? undefined}>
      <span className="trow-mark" aria-hidden="true" />
      <span className="trow-lead"><Avatar user={author} size="l" /></span>
      <div className="trow-main">
        <div className="trow-head">
          {to ? (
            <Link className="trow-link" to={to} aria-current={active ? 'page' : undefined}>{m.title || (m.conversationId ? tr('lists.directMessage') : tr('lists.thread'))}</Link>
          ) : (
            <span className="trow-link">{m.title || tr('lists.deleted')}</span>
          )}
          <span className="trow-time"><RelativeTime at={m.postedAt} /></span>
        </div>
        <p className="trow-snippet">
          <span className="trow-author">{author ? (author.id === meId ? tr('conversationView.me') : shortForm(author.name) || author.shortName) : tr('lists.someone')}:</span> {m.snippet || sharedLabel(m.snippetAttachments)}
        </p>
      </div>
      <div className="trow-side">
        {channel ? <ChannelChip channel={channel} /> : m.conversationId ? <ChannelChip label={tr('lists.message')} /> : null}
      </div>
    </li>
  );
}

function MentionsBody({ ws, activeThreadId }: { ws: Id; activeThreadId?: Id }) {
  const list = useStore((s) => s.mentions);
  const items = useStore((s) => s.mentionItems);
  const navigate = useNavigate();
  useEffect(() => {
    void loadMentions(ws);
  }, [ws]);
  const threadIds = useMemo(() => [...new Set(list.ids.map((id) => items[id]?.threadId).filter((x): x is Id => !!x))], [list.ids, items]);
  useEffect(() => {
    setListNav({
      ids: threadIds,
      open: (tid, replace) => {
        const m = Object.values(items).find((x) => x.threadId === tid);
        const to = m && mentionPath(ws, m);
        if (to) navigate(to, { replace });
      },
      context: 'mentions',
    });
    return () => setListNav(null);
  }, [threadIds, items, ws, navigate]);
  if (list.status === 'error' && !list.ids.length) return <ErrorState message={list.error} onRetry={() => loadMentions(ws)} />;
  if ((list.status === 'loading' || list.status === 'idle') && !list.ids.length) return <Loading label={tr('lists.loadingMentions')} />;
  if (!list.ids.length) return <EmptyState title={tr('lists.noMentions')}>{inboxText.mentionsTabSubtextEmpty}</EmptyState>;
  return (
    <>
      <ul className="thread-list">
        {list.ids.map((id) => items[id] && <MentionRow key={id} m={items[id]} ws={ws} active={!!activeThreadId && items[id].threadId === activeThreadId} />)}
      </ul>
      <p className="list-end">{tr('lists.thatSEveryMention')}</p>
    </>
  );
}

export function MentionsPane({ ws, activeThreadId }: { ws: Id; activeThreadId?: Id }) {
  return <InboxPane ws={ws} activeThreadId={activeThreadId} filterOverride="mentions" />;
}

export function SavedPane({ ws, tab = 'open' }: { ws: Id; activeThreadId?: Id; tab?: 'open' | 'completed' }) {
  return (
    <ThreadListPane ws={ws} title={tr('lists.saved')} list={undefined} ids={[]} from="saved" showChannel showDone={false}
      toolbar={<SavedTabs ws={ws} tab={tab} />} body={<SavedBody ws={ws} tab={tab} />} empty={null} onRetry={() => undefined} />
  );
}

// Follow-ups: assigned to me and by me (views/FollowUpsPane.tsx).
export function FollowUpsPane({ ws }: { ws: Id }) {
  return (
    <ThreadListPane ws={ws} title={tr('followUps.title')} list={undefined} ids={[]} from="saved" showChannel showDone={false} label={tr('followUps.title')}
      toolbar={<FollowUpsTools ws={ws} />} body={<FollowUpsBody ws={ws} />} empty={null} onRetry={() => undefined} />
  );
}

// Saved, Scheduled tab (Send later): the person's scheduled and failed posts, soonest first.
export function ScheduledPane({ ws }: { ws: Id }) {
  return (
    <ThreadListPane ws={ws} title={tr('lists.saved')} list={undefined} ids={[]} from="saved" showChannel showDone={false} label={tr('scheduled.tab')}
      toolbar={<SavedTabs ws={ws} tab="scheduled" />} body={<ScheduledBody ws={ws} />} empty={null} onRetry={() => undefined} />
  );
}

// Threads from every alerts channel the person has joined, grouped like the Inbox. Automated posts
// there stay out of the Inbox, so this is where they're read.
export function AlertsPane({ ws, activeThreadId }: { ws: Id; activeThreadId?: Id }) {
  const list = useStore((s) => s.alerts);
  const threads = useStore((s) => s.threads);
  const channels = useStore((s) => s.channels);
  const mentioned = useMentionedThreads();
  const [showClosed, setShowClosed] = useState(false);
  const joined = useMemo(() => joinedAlertChannels(channels), [channels]);
  // Joining, leaving or an admin's change to a channel changes what belongs here, so it's asked for again.
  const key = joined.map((c) => c.id).join(',');
  useEffect(() => {
    void loadAlerts(ws);
  }, [ws, key]);
  const visible = useMemo(() => list.ids.filter((id) => threads[id] && (showClosed || !threads[id].closed)), [list.ids, threads, showClosed]);
  const hiddenClosed = !showClosed && list.ids.some((id) => threads[id]?.closed);
  const groups = useMemo(() => groupThreads(visible, threads, {}), [visible, threads]);
  const ids = useMemo(() => groups.flatMap((g) => g.ids), [groups]);
  const unread = list.ids.some((id) => threads[id] && isThreadUnread(threads[id]));
  const names = alertChannelList(joined.map((c) => c.name));
  return (
    <ThreadListPane
      ws={ws}
      title={tr('lists.alerts')}
      label={tr('lists.alerts')}
      subtitle={names ? <p className="page-sub">{tr('lists.alertsSubtitle', { channels: names })}</p> : null}
      headerExtra={
        <div className="page-head-actions">
          <Menu label={tr('lists.alertsOptions')} items={[{ label: inboxText.markAllThreadsRead, icon: 'markAllRead', disabled: !unread, onSelect: () => void markAlertsRead() }]} />
        </div>
      }
      list={list}
      ids={ids}
      groups={groups}
      mentioned={mentioned}
      from="alerts"
      activeThreadId={activeThreadId}
      showChannel
      showDone
      onRetry={() => loadAlerts(ws)}
      empty={hiddenClosed ? <EmptyState title={tr('lists.noAlertsYet')}>{listText.closedThreads}</EmptyState> : <EmptyState title={tr('lists.noAlertsYet')} />}
      footer={
        <>
          {hiddenClosed && <ClosedNote onShow={() => setShowClosed(true)} />}
          {list.hasMore ? <LoadOlder count={list.ids.length} onMore={() => loadOlderAlerts()} /> : <p className="list-end">{tr('lists.thatSEveryAlert')}</p>}
        </>
      }
    />
  );
}
