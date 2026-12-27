import { memo, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Popover } from '../ui/Popover.tsx';
import { Link } from 'react-router';
import type { Id } from '../api/types.ts';
import { toPlainText } from '../lib/mentions.ts';
import { sharedLabel } from '../lib/files.ts';
import { systemMessageText } from '../ui/SystemMessage.tsx';
import { isConversationUnread, isThreadUnread } from '../lib/unread.ts';
import { copyThreadLink } from '../lib/links.ts';
import { failedFor } from '../lib/failedPosts.ts';
import { onDraftChange } from '../lib/composerBus.ts';
import { draftText, rowStatuses } from '../lib/rowStatus.ts';
import { muteThread, setDone, setPinned, setStarred, setThreadRead } from '../store/actions.ts';
import { useEmailInEnabled } from '../lib/emailIn.ts';
import { ThreadDialogs, threadMenuEntries, threadSheetEntries, type ThreadDialogKind } from './ThreadDialogs.tsx';
import { openRemindMenu } from '../ui/RemindMenu.tsx';
import { useStore } from '../store/store.ts';
import { Avatar } from '../ui/Avatar.tsx';
import { ChannelIcon, channelColor, Icon } from '../ui/Icon.tsx';
import { Menu } from '../ui/Menu.tsx';
import { useRowGestures } from '../ui/useRowGestures.ts';
import { ActionSheet } from '../ui/ActionSheet.tsx';
import { PHONE_TOUCH, useMediaQuery } from '../ui/useLongPress.ts';
import { threadPath, type ListContext } from '../ui/nav.ts';
import { conversationKind, conversationTitle } from './ConversationDialogs.tsx';
import { RelativeTime } from '../ui/Time.tsx';
import { shortForm } from '../lib/names.ts';
import type { Channel } from '../api/types.ts';
import { listText, statusText } from './channelText.ts';
import { t as tr } from '../i18n/index.ts';
import { assignedInThread } from '../lib/followUps.ts';
import { AssignedLine } from './FollowUpsPane.tsx';

// Twist's channel tag on a list row: an outlined pill with the name and the channel's coloured "#" after it.
export function ChannelChip({ channel, label }: { channel?: Pick<Channel, 'id' | 'color' | 'name' | 'public' | 'symbol' | 'alerts'>; label?: string }) {
  return (
    <span className="trow-channel" style={channel ? ({ '--ch': channelColor(channel) } as React.CSSProperties) : undefined}>
      <span className="trow-channel-name">{channel?.name ?? label}</span>
      {channel && <ChannelIcon channel={channel} />}
    </span>
  );
}

function useDraft(id: Id): string {
  const meId = useStore((s) => s.me?.id);
  const [draft, setDraft] = useState(() => draftText(id));
  useEffect(() => {
    const check = () => setDraft(draftText(id));
    check();
    const off = onDraftChange(check);
    window.addEventListener('storage', check);
    window.addEventListener('focus', check);
    return () => {
      off();
      window.removeEventListener('storage', check);
      window.removeEventListener('focus', check);
    };
  }, [id, meId]);
  return draft;
}

