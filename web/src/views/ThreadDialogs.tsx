import { useEffect, useMemo, useRef, useState } from 'react';
import type { Channel, Id, Thread } from '../api/types.ts';
import { api } from '../api/client.ts';
import { closeThread, deleteThread, moveThread, muteThread, renameThread, reopenThread, saveNotesToNotion } from '../store/actions.ts';
import { useStore } from '../store/store.ts';
import { afterEdit, DRAFT_OFF, draftKey, startDraft, type DraftRun, type SummaryDraft } from './summaryDraft.ts';
import { isMuted, muteUntil, type MuteDuration } from '../store/text.ts';
import { ConfirmDialog } from '../ui/ConfirmDialog.tsx';
import { Dialog } from '../ui/Dialog.tsx';
import { ChannelIcon } from '../ui/Icon.tsx';
import { EmailInDialog, emailInText } from './EmailInDialog.tsx';
import { CreateIssueDialog, SaveToNotionDialog } from './IntegrationDialogs.tsx';
import { useAvailable } from '../lib/integrations.ts';
import type { MenuEntry } from '../ui/Menu.tsx';
import { summariesOn } from '../lib/ai.ts';
import { hotkeyCaps } from '../lib/hotkeys.ts';
import { t as tr } from '../i18n/index.ts';

export type ThreadDialogKind = 'mute' | 'close' | 'reopen' | 'move' | 'title' | 'delete' | 'email' | 'github' | 'notion';

export interface ThreadMenuThread {
  starred?: boolean;
  mutedUntil?: number | null;
  done?: boolean;
  pinned: boolean;
  closed: boolean;
}

export interface ThreadMenuFlags {
  author: boolean;
  admin: boolean;
  unread: boolean;
  nowSec: number;
  // Set when the server has email-in turned on.
  emailIn?: boolean;
  // Set when the workspace has GitHub connected, and when the thread's channel has a Notion destination.
  github?: boolean;
  notion?: boolean;
  // Twist's list rows lead with Mark done; channel rows and the thread view add Pin thread.
  markDone?: boolean;
  pin?: boolean;
}

export interface ThreadMenuOps {
  dialog: (kind: ThreadDialogKind) => void;
  save: (saved: boolean) => void;
  unmute: () => void;
  done: (done: boolean) => void;
  read: (read: boolean) => void;
  pin: (pinned: boolean) => void;
  copyLink: () => void;
  // Remind me (entry 22): opens the Remind me menu for the thread.
  remind?: () => void;
  // Suggest follow-ups (AI), offered when the person may: see canSuggest in store/followUpSuggestions.ts.
  suggestFollowUps?: () => void;
  // Thread details: offered where the panel can open (the thread view), not on list rows.
  details?: () => void;
}

