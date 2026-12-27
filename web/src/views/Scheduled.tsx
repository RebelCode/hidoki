import { useEffect, useMemo, useRef, useState } from 'react';
import type { Id, ScheduledPost } from '../api/types.ts';
import { t as tr } from '../i18n/index.ts';
import { sharedLabel } from '../lib/files.ts';
import { laterLabel, laterSpoken } from '../lib/laterTimes.ts';
import { copyToClipboard } from '../lib/links.ts';
import { toPlainText } from '../lib/mentions.ts';
import { useOnline } from '../lib/online.ts';
import { errorMessage, toast } from '../store/actions.ts';
import { deleteScheduled, ensureThread, loadScheduled, sendScheduledNow, updateScheduled } from '../store/scheduled.ts';
import { scheduledList, type State } from '../store/state.ts';
import { useStore } from '../store/store.ts';
import { ConfirmDialog } from '../ui/ConfirmDialog.tsx';
import { Icon } from '../ui/Icon.tsx';
import { Menu, type MenuEntry } from '../ui/Menu.tsx';
import { ActionSheet } from '../ui/ActionSheet.tsx';
import { isPhoneWidth, SendLaterMenu } from '../ui/SendLaterMenu.tsx';
import { ignoreRowTools, useLongPress } from '../ui/useLongPress.ts';
import { conversationTitle } from './ConversationDialogs.tsx';
import { ScheduledEditDialog } from './lazyDialogs.ts';
import { EmptyState, ErrorState, Loading } from './ListStates.tsx';
import { ChannelChip } from './ThreadRow.tsx';

// The Scheduled tab in Saved: the list of scheduled and failed posts, and what each row's menu does.

export function ScheduledBody({ ws }: { ws: Id }) {
  const scheduled = useStore((s) => s.scheduled);
  const rows = useMemo(() => scheduledList(scheduled), [scheduled]);
  useEffect(() => void loadScheduled(ws), [ws]);
  // Held here with its own copy of the post, so the dialog and what's typed in it stay when the post
  // goes out and its row leaves the list.
  const [editing, setEditing] = useState<ScheduledPost | null>(null);
  return (
    <>
      <ScheduledList ws={ws} scheduled={scheduled} rows={rows} onEdit={setEditing} />
      {editing && <ScheduledEditDialog open p={editing} onClose={() => setEditing(null)} />}
    </>
  );
}

function ScheduledList({ ws, scheduled, rows, onEdit }: { ws: Id; scheduled: State['scheduled']; rows: ScheduledPost[]; onEdit: (p: ScheduledPost) => void }) {
  if (scheduled.status === 'error' && !rows.length) return <ErrorState message={scheduled.error} onRetry={() => void loadScheduled(ws, true)} />;
  if ((scheduled.status === 'loading' || scheduled.status === 'idle') && !rows.length) return <Loading label={tr('scheduled.loading')} />;
  if (!rows.length) return <EmptyState title={tr('scheduled.emptyTitle')}>{tr('scheduled.emptyBody')}</EmptyState>;
  return (
    <ul className="thread-list scheduled-list" aria-label={tr('scheduled.tab')}>
      {rows.map((p) => <ScheduledRow key={p.id} p={p} onEdit={() => onEdit(p)} />)}
    </ul>
  );
}

// Where the post goes: the channel for a thread or comment, the person or group for a message.
function usePlace(p: ScheduledPost) {
  const conv = useStore((s) => (p.conversationId != null ? s.conversations[p.conversationId] : undefined));
  const users = useStore((s) => s.users);
  const meId = useStore((s) => s.me?.id);
  const channelId = useStore((s) => (p.kind === 'thread' ? p.channelId : p.threadId != null ? s.threads[p.threadId]?.channelId : undefined) ?? undefined);
  const channel = useStore((s) => (channelId != null ? s.channels[channelId] : undefined));
  if (p.kind === 'message') return { label: conv ? conversationTitle(conv, users, meId) : tr('lists.directMessage'), channel: undefined };
  return { label: channel?.name ?? '', channel };
}