export const ThreadRow = memo(function ThreadRow({ id, ws, from, active, showChannel, showDone, mentioned = false, selected = false, selecting = false, onToggle, onSelectMode, why }: { id: Id; ws: Id; from: ListContext; active: boolean; showChannel: boolean; showDone: boolean; mentioned?: boolean; selected?: boolean; selecting?: boolean; onToggle?: (id: Id, range: boolean) => void; onSelectMode?: (id: Id) => void; why?: string }) {
  const t = useStore((s) => s.threads[id]);
  const channel = useStore((s) => (t ? s.channels[t.channelId] : undefined));
  const snippetAuthor = useStore((s) => (t ? s.users[t.snippetCreator ?? t.creator] : undefined));
  const draft = useDraft(id);
  const meId = useStore((s) => s.me?.id);
  const failed = useStore((s) => !!s.comments[id]?.items.some((c) => c.failed)) || (meId !== undefined && failedFor(meId, id).length > 0);
  const admin = useStore((s) => s.workspaces.find((w) => w.id === s.wsId)?.role === 'ADMIN');
  const emailIn = useEmailInEnabled();
  const [dialog, setDialog] = useState<ThreadDialogKind | null>(null);
  const [showWhy, setShowWhy] = useState(false);
  const [sheet, setSheet] = useState(false);
  const link = useRef<HTMLAnchorElement>(null);
  const phoneTouch = useMediaQuery(PHONE_TOUCH);
  // A done thread (Done tab, or done and still in the Inbox) swipes back to the Inbox.
  const isDone = !!t?.done && t.inInbox !== false;
  // Touch: swipe toward the start of the line marks the thread done (or moves it back). Long-press
  // opens the row's actions in a bottom sheet on phones; on larger touch screens it opens the ⋯ menu where
  // rows can be selected, and otherwise shows why the thread sits where it does. Neither opens the thread.
  // The larger screens' long-press menu is the row's ⋯ menu with the same extra items as the sheet.
  const [pressMenu, setPressMenu] = useState(0);
  const gestures = useRowGestures<HTMLLIElement>({
    swipe: !!t && !selecting && !dialog && !showWhy && !sheet,
    onSwipe: () => {
      if (t) void setDone(t.id, !isDone);
    },
    longPress: selecting ? undefined : phoneTouch ? () => setSheet(true) : onSelectMode ? () => setPressMenu((n) => n + 1) : why ? () => setShowWhy(true) : undefined,
  });
  // The layer keeps the label it started with while the row slides back after the action.
  const [layerDone, setLayerDone] = useState(isDone);
  if (!gestures.swiping && layerDone !== isDone) setLayerDone(isDone);
  const pool = useStore((s) => s.followUps);
  if (!t) return null;
  // Inbox rows: "Assigned to you by Mark Zahra · due Fri 27 Dec", from my soonest open follow-up here.
  const assigned = from === 'inbox' || from === 'done' || from === 'favorites' ? assignedInThread(t.id, t.assignedFollowUps, pool, meId)[0] : undefined;
  // In select mode a click anywhere on the row toggles it; the row doesn't open.
  const toggleRow = selecting && onToggle ? {
    onClickCapture: (e: React.MouseEvent) => {
      if ((e.target as HTMLElement).closest('.trow-check')) return;
      e.preventDefault();
      e.stopPropagation();
      onToggle(id, e.shiftKey);
    },
  } : {};
  const unread = isThreadUnread(t);
  // Done threads read as read rows, as in Twist, even when they still hold unread comments.
  const looksUnread = unread && from !== 'done';
  const statuses = rowStatuses(t, mentioned, failed);
  const mask = t.mask && (t.snippetCreator === undefined || t.commentCount === 0) ? t.mask : null;
  const snippet = toPlainText(t.snippet ?? t.content) || (t.commentCount ? '' : systemMessageText(t.systemMessage) ?? '');
  // Channel lists show the time on the right; Inbox and Saved put it after the title and the channel tag on the right.
  const inChannel = from === 'channel';
  const mention = statuses.find((s) => s.key === 'mentioned');
  const author = mask?.name ?? (snippetAuthor ? (snippetAuthor.id === meId ? tr('conversationView.me') : shortForm(snippetAuthor.name) || snippetAuthor.shortName) : tr('threadRow.someone'));
  const time = <span className="trow-time"><RelativeTime at={t.lastUpdatedAt} /></span>;
  // The ⋯ menu and the long-press sheet share one list, so they can never drift apart.
  const entries = threadMenuEntries(t, { author: t.creator === meId, admin, unread, nowSec: Math.floor(Date.now() / 1000), emailIn, markDone: showDone, pin: inChannel }, {
    dialog: setDialog,
    save: (saved) => void setStarred(t.id, saved),
    unmute: () => void muteThread(t.id, null),
    done: (done) => void setDone(t.id, done),
    read: (read) => void setThreadRead(t.id, read),
    pin: (pinned) => void setPinned(t.id, pinned),
    copyLink: () => void copyThreadLink(t),
    remind: () => openRemindMenu({ type: 'thread', id: t.id }),
  });
  const pressEntries = threadSheetEntries(entries, why, () => setShowWhy(true), onSelectMode && (() => onSelectMode(id)));
  return (
    <>
      <li className={'trow' + (inChannel ? ' trow-in-channel' : '') + (looksUnread ? ' is-unread' : '') + (active ? ' is-active' : '') + (selected ? ' is-selected' : '') + (selecting ? ' is-selecting' : '') + (why ? ' has-why' : '')} data-thread-id={t.id} {...gestures.props} {...toggleRow}>
        {gestures.swiping && (
          <span className={'trow-swipe' + (layerDone ? ' is-undo' : '')} aria-hidden="true">
            <Icon name={layerDone ? 'undo' : 'doneCircle'} />
            <span className="trow-swipe-label">{layerDone ? tr('threadRow.swipeInbox') : tr('threadRow.swipeDone')}</span>
          </span>
        )}
        <span className={'trow-mark' + (mention ? ' is-mention' : '')} aria-hidden={mention ? undefined : true}>{mention && <Icon name={mention.icon} label={mention.label} />}</span>
        <span className="trow-lead">
          <Avatar user={snippetAuthor} mask={mask} size="l" />
          {onToggle && (
            <input
              type="checkbox"
              className="trow-check"
              checked={selected}
              aria-label={tr('threadRow.select', { title: t.title })}
              onClick={(e) => onToggle(t.id, e.shiftKey)}
              onChange={() => undefined}
            />
          )}
        </span>
        <div className="trow-main">
          <div className="trow-head">
            <Link ref={link} className="trow-link" to={threadPath(ws, t.channelId, t.id, from)} aria-current={active ? 'page' : undefined} title={why} aria-description={why}>
              {looksUnread && <span className="visually-hidden">{statusText.unread}: </span>}
              {t.blocked ? tr('safety.blockedThread') : t.title}
            </Link>
            {!inChannel && time}
          </div>
          <p className="trow-snippet">
            {draft ? (
              <>
                <span className="trow-draft">{listText.draft}</span>
                {draft}
              </>
            ) : (
              <>
                <span className="trow-author">{author}:</span> {snippet || sharedLabel(t.snippetAttachments, t.commentCount ? undefined : t.content)}
              </>
            )}
          </p>
          {assigned && <AssignedLine f={assigned} />}
          {why && (
            <Popover open={showWhy} onClose={() => setShowWhy(false)} className="why-popover" label={tr('threadRow.whyHere')} floating placement="down">
              <p className="why-popover-text">{why}</p>
            </Popover>
          )}
        </div>
        <div className="trow-side">
          {statuses.some((s) => s !== mention) && (
            <span className="trow-status">
              {statuses.filter((s) => s !== mention).map((s) => (
                s.key === 'reminder'
                  ? <span key={s.key} className="trow-status-icon is-reminder trow-reminder"><Icon name={s.icon} /><span>{s.label}</span></span>
                  : <span key={s.key} className={'trow-status-icon is-' + s.key} title={s.label}><Icon name={s.icon} label={s.label} /></span>
              ))}
            </span>
          )}
          {!inChannel && t.commentCount > 0 && (
            <span className="trow-count" title={tr('threadRow.comments', { count: t.commentCount })}>
              <Icon name="message" /> {t.commentCount}
            </span>
          )}
          {!inChannel && showChannel && channel && <ChannelChip channel={channel} />}
          {inChannel && time}
          {/* Twist: Inbox rows get a done button, channel and Saved rows a save button, then the thread menu */}
          {showDone ? (
            <button type="button" className="icon-btn trow-done" data-tour={t.done ? undefined : 'done'} onClick={() => setDone(t.id, !t.done)} aria-label={t.done ? tr('threadView.markNotDone') : tr('threadRow.markDone')} title={t.done ? tr('threadView.markNotDone') : tr('threadRow.markDoneE')}>
              <Icon name={t.done ? 'undo' : 'doneCircle'} />
            </button>
          ) : (
            <button type="button" className={'icon-btn trow-done' + (t.starred ? ' is-on' : '')} onClick={() => void setStarred(t.id, !t.starred)} aria-label={t.starred ? tr('threadRow.unsave') : tr('threadRow.save')} title={t.starred ? tr('threadRow.unsave') : tr('threadRow.save')}>
              <Icon name="save" />
            </button>
          )}
          <div className="trow-menu">
            <Menu
              label={tr('threadRow.threadActions')}
              triggerClassName="icon-btn"
              align="left-end"
              openKey={pressMenu}
              onOpenChange={(open) => { if (!open) setPressMenu(0); }}
              items={pressMenu ? pressEntries : entries}
            />
          </div>
        </div>
        {dialog && <ThreadDialogs thread={t} kind={dialog} onClose={() => setDialog(null)} onMoved={() => setDialog(null)} onDeleted={() => setDialog(null)} />}
      </li>
      {/* Outside the row, so taps in the sheet never reach the row's swipe and long-press handlers. */}
      {sheet && createPortal(
        <ActionSheet open label={tr('sheet.threadActions')} title={t.blocked ? tr('safety.blockedThread') : t.title} entries={pressEntries} returnFocus={link} onClose={() => setSheet(false)} />,
        document.body,
      )}
    </>
  );
});