// Twist's thread menu (threadViewHeaderMenu), in its order and groups; the same menu serves list rows and the thread view.
export function threadMenuEntries(t: ThreadMenuThread, f: ThreadMenuFlags, ops: ThreadMenuOps): MenuEntry[] {
  const muted = isMuted(t.mutedUntil, f.nowSec);
  const head: MenuEntry[] = [
    ...(f.markDone ? [{ label: t.done ? tr('threadView.markNotDone') : tr('threadView.markDone'), icon: t.done ? 'undo' as const : 'doneCircle' as const, shortcut: hotkeyCaps(t.done ? 'notDone' : 'done'), onSelect: () => ops.done(!t.done) }] : []),
    ...(f.author ? [{ label: tr('threadDialogs.editThreadTitle'), icon: 'pencil' as const, onSelect: () => ops.dialog('title') }] : []),
  ];
  return [
    ...head,
    ...(head.length ? [{ separator: true as const }] : []),
    { label: t.starred ? tr('threadDialogs.unsaveThread') : tr('threadDialogs.saveThread'), icon: 'save', shortcut: hotkeyCaps('toggleSave'), onSelect: () => ops.save(!t.starred) },
    ...(ops.remind ? [{ id: 'remind', label: tr('later.remindThread'), icon: 'bell' as const, shortcut: hotkeyCaps('remindMe'), onSelect: ops.remind }] : []),
    { label: muted ? tr('threadDialogs.unmuteThread') : tr('threadDialogs.muteThread'), icon: muted ? 'bell' : 'mute', shortcut: hotkeyCaps('toggleMute'), onSelect: () => (muted ? ops.unmute() : ops.dialog('mute')) },
    { label: f.unread ? tr('threadDialogs.markRead') : tr('threadDialogs.markUnread'), icon: f.unread ? 'markAllDone' : 'markUnread', shortcut: hotkeyCaps('toggleRead'), onSelect: () => ops.read(f.unread) },
    { separator: true },
    ...(ops.details ? [{ id: 'details', label: tr('threadDetails.title'), icon: 'info' as const, shortcut: hotkeyCaps('threadDetails'), onSelect: ops.details }] : []),
    { label: tr('threadDialogs.copyLinkToThread'), icon: 'link', onSelect: ops.copyLink },
    ...suggestEntry(ops.suggestFollowUps),
    ...(f.emailIn ? [{ label: emailInText.menuThread, icon: 'envelope' as const, onSelect: () => ops.dialog('email') }] : []),
    ...(f.github ? [{ label: tr('integrations.createGithubIssue'), icon: 'code' as const, onSelect: () => ops.dialog('github') }] : []),
    ...(f.notion ? [{ label: tr('integrations.saveToNotion'), icon: 'archive' as const, onSelect: () => ops.dialog('notion') }] : []),
    { separator: true },
    ...(f.pin ? [{ label: t.pinned ? tr('threadDialogs.unpinThread') : tr('threadDialogs.pinThread'), icon: 'pinThread' as const, shortcut: hotkeyCaps('togglePin'), onSelect: () => ops.pin(!t.pinned) }] : []),
    { label: tr('threadDialogs.moveThread'), icon: 'moveThread', shortcut: hotkeyCaps('move'), onSelect: () => ops.dialog('move') },
    { label: t.closed ? tr('threadDialogs.reopenThread') : tr('threadDialogs.closeThread'), icon: 'closeThread', shortcut: hotkeyCaps(t.closed ? 'replyReopen' : 'close'), onSelect: () => ops.dialog(t.closed ? 'reopen' : 'close') },
    ...(f.author || f.admin ? [{ label: tr('threadDialogs.deleteThread'), icon: 'bin' as const, onSelect: () => ops.dialog('delete') }] : []),
  ];
}

// A thread row's long-press: the row's ⋯ entries, then why the thread is there and Select, on the rows that have them.
export function threadSheetEntries(entries: MenuEntry[], why: string | undefined, showWhy: () => void, select?: () => void): MenuEntry[] {
  const extra: MenuEntry[] = [
    ...(why ? [{ label: tr('threadRow.whyHere'), icon: 'info' as const, onSelect: showWhy }] : []),
    ...(select ? [{ label: tr('lists.select'), icon: 'check' as const, onSelect: select }] : []),
  ];
  return extra.length ? [...entries, { separator: true }, ...extra] : entries;
}

export interface CommentMenuOps {
  edit: () => void;
  markUnread: () => void;
  copyThreadLink: () => void;
  copyLink: () => void;
  copyText: () => void;
  quote: () => void;
  remove: () => void;
  issue?: () => void;
  // Offered to the author and admins when the post shows a link preview.
  removePreview?: () => void;
  // Create follow-up…: offered on posts that are sent (not pending or failed).
  followUp?: () => void;
  // Suggest follow-ups: only where the AI is offered and the person may create follow-ups.
  suggestFollowUps?: () => void;
  // Offered on other people's posts only; the app passes them, tests of the base menu don't.
  report?: () => void;
  block?: () => void;
  // Saved and Remind me (entry 22).
  save?: () => void;
  remind?: () => void;
  // Given when the post's poll is open and you made it or are an admin.
  closePoll?: () => void;
}

const closePollEntry = (ops: Pick<CommentMenuOps, 'closePoll'>): MenuEntry[] =>
  ops.closePoll ? [{ label: tr('polls.closePoll'), icon: 'poll' as const, onSelect: ops.closePoll }] : [];

// Report, and block or unblock the author, at the foot of the menu of someone else's post.
function safetyEntries(blocked: boolean | undefined, ops: Pick<CommentMenuOps, 'report' | 'block'>): MenuEntry[] {
  if (!ops.report && !ops.block) return [];
  return [
    { separator: true as const },
    ...(ops.report ? [{ label: tr('safety.report'), icon: 'flag' as const, onSelect: ops.report }] : []),
    ...(ops.block ? [{ label: blocked ? tr('safety.unblock') : tr('safety.block'), icon: 'block' as const, onSelect: ops.block }] : []),
  ];
}

