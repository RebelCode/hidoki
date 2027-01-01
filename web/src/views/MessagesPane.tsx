import { memo, useEffect, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import type { Conversation, Id } from '../api/types.ts';
import { showsUnread } from '../lib/unread.ts';
import { loadArchivedConversations, markAllConversationsRead } from '../store/actions.ts';
import { isMuted } from '../store/text.ts';
import { useStore } from '../store/store.ts';
import { Avatar, AvatarPair } from '../ui/Avatar.tsx';
import { ConfirmDialog } from '../ui/ConfirmDialog.tsx';
import { Icon } from '../ui/Icon.tsx';
import { Menu } from '../ui/Menu.tsx';
import { RelativeTime } from '../ui/Time.tsx';
import { getMessagesFilter, getShowFormerMembers, MESSAGES_FILTERS, setMessagesFilter, setShowFormerMembers, usePref, type MessagesFilter } from '../lib/prefs.ts';
import { ConversationMenu, conversationKind, conversationSnippet, conversationTitle, isWithFormerMember } from './ConversationDialogs.tsx';
import { EmptyState, ErrorState, Loading } from './ListStates.tsx';
import { NewMessageDialog } from './lazyDialogs.ts';
import { PhoneLogo, PhoneTopActions } from './PageTop.tsx';
import { useShell } from './shellContext.ts';
import { t } from '../i18n/index.ts';

export const ConversationListRow = memo(function ConversationListRow({ id, ws, active, search }: { id: Id; ws: Id; active: boolean; search: string }) {
  const c = useStore((s) => s.conversations[id]);
  const users = useStore((s) => s.users);
  const meId = useStore((s) => s.me?.id);
  if (!c) return null;
  const nowSec = Math.floor(Date.now() / 1000);
  const unread = showsUnread(c, nowSec);
  const others = c.userIds.filter((u) => u !== meId);
  const title = conversationTitle(c, users, meId);
  const muted = isMuted(c.mutedUntil, nowSec);
  const kind = conversationKind(c);
  return (
    <li className={'trow trow-conversation' + (unread ? ' is-unread' : '') + (active ? ' is-active' : '') + (muted ? ' is-muted' : '')} data-conversation-id={id}>
      <span className="trow-dot" aria-hidden="true" />
      {kind === 'group' ? <AvatarPair users={[users[others[0]], users[others[1]]]} /> : <Avatar user={users[kind === 'self' ? (meId as Id) : others[0] ?? (meId as Id)]} size="l" />}
      <div className="trow-main">
        <Link className="trow-link" to={`/w/${ws}/msg/${id}${search}`} aria-current={active ? 'page' : undefined}>
          {unread && <span className="visually-hidden">{t('messagesPane.unread')} </span>}
          {title}
        </Link>
        <p className="trow-snippet">{conversationSnippet(c, users, meId)}</p>
      </div>
      <div className="trow-side">
        <span className="trow-side-line">
          {kind === 'group' && <span className="trow-members">{t('members.count', { count: c.userIds.length })}</span>}
          <span className="trow-time"><RelativeTime at={c.lastActiveAt} /></span>
        </span>
        {muted && <span className="trow-muted" title={t('messagesPane.muted')}><Icon name="speakerOff" label={t('messagesPane.muted')} /></span>}
      </div>
      <ConversationMenu conv={c} variant="row" className="trow-menu" />
    </li>
  );
});

// People shows one-on-one messages and notes to yourself; Groups shows the rest.
export function matchesMessagesFilter(c: Pick<Conversation, 'kind' | 'userIds'>, f: MessagesFilter): boolean {
  if (f === 'all') return true;
  return (conversationKind(c) === 'group') === (f === 'groups');
}

const FILTER_LABEL: Record<MessagesFilter, () => string> = {
  all: () => t('messagesPane.all'),
  people: () => t('messagesPane.people'),
  groups: () => t('messagesPane.groups'),
};

function MessagesFilterControl({ value, onChange, disabled }: { value: MessagesFilter; onChange: (f: MessagesFilter) => void; disabled: boolean }) {
  return (
    <div className="msg-filter">
      <div className="seg" role="tablist" aria-label={t('messagesPane.filterLabel')}>
        {MESSAGES_FILTERS.map((f) => (
          <button key={f} type="button" role="tab" aria-selected={value === f} disabled={disabled} className={'seg-item' + (value === f ? ' is-active' : '')} onClick={() => onChange(f)}>
            {FILTER_LABEL[f]()}
          </button>
        ))}
      </div>
    </div>
  );
}

export function MessagesPane({ ws, activeId }: { ws: Id; activeId?: Id }) {
  const meId = useStore((s) => s.me?.id);
  const filter = usePref(() => getMessagesFilter(meId));
  const setFilter = (f: MessagesFilter) => setMessagesFilter(meId, f);
  const ids = useStore((s) => s.conversationList.ids);
  const status = useStore((s) => s.conversationList.status);
  const conversations = useStore((s) => s.conversations);
  const users = useStore((s) => s.users);
  const showFormer = usePref(getShowFormerMembers);
  const { openSidebar } = useShell();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const archivedView = params.get('archived') === '1';
  const search = archivedView ? '?archived=1' : '';
  const [newOpen, setNewOpen] = useState(false);
  const [confirmAll, setConfirmAll] = useState(false);
  const [archived, setArchived] = useState<{ ids: Id[]; status: 'loading' | 'ready' | 'error' }>({ ids: [], status: 'loading' });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!archivedView) return;
    let live = true;
    setArchived((a) => ({ ...a, status: a.ids.length ? 'ready' : 'loading' }));
    loadArchivedConversations(ws).then(
      (list) => live && setArchived({ ids: list, status: 'ready' }),
      () => live && setArchived((a) => ({ ...a, status: 'error' })),
    );
    return () => {
      live = false;
    };
  }, [archivedView, ws, attempt]);

  const nowSec = Math.floor(Date.now() / 1000);
  const shownArchived = archived.ids.filter((id) => conversations[id]?.archived !== false);
  const list = archivedView ? shownArchived : ids.filter((id) => {
    const c = conversations[id];
    if (!c) return true;
    return !c.archived && (showFormer || id === activeId || showsUnread(c, nowSec) || !isWithFormerMember(c, users, meId));
  });
  const loading = archivedView ? archived.status === 'loading' && !list.length : !list.length && (status === 'loading' || status === 'idle');
  // Filtering is local, so it is instant and works offline on whatever is loaded.
  const shown = filter === 'all' ? list : list.filter((id) => conversations[id] && matchesMessagesFilter(conversations[id], filter));
  const showAll = <button type="button" className="btn" onClick={() => setFilter('all')}>{t('messagesPane.showAll')}</button>;

  return (
    <section className="pane pane-list pane-messages" aria-label={archivedView ? t('messagesPane.archivedMessages') : t('messagesPane.messages')}>
      <header className="pane-head">
        <button type="button" className="icon-btn only-narrow" onClick={openSidebar} aria-label={t('messagesPane.openNavigation')}><Icon name="menu" /></button>
        {!archivedView && <PhoneLogo ws={ws} />}
        {archivedView && (
          <button type="button" className="icon-btn" onClick={() => navigate(`/w/${ws}/msg`)} aria-label={t('messagesPane.backToMessages')} title={t('messagesPane.backToMessages')}><Icon name="back" /></button>
        )}
        <h1 className="pane-title">{archivedView ? t('messagesPane.archivedMessages') : t('messagesPane.messages')}</h1>
        <div className="pane-head-actions">
          <PhoneTopActions ws={ws} />
          <Menu label={t('messagesPane.messageOptions')} align="start" items={[
            { label: t('messagesPane.markAllRead'), icon: 'markAllDone', onSelect: () => setConfirmAll(true) },
            ...(archivedView ? [] : [{ label: t('messagesPane.archivedMessages'), icon: 'archive' as const, onSelect: () => navigate(`/w/${ws}/msg?archived=1`) }, { label: t('settings.account.showPeopleWhoLeft'), icon: 'user' as const, checked: showFormer, onSelect: () => setShowFormerMembers(!showFormer) }]),
          ]} />
          {!archivedView && (
            <button type="button" className="icon-btn icon-btn-accent" onClick={() => setNewOpen(true)} aria-label={t('messagesPane.newMessage')} title={t('messagesPane.newMessage')}>
              <Icon name="compose" />
            </button>
          )}
        </div>
      </header>
      <div className="pane-scroll">
        <MessagesFilterControl value={filter} onChange={setFilter} disabled={loading} />
        {loading ? (
          <Loading label={t('messagesPane.loadingMessages')} />
        ) : archivedView && archived.status === 'error' && !list.length ? (
          <ErrorState message={t('messagesPane.couldnTLoadArchived')} onRetry={() => setAttempt((n) => n + 1)} />
        ) : !list.length ? (
          archivedView ? (
            <EmptyState title={t('messagesPane.noArchivedMessages')}>{t('messagesPane.messagesYouArchiveShow')}</EmptyState>
          ) : (
            <EmptyState title={t('messagesPane.noMessagesYet')} action={<button type="button" className="btn btn-primary" onClick={() => setNewOpen(true)}>{t('messagesPane.newMessage')}</button>}>{t('messagesPane.talkOneOnOne')}</EmptyState>
          )
        ) : !shown.length ? (
          filter === 'groups' ? (
            <EmptyState title={t('messagesPane.noGroups')} action={showAll}>{t('messagesPane.noGroupsHint')}</EmptyState>
          ) : (
            <EmptyState title={t('messagesPane.noOneOnOne')} action={showAll} />
          )
        ) : (
          <ul className="thread-list">
            {shown.map((id) => <ConversationListRow key={id} id={id} ws={ws} active={id === activeId} search={search} />)}
          </ul>
        )}
      </div>
      <NewMessageDialog open={newOpen} onClose={() => setNewOpen(false)} ws={ws} />
      <ConfirmDialog open={confirmAll} onClose={() => setConfirmAll(false)} title={t('messagesPane.markAllMessagesAs')} description={t('messagesPane.thisActionCannotBe')} confirmLabel={t('messagesPane.markAllAsRead')} onConfirm={() => markAllConversationsRead()} />
    </section>
  );
}