export const ConversationRow = memo(function ConversationRow({ id, ws, active }: { id: Id; ws: Id; active: boolean }) {
  const c = useStore((s) => s.conversations[id]);
  const users = useStore((s) => s.users);
  const meId = useStore((s) => s.me?.id);
  if (!c) return null;
  const unread = isConversationUnread(c);
  const others = c.userIds.filter((u) => u !== meId);
  const title = conversationTitle(c, users, meId);
  const author = c.snippetCreator !== undefined ? users[c.snippetCreator] : undefined;
  const snippet = toPlainText(c.snippet ?? '') || (c.snippetAttachments?.length ? sharedLabel(c.snippetAttachments) : '');
  const kind = conversationKind(c);
  return (
    <li className={'trow trow-conversation' + (unread ? ' is-unread' : '') + (active ? ' is-active' : '')}>
      <span className="trow-dot" aria-hidden="true" />
      {kind === 'group' ? <span className="group-badge group-badge-l" aria-hidden="true">{c.userIds.length}</span> : <Avatar user={users[kind === 'self' ? (meId as Id) : others[0]]} size="l" />}
      <div className="trow-main">
        <Link className="trow-link" to={`/w/${ws}/msg/${id}`} aria-current={active ? 'page' : undefined}>
          {unread && <span className="visually-hidden">{tr('threadRow.unread')} </span>}
          {title}
        </Link>
        {snippet && (
          <p className="trow-snippet">
            {author && author.id !== meId && kind === 'group' && <span className="trow-author">{author.shortName}: </span>}
            {snippet}
          </p>
        )}
      </div>
      <div className="trow-side">
        <span className="trow-time"><RelativeTime at={c.lastActiveAt} /></span>
      </div>
    </li>
  );
});