function ScheduledRow({ p, onEdit }: { p: ScheduledPost; onEdit: () => void }) {
  const place = usePlace(p);
  useEffect(() => {
    if (p.threadId != null) ensureThread(p.threadId);
  }, [p.threadId]);
  const threadTitle = useStore((s) => (p.threadId != null ? s.threads[p.threadId]?.title : undefined));
  const online = useOnline();
  const [dialog, setDialog] = useState<null | 'time' | 'delete'>(null);
  const timeAnchor = useRef<HTMLSpanElement>(null);
  const failed = p.status === 'failed';
  const snippet = toPlainText(p.content).trim();
  const head = p.kind === 'thread' ? p.title ?? '' : p.kind === 'comment' ? tr('scheduled.replyIn', { title: threadTitle ?? tr('lists.thread') }) : place.label;
  const guard = (fn: () => void) => () => (online ? fn() : offlineToast());
  const items: MenuEntry[] = [
    { label: tr('scheduled.sendNow'), icon: 'send', onSelect: guard(() => void sendScheduledNow(p.id)) },
    { label: tr('scheduled.edit'), icon: 'pencil', onSelect: guard(onEdit) },
    { label: tr('scheduled.changeTime'), icon: 'clock', onSelect: guard(() => setDialog('time')) },
    { label: tr('scheduled.copyText'), icon: 'copyText', onSelect: () => void copyToClipboard(p.content, tr('scheduled.copied')) },
    { separator: true },
    { label: tr('scheduled.delete'), icon: 'trash', destructive: true, onSelect: guard(() => setDialog('delete')) },
  ];
  const [sheet, setSheet] = useState(false);
  const hold = useLongPress({ onLong: () => setSheet(true), ignore: ignoreRowTools });
  const openButton = useRef<HTMLButtonElement>(null);
  return (
    <li className={'scheduled-row' + (failed ? ' is-failed' : '')} data-scheduled-id={p.id} {...hold}>
      <span className="trow-mark" aria-hidden="true"><Icon name={p.kind === 'message' ? 'message' : p.kind === 'thread' ? 'newThread' : 'quote'} /></span>
      <div className="trow-main scheduled-main">
        <div className="trow-head">
          <button ref={openButton} type="button" className={'scheduled-open' + (p.kind === 'thread' ? ' is-title' : '')} onClick={guard(onEdit)}>{head}</button>
        </div>
        <p className="scheduled-snippet">{snippet || (p.attachments.length ? sharedLabel(p.attachments) : p.poll ? tr('polls.chip', { question: p.poll.question }) : '')}</p>
        {p.attachments.length > 0 && snippet && <p className="scheduled-meta"><Icon name="paperclip" /> {tr('scheduled.attachmentCount', { count: p.attachments.length })}</p>}
        {failed && p.error && <p className="scheduled-error" role="note">{p.error.message}</p>}
      </div>
      <div className="trow-side scheduled-side">
        {p.kind !== 'message' ? <ChannelChip channel={place.channel} label={place.label} /> : <ChannelChip label={place.label} />}
        <span ref={timeAnchor} className={'scheduled-chip' + (failed ? ' is-failed' : '')} aria-label={failed ? tr('scheduled.notSent') : laterSpoken(p.sendAt)}>
          {failed ? tr('scheduled.notSent') : laterLabel(p.sendAt)}
        </span>
        <Menu label={tr('scheduled.actions')} items={items} />
      </div>
      {sheet && <ActionSheet open label={tr('scheduled.actions')} title={head} entries={items} returnFocus={openButton} onClose={() => setSheet(false)} />}
      <SendLaterMenu open={dialog === 'time'} sheet={isPhoneWidth()} anchor={timeAnchor} current={p.sendAt} recipients={[]}
        onClose={() => setDialog((d) => (d === 'time' ? null : d))} onPick={(at) => void updateScheduled(p.id, { sendAt: at }).catch((e) => toast({ tone: 'error', message: errorMessage(e) }))} />
      <ConfirmDialog open={dialog === 'delete'} onClose={() => setDialog(null)} onConfirm={async () => { await deleteScheduled(p.id); setDialog(null); }}
        title={tr('scheduled.deleteTitle')} description={tr('scheduled.deleteBody')} confirmLabel={tr('scheduled.deleteConfirm')} destructive />
    </li>
  );
}

const offlineToast = () => void toast({ tone: 'error', message: tr('scheduled.offline') });
