import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { Link, useNavigate } from 'react-router';
import type { Id, SavedItem } from '../api/types.ts';
import { t as tr } from '../i18n/index.ts';
import { SAVED_EMPTY } from '../lib/emptyStates.ts';
import { sharedLabel } from '../lib/files.ts';
import { deviceZone, dueChip, laterSpoken, reminderChip } from '../lib/laterTimes.ts';
import { copyCommentLink, copyMessageLink, copyThreadLink } from '../lib/links.ts';
import { toPlainText } from '../lib/mentions.ts';
import { shortForm } from '../lib/names.ts';
import { previewContent } from '../lib/preview.ts';
import { useOnline } from '../lib/online.ts';
import { completedList, groupInProgress } from '../lib/savedList.ts';
import { toast } from '../store/actions.ts';
import { loadSavedItems, setCompleted, unsaveItem, type SavedTarget } from '../store/later.ts';
import { loadScheduled } from '../store/scheduled.ts';
import { useStore } from '../store/store.ts';
import { Icon } from '../ui/Icon.tsx';
import { Menu, type MenuEntry } from '../ui/Menu.tsx';
import { threadPath } from '../ui/nav.ts';
import { openDueMenu, openRemindMenu } from '../ui/RemindMenu.tsx';
import { ActionSheet } from '../ui/ActionSheet.tsx';
import { ignoreRowTools, useLongPress } from '../ui/useLongPress.ts';
import { conversationKind, conversationTitle } from './ConversationDialogs.tsx';
import { EmptyState, ErrorState, Loading } from './ListStates.tsx';
import { scheduledPath, useHasScheduled } from './scheduledNote.tsx';
import { ChannelChip } from './ThreadRow.tsx';

// Saved as a Later list (entry 22): In progress (grouped "Due this week" and "Later") and
// Completed, then Send later's Scheduled tab when there is something scheduled.

export type SavedTab = 'open' | 'completed' | 'scheduled';

export const savedPath = (ws: Id, tab: SavedTab = 'open') => (tab === 'open' ? `/w/${ws}/saved` : tab === 'completed' ? `/w/${ws}/saved/completed` : scheduledPath(ws));