// "Remove link preview": for the post's author and admins, when the post shows one.
export function removePreviewEntry(f: { mine: boolean; admin: boolean; preview?: boolean }, remove?: () => void): MenuEntry[] {
  return f.preview && remove && (f.mine || f.admin) ? [{ label: tr('threadDialogs.removeLinkPreview'), icon: 'eyeOff' as const, onSelect: remove }] : [];
}

// "Create follow-up…", after Mark unread and Remind me in every post menu (comments, first posts, messages).
export function followUpEntry(onSelect: (() => void) | undefined): MenuEntry[] {
  return onSelect ? [{ id: 'followUp', label: tr('followUps.menuCreate'), icon: 'doneCircle' as const, shortcut: hotkeyCaps('commentFollowUp'), onSelect }] : [];
}

// "Suggest follow-ups", directly below "Create follow-up…" in post menus and after "Copy link to thread" in the thread menu.
export function suggestEntry(onSelect: (() => void) | undefined): MenuEntry[] {
  return onSelect ? [{ id: 'suggestFollowUps', label: tr('followUps.suggest.menu'), icon: 'sparkle' as const, onSelect }] : [];
}

export function commentMenuEntries(f: { mine: boolean; admin: boolean; github?: boolean; blocked?: boolean; saved?: boolean; preview?: boolean }, ops: CommentMenuOps): MenuEntry[] {
  // Twist's comment menu: links and text first, then read state, then delete (not in red)
  return [
    { id: 'quote', label: tr('threadDialogs.quoteReply'), icon: 'quote' as const, shortcut: hotkeyCaps('commentQuote'), onSelect: ops.quote },
    ...(f.mine ? [{ label: tr('threadDialogs.editComment'), icon: 'pencil' as const, shortcut: hotkeyCaps('commentEdit'), onSelect: ops.edit }] : []),
    { label: tr('threadDialogs.copyLinkToComment'), icon: 'link', onSelect: ops.copyLink },
    { label: tr('threadDialogs.copyText'), icon: 'copyText', shortcut: hotkeyCaps('commentCopyText'), onSelect: ops.copyText },
    ...(ops.save ? [{ id: 'save', label: f.saved ? tr('later.removeFromSaved') : tr('later.saveComment'), icon: 'save' as const, onSelect: ops.save }] : []),
    { label: tr('threadDialogs.markUnread'), icon: 'markUnread', shortcut: hotkeyCaps('commentUnread'), onSelect: ops.markUnread },
    ...(ops.remind ? [{ id: 'remind', label: tr('later.remindMeItem'), icon: 'bell' as const, shortcut: hotkeyCaps('remindMe'), onSelect: ops.remind }] : []),
    ...followUpEntry(ops.followUp),
    ...suggestEntry(ops.suggestFollowUps),
    ...(f.github && ops.issue ? [{ label: tr('integrations.createGithubIssue'), icon: 'code' as const, onSelect: ops.issue }] : []),
    ...removePreviewEntry(f, ops.removePreview),
    ...closePollEntry(ops),
    ...(f.mine ? [] : safetyEntries(f.blocked, ops)),
    ...(f.mine || f.admin ? [{ separator: true as const }, { label: tr('threadDialogs.deleteComment'), icon: 'bin' as const, shortcut: hotkeyCaps('commentDelete'), onSelect: ops.remove }] : []),
  ];
}

export function threadPostMenuEntries(f: { author: boolean; admin?: boolean; blocked?: boolean; preview?: boolean }, ops: Pick<CommentMenuOps, 'edit' | 'markUnread' | 'copyThreadLink' | 'copyText' | 'quote' | 'report' | 'block' | 'removePreview' | 'remind' | 'closePoll' | 'followUp' | 'suggestFollowUps'>): MenuEntry[] {
  return [
    { id: 'quote', label: tr('threadDialogs.quoteReply'), icon: 'quote' as const, shortcut: hotkeyCaps('commentQuote'), onSelect: ops.quote },
    ...(f.author ? [{ label: tr('threadDialogs.editThread'), icon: 'edit' as const, onSelect: ops.edit }] : []),
    { label: tr('threadDialogs.markUnread'), icon: 'unread', onSelect: ops.markUnread },
    ...(ops.remind ? [{ id: 'remind', label: tr('later.remindMeItem'), icon: 'bell' as const, shortcut: hotkeyCaps('remindMe'), onSelect: ops.remind }] : []),
    ...followUpEntry(ops.followUp),
    ...suggestEntry(ops.suggestFollowUps),
    { separator: true },
    { label: tr('threadDialogs.copyLinkToThread'), icon: 'copy', onSelect: ops.copyThreadLink },
    { label: tr('threadDialogs.copyText'), icon: 'file', onSelect: ops.copyText },
    ...removePreviewEntry({ mine: f.author, admin: !!f.admin, preview: f.preview }, ops.removePreview),
    ...closePollEntry(ops),
    ...(f.author ? [] : safetyEntries(f.blocked, ops)),
  ];
}

export const MUTE_CHOICES: { label: string; value: MuteDuration }[] = [
  { get label() { return tr('threadDialogs.minutes30'); }, value: '30min' },
  { get label() { return tr('lib.snooze.hours', { count: 1 }); }, value: { hours: 1 } },
  { get label() { return tr('lib.snooze.hours', { count: 8 }); }, value: { hours: 8 } },
  { get label() { return tr('lib.snooze.hours', { count: 24 }); }, value: { hours: 24 } },
  { get label() { return tr('threadDialogs.indefinitely'); }, value: 'indefinitely' },
];

function MuteBody({ onClose, onSave }: { onClose: () => void; onSave: (until: number) => void }) {
  const [choice, setChoice] = useState(1);
  return (
    <form
      className="thread-dialog-body"
      onSubmit={(e) => {
        e.preventDefault();
        onSave(muteUntil(MUTE_CHOICES[choice].value, Math.floor(Date.now() / 1000)));
        onClose();
      }}
    >
      <p className="confirm-text">{tr('threadDialogs.turnOffNotificationsAnd')}</p>
      <div className="choice-list" role="radiogroup" aria-label={tr('threadDialogs.muteThisThreadFor')}>
        {MUTE_CHOICES.map((c, i) => (
          <label key={c.label} className="choice">
            <input type="radio" name="mute-span" checked={choice === i} onChange={() => setChoice(i)} />
            <span>{c.label}</span>
          </label>
        ))}
      </div>
      <div className="confirm-actions">
        <button type="button" className="btn" onClick={onClose}>{tr('threadDialogs.cancel')}</button>
        <button type="submit" className="btn btn-primary">{tr('threadDialogs.save')}</button>
      </div>
    </form>
  );
}