export function SavedTabs({ ws, tab }: { ws: Id; tab: SavedTab }) {
  const hasScheduled = useHasScheduled();
  const navigate = useNavigate();
  useEffect(() => void loadScheduled(ws), [ws]);
  const tabs: { id: SavedTab; label: string }[] = [
    { id: 'open', label: tr('later.inProgress') },
    { id: 'completed', label: tr('later.completed') },
    ...(hasScheduled || tab === 'scheduled' ? [{ id: 'scheduled' as const, label: tr('scheduled.tab') }] : []),
  ];
  const ref = useRef<HTMLDivElement>(null);
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft' && e.key !== 'Home' && e.key !== 'End') return;
    e.preventDefault();
    const i = tabs.findIndex((x) => x.id === tab);
    const n = e.key === 'Home' ? 0 : e.key === 'End' ? tabs.length - 1 : (i + (e.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
    navigate(savedPath(ws, tabs[n]!.id));
    requestAnimationFrame(() => ref.current?.querySelectorAll<HTMLElement>('[role="tab"]')[n]?.focus());
  };
  return (
    <div className="page-tools saved-tools">
      <div ref={ref} className="seg saved-tabs" role="tablist" aria-label={tr('scheduled.tabsLabel')} onKeyDown={onKey}>
        {tabs.map((x) => (
          <Link key={x.id} role="tab" aria-selected={tab === x.id} tabIndex={tab === x.id ? 0 : -1} className={'seg-item' + (tab === x.id ? ' is-active' : '')} to={savedPath(ws, x.id)}>{x.label}</Link>
        ))}
      </div>
    </div>
  );
}

const targetOf = (i: SavedItem): SavedTarget => ({ type: i.targetType, id: i.targetId, threadId: i.threadId, conversationId: i.conversationId });

export function SavedBody({ ws, tab }: { ws: Id; tab: 'open' | 'completed' }) {
  const all = useStore((s) => s.savedItems.items);
  const status = useStore((s) => s.savedItems[tab]);
  const error = useStore((s) => s.savedItems.error);
  useEffect(() => void loadSavedItems(ws, tab), [ws, tab]);
  const items = useMemo(() => Object.values(all).filter((i) => i.state === tab), [all, tab]);
  const now = Math.floor(Date.now() / 1000);
  if (status === 'error' && !items.length) return <ErrorState message={error} onRetry={() => void loadSavedItems(ws, tab, true)} />;
  if ((status === 'loading' || status === 'idle') && !items.length) return <Loading label={tr('later.loading')} />;
  if (!items.length) {
    return tab === 'open'
      ? <EmptyState title={SAVED_EMPTY.title} action={<Link className="btn btn-primary" to={`/w/${ws}/inbox`}>{SAVED_EMPTY.action}</Link>}>{SAVED_EMPTY.description}</EmptyState>
      : <EmptyState title={tr('later.emptyCompleted')} />;
  }
  if (tab === 'completed') {
    return <ul className="thread-list saved-list" aria-label={tr('later.completed')}>{completedList(items).map((i) => <SavedItemRow key={i.targetType + i.targetId} item={i} ws={ws} now={now} />)}</ul>;
  }
  const groups = groupInProgress(items, now);
  return (
    <>
      {([['dueThisWeek', tr('later.dueThisWeek'), groups.dueThisWeek], ['later', tr('later.later'), groups.later]] as const).map(([key, label, list]) => list.length > 0 && (
        <section key={key} className="trow-group" aria-label={label}>
          <h2 className="trow-group-head">{label}</h2>
          <ul className="thread-list saved-list">{list.map((i) => <SavedItemRow key={i.targetType + i.targetId} item={i} ws={ws} now={now} />)}</ul>
        </section>
      ))}
    </>
  );
}

function itemPath(ws: Id, i: SavedItem): string | null {
  if (i.targetType === 'message') return i.conversationId ? `/w/${ws}/msg/${i.conversationId}#m${i.targetId}` : null;
  const channelId = i.thread?.channelId ?? i.comment?.channelId;
  if (!channelId || !i.threadId) return null;
  return threadPath(ws, channelId, i.threadId, 'saved', i.targetType === 'comment' ? '#c' + i.targetId : '');
}

const completedLabel = (at: number) =>
  tr('later.completedOn', { date: new Intl.DateTimeFormat(undefined, { weekday: 'short', day: 'numeric', month: 'short' }).format(new Date(at * 1000)).replace(/,/g, '') });

function SavedItemRow({ item: i, ws, now }: { item: SavedItem; ws: Id; now: number }) {
  const users = useStore((s) => s.users);
  const meId = useStore((s) => s.me?.id);
  const channel = useStore((s) => {
    const id = i.thread?.channelId ?? i.comment?.channelId;
    return id ? s.channels[id] : undefined;
  });
  const online = useOnline();
  const navigate = useNavigate();
  const [sheet, setSheet] = useState(false);
  const hold = useLongPress({ onLong: () => setSheet(true), ignore: ignoreRowTools });
  const link = useRef<HTMLAnchorElement>(null);
  const rowRef = useRef<HTMLLIElement>(null);
  const t = targetOf(i);
  const creator = i.targetType === 'comment' ? i.comment?.creator : i.targetType === 'message' ? i.message?.creator : i.thread?.creator;
  const authorUser = creator != null ? users[creator] : undefined;
  const author = authorUser ? (authorUser.id === meId ? tr('conversationView.me') : authorUser.name) : tr('later.someone');
  const threadTitle = i.thread?.title ?? '';
  const conv = i.conversation;
  const oneOnOne = !!conv && conversationKind(conv) !== 'group';
  const convName = conv ? conversationTitle(conv, users, meId) : '';
  const head = i.targetType === 'thread' ? threadTitle
    : i.targetType === 'comment' ? tr('later.inPlace', { author: shortForm(author) || author, place: threadTitle })
      : oneOnOne ? author : tr('later.inPlace', { author: shortForm(author) || author, place: convName });
  const post = i.targetType === 'comment' ? i.comment : i.targetType === 'message' ? i.message : undefined;
  const content = i.targetType === 'thread' ? (i.thread?.snippet ?? i.thread?.content) : post && previewContent(post);
  const files = i.targetType === 'comment' ? i.comment?.attachments : i.targetType === 'message' ? i.message?.attachments : undefined;
  const snippet = toPlainText(content ?? '') || (files?.length ? sharedLabel(files) : '');
  const due = i.state === 'open' && i.dueAt != null ? dueChip(i.dueAt, now, deviceZone()) : null;
  const reminder = i.state === 'open' && i.remindAt != null && !i.remindedAt ? i.remindAt : null;
  const to = itemPath(ws, i);
  const spokenDue = i.dueAt != null ? new Intl.DateTimeFormat(undefined, { weekday: 'long', day: 'numeric', month: 'long' }).format(new Date(i.dueAt * 1000)).replace(/,/g, '') : '';
  const label = [
    i.targetType === 'thread' ? tr('later.labelThread', { title: threadTitle })
      : i.targetType === 'comment' ? tr('later.labelComment', { author, place: threadTitle })
        : oneOnOne ? tr('later.labelDirect', { author }) : tr('later.labelMessage', { author, place: convName }),
    ...(due ? [due.overdue ? tr('later.spokenOverdue', { date: spokenDue }) : tr('later.spokenDue', { date: spokenDue })] : []),
    ...(reminder ? [tr('later.spokenReminder', { time: laterSpoken(reminder) })] : []),
    ...(i.state === 'completed' && i.completedAt ? [completedLabel(i.completedAt)] : []),
  ].join(', ');
  const guard = (fn: () => void) => () => (online ? fn() : void toast({ tone: 'error', message: tr('later.offline') }));
  const anchor = () => rowRef.current?.querySelector<HTMLElement>('.saved-row-menu [aria-haspopup="menu"]') ?? rowRef.current;
  const copyLink = () => {
    if (i.targetType === 'thread' && i.thread) return void copyThreadLink(i.thread);
    if (i.targetType === 'comment' && i.comment) return void copyCommentLink(i.comment);
    if (i.targetType === 'message' && i.message) return void copyMessageLink(i.message);
  };
  const items: MenuEntry[] = [
    i.state === 'open'
      ? { id: 'complete', label: tr('later.markComplete'), icon: 'doneCircle', onSelect: guard(() => void setCompleted(t, true)) }
      : { id: 'complete', label: tr('later.markInProgress'), icon: 'undo', onSelect: guard(() => void setCompleted(t, false)) },
    { id: 'due', label: tr('later.setDueDateItem'), icon: 'clock', onSelect: guard(() => openDueMenu(t, anchor())) },
    { id: 'remind', label: tr('later.remindMeItem'), icon: 'bell', onSelect: guard(() => openRemindMenu(t, anchor())) },
    { separator: true },
    { id: 'open', label: tr('later.open'), icon: 'chevron', onSelect: () => to && navigate(to) },
    { id: 'link', label: tr('later.copyLink'), icon: 'link', onSelect: copyLink },
    { separator: true },
    { id: 'remove', label: tr('later.removeFromSaved'), icon: 'save', onSelect: guard(() => void unsaveItem(t)) },
  ];
  return (
    <li ref={rowRef} className={'trow saved-row' + (i.state === 'completed' ? ' is-completed' : '')} data-saved={i.targetType + ':' + i.targetId} {...hold}>
      <span className="trow-mark" aria-hidden="true"><Icon name={i.targetType === 'message' ? 'message' : i.targetType === 'thread' ? 'newThread' : 'quote'} /></span>
      <div className="trow-main">
        <div className="trow-head">
          {to ? <Link ref={link} className="trow-link" to={to} aria-label={label}>{head}</Link> : <span className="trow-link">{head}</span>}
        </div>
        <p className={'trow-snippet' + (i.targetType === 'thread' ? '' : ' saved-snippet')}>{snippet}</p>
        <p className="saved-meta">
          {i.state === 'completed' && i.completedAt != null && <span className="saved-completed">{completedLabel(i.completedAt)}</span>}
          {due && <span className={'saved-chip' + (due.overdue ? ' is-overdue' : '')}>{due.text}</span>}
          {reminder && <span className="saved-chip is-reminder"><Icon name="bell" />{reminderChip(reminder)}</span>}
        </p>
      </div>
      <div className="trow-side">
        {i.targetType !== 'message' ? (channel ? <ChannelChip channel={channel} /> : null) : <ChannelChip label={tr('lists.message')} />}
        <div className="saved-row-menu">
          <Menu label={tr('later.actions')} items={items} align="left-end" />
        </div>
      </div>
      {sheet && <ActionSheet open label={tr('later.actions')} title={head} entries={items} returnFocus={link} onClose={() => setSheet(false)} />}
    </li>
  );
}