function useSummaryDraft(thread: Thread, open: boolean, text: string, setText: (t: string) => void) {
  const enabled = useStore(summariesOn);
  const [draft, setDraft] = useState<SummaryDraft>(DRAFT_OFF);
  const typed = useRef(text);
  typed.current = text;
  // Read when the dialog opens: a post arriving while it's open doesn't ask again.
  const lastObjIndex = useRef(thread.lastObjIndex);
  lastObjIndex.current = thread.lastObjIndex;
  const run = useRef<DraftRun | null>(null);
  useEffect(() => {
    if (!open || !enabled) {
      setDraft(DRAFT_OFF);
      return;
    }
    const current = startDraft(draftKey(thread.id, lastObjIndex.current), (signal) => api.draftThreadSummary(thread.id, signal), {
      typed: () => typed.current,
      fill: setText,
      set: setDraft,
    });
    run.current = current;
    return () => {
      current.cancel();
      run.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, enabled, thread.id]);
  const skip = () => {
    run.current?.cancel();
    if (draft.phase === 'kept' && text === draft.text) setText('');
    setDraft({ phase: 'skipped', text: '' });
  };
  const edited = (next: string) => {
    if (draft.phase === 'writing') run.current?.cancel();
    setDraft((d) => afterEdit(d, next));
  };
  return { draft, skip, edited, asSummary: draft.phase === 'kept' && !!text.trim(), untouched: draft.phase === 'kept' && text === draft.text };
}

// Save notes to Notion alongside closing: offered only where the thread's channel has a destination.
type NotionChoice = { destination: string; on: boolean; set: (on: boolean) => void };

function ConclusionBody({ mode, text, setText, onDismiss, onSubmit, summary, notion }: { mode: 'close' | 'reopen'; text: string; setText: (t: string) => void; onDismiss: () => void; onSubmit: (text: string, asSummary: boolean) => Promise<void>; summary: ReturnType<typeof useSummaryDraft>; notion: NotionChoice | null }) {
  const [busy, setBusy] = useState(false);
  const closing = mode === 'close';
  const { phase } = summary.draft;
  const drafting = closing && (phase === 'writing' || phase === 'kept');
  return (
    <form
      className="thread-dialog-body"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        try {
          await onSubmit(text, summary.asSummary);
        } finally {
          setBusy(false);
        }
      }}
    >
      {closing && <p className="confirm-text">{tr('threadDialogs.thisChangeWillBe')}</p>}
      <label className="field">
        <span className="field-label">{!closing ? tr('threadDialogs.commentToReopen') : drafting ? tr('threadDialogs.summary') : tr('threadDialogs.conclusion')}</span>
        <textarea
          className="input"
          rows={drafting ? 6 : 4}
          autoFocus
          value={text}
          aria-busy={phase === 'writing'}
          onChange={(e) => {
            summary.edited(e.target.value);
            setText(e.target.value);
          }}
          placeholder={phase === 'writing' ? tr('threadDialogs.summaryWriting') : closing ? tr('threadDialogs.whatWasTheOutcome') : ''}
        />
      </label>
      {drafting && (
        <p className="field-hint summary-hint" role="status">
          <span>{phase === 'kept' ? tr('threadDialogs.summaryDrafted') : ''}</span>
          <button type="button" className="link-btn" onClick={summary.skip} disabled={busy}>{tr('threadDialogs.summarySkip')}</button>
        </p>
      )}
      {closing && phase === 'failed' && <p className="field-hint" role="status">{tr('threadDialogs.summaryFailed')}</p>}
      {closing && phase === 'unavailable' && <p className="field-hint" role="status">{tr('threadDialogs.summaryUnavailable')}</p>}
      {closing && notion && (
        <div className="stack">
          <label className="row">
            <input type="checkbox" checked={notion.on} onChange={(e) => notion.set(e.target.checked)} disabled={busy} />
            <span>{tr('threadDialogs.saveNotesToNotion')}</span>
          </label>
          <p className="field-hint">{tr('threadDialogs.saveNotesToNotionHint', { destination: notion.destination })}</p>
        </div>
      )}
      <div className="confirm-actions">
        <button type="button" className="btn" onClick={onDismiss} disabled={busy}>{tr('threadDialogs.cancel')}</button>
        <button type="submit" className="btn btn-primary" disabled={busy}>{closing ? tr('threadDialogs.closeThread2') : tr('threadDialogs.reopenThread2')}</button>
      </div>
    </form>
  );
}

export function movableChannels(channels: Record<Id, Channel>, currentId: Id): Channel[] {
  return Object.values(channels)
    .filter((c) => c.id !== currentId && !c.archived && c.isMember !== false)
    .sort((a, z) => a.name.localeCompare(z.name));
}

function TitleBody({ thread, onClose }: { thread: Thread; onClose: () => void }) {
  const [title, setTitle] = useState(thread.title);
  const [busy, setBusy] = useState(false);
  return (
    <form
      className="thread-dialog-body"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        await renameThread(thread.id, title);
        setBusy(false);
        onClose();
      }}
    >
      <label className="field">
        <span className="field-label">{tr('threadDialogs.threadTitle')}</span>
        <input className="input" autoFocus value={title} maxLength={300} onChange={(e) => setTitle(e.target.value)} />
      </label>
      <div className="confirm-actions">
        <button type="button" className="btn" onClick={onClose} disabled={busy}>{tr('threadDialogs.cancel')}</button>
        <button type="submit" className="btn btn-primary" disabled={busy || !title.trim() || title.trim() === thread.title}>{tr('threadDialogs.save')}</button>
      </div>
    </form>
  );
}

export function ThreadDialogs({ thread, kind, onClose, onMoved, onDeleted }: { thread: Thread; kind: ThreadDialogKind | null; onClose: () => void; onMoved: (channelId: Id) => void; onDeleted: () => void }) {
  const channels = useStore((s) => s.channels);
  const ws = useStore((s) => s.wsId);
  const available = useAvailable(ws);
  const [target, setTarget] = useState<Channel | null>(null);
  const [discard, setDiscard] = useState(false);
  const [text, setText] = useState('');
  const [saveNotes, setSaveNotes] = useState(false);
  const notionDestination = available.notionChannels.get(thread.channelId);
  useEffect(() => {
    if (!kind) {
      setText('');
      setSaveNotes(false);
    }
  }, [kind]);
  const summary = useSummaryDraft(thread, kind === 'close', text, setText);
  // A draft the person never touched isn't theirs to lose.
  const dismissConclusion = () => (kind === 'close' && text.trim() && !summary.untouched ? setDiscard(true) : onClose());
  const options = useMemo(() => movableChannels(channels, thread.channelId), [channels, thread.channelId]);
  const closeAll = () => {
    setTarget(null);
    setDiscard(false);
    onClose();
  };
  return (
    <>
      <EmailInDialog open={kind === 'email'} onClose={onClose} kind="thread" id={thread.id} />
      <Dialog open={kind === 'mute'} onClose={onClose} title={tr('threadDialogs.muteThisThread')} className="dialog-confirm">
        <MuteBody onClose={onClose} onSave={(until) => void muteThread(thread.id, until)} />
      </Dialog>
      <Dialog open={kind === 'close' || kind === 'reopen'} onClose={dismissConclusion} title={kind === 'reopen' ? tr('threadDialogs.reopenThread2') : tr('threadDialogs.closeThread3')} className="dialog-confirm">
        {(kind === 'close' || kind === 'reopen') && (
          <ConclusionBody
            mode={kind}
            text={text}
            setText={setText}
            summary={summary}
            notion={kind === 'close' && notionDestination !== undefined ? { destination: notionDestination, on: saveNotes, set: setSaveNotes } : null}
            onDismiss={dismissConclusion}
            onSubmit={async (text, asSummary) => {
              const ok = kind === 'close' ? await closeThread(thread.id, text, asSummary) : await reopenThread(thread.id, text);
              if (ok && kind === 'close' && saveNotes && notionDestination !== undefined) void saveNotesToNotion(thread.id, notionDestination);
              if (ok) onClose();
            }}
          />
        )}
      </Dialog>
      <ConfirmDialog
        open={discard}
        onClose={() => setDiscard(false)}
        onConfirm={closeAll}
        title={tr('threadDialogs.discardConclusion')}
        description={tr('threadDialogs.thisActionCannotBe')}
        confirmLabel={tr('threadDialogs.discard')}
        cancelLabel={tr('threadDialogs.back')}
        destructive
      />
      <Dialog open={kind === 'move' && !target} onClose={onClose} title={tr('threadDialogs.moveThread2')} className="dialog-move">
        <div className="thread-dialog-body">
          <table className="move-table">
            <thead><tr><th scope="col">{tr('threadDialogs.channel')}</th><th scope="col"><span className="visually-hidden">{tr('threadDialogs.action')}</span></th></tr></thead>
            <tbody>
              {options.map((c) => (
                <tr key={c.id}>
                  <td><span className="move-channel"><span className="move-hash"><ChannelIcon channel={c} /></span> <span>{c.name}</span></span></td>
                  <td className="move-action"><button type="button" className="btn btn-s" onClick={() => setTarget(c)}>{tr('threadDialogs.move')}</button></td>
                </tr>
              ))}
              {!options.length && <tr><td colSpan={2} className="muted">{tr('threadDialogs.noOtherChannelsTo')}</td></tr>}
            </tbody>
          </table>
        </div>
      </Dialog>
      <ConfirmDialog
        open={kind === 'move' && !!target}
        onClose={() => setTarget(null)}
        onConfirm={async () => {
          if (target && (await moveThread(thread.id, target.id))) {
            onMoved(target.id);
            closeAll();
          }
        }}
        title={tr('threadDialogs.moveThread3')}
        description={tr('threadDialogs.areYouSureYou2', { value: (target?.name ?? '') })}
        confirmLabel={tr('threadDialogs.moveThread4')}
      />
      {kind === 'github' && ws && <CreateIssueDialog ws={ws} threadId={thread.id} commentId={null} onClose={onClose} />}
      {kind === 'notion' && <SaveToNotionDialog threadId={thread.id} destination={available.notionChannels.get(thread.channelId) ?? ''} onClose={onClose} />}
      <Dialog open={kind === 'title'} onClose={onClose} title={tr('threadDialogs.editThreadTitle2')} className="dialog-confirm">
        <TitleBody thread={thread} onClose={onClose} />
      </Dialog>
      <ConfirmDialog
        open={kind === 'delete'}
        onClose={onClose}
        onConfirm={async () => {
          if (await deleteThread(thread.id)) onDeleted();
        }}
        title={tr('threadDialogs.deleteThread2')}
        description={tr('threadDialogs.areYouSureYou')}
        confirmLabel={tr('threadDialogs.delete')}
        destructive
      />
    </>
  );
}
