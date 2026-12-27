import { closablePoll, editableText } from '../lib/polls.ts';
import { closePoll } from '../store/polls.ts';
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router';
import type { Attachment, Channel, Comment, Id, Thread } from '../api/types.ts';
import { focusComposer, quoteInto } from '../lib/composerBus.ts';
import { copyCommentLink, copyText, copyThreadLink, useHashJump, type ThreadRef } from '../lib/links.ts';
import { quoteBlock } from '../lib/markdown.ts';
import { openProfile } from '../lib/profileBus.ts';
import { openReport, setBlocked, useBlocked } from '../lib/safety.ts';
import { firstUnreadObjIndex, openingPlace } from '../lib/unread.ts';
import { onReturn } from '../lib/onReturn.ts';
import { pinToBottom } from '../lib/pinToBottom.ts';
import { archiveChannel, channelAction, deleteAttachment, removeLinkPreview, deleteComment, discardFailedComment, editComment, ensureChannel, loadNewerComments, loadOlderComments, markThreadRead, markThreadUnread, muteThread, openThread, postComment, retryComment, revealComment, sendTyping, setDone, setOpenContext, setPinned, setStarred, setThreadRead, updateThread } from '../store/actions.ts';
import { getState, useStore } from '../store/store.ts';
import { openFollowUpDialog } from '../ui/followUpBus.ts';
import { followUpsOn } from '../lib/followUps.ts';
import { canSuggest, suggestFollowUps } from '../store/followUpSuggestions.ts';
import { FollowUpSuggestions } from '../ui/FollowUpSuggestions.tsx';
import { Avatar } from '../ui/Avatar.tsx';
import { Composer } from '../ui/Composer.tsx';
import { ConfirmDialog } from '../ui/ConfirmDialog.tsx';
import { ChannelIcon, Icon } from '../ui/Icon.tsx';
import { Menu } from '../ui/Menu.tsx';
import { Popover } from '../ui/Popover.tsx';
import { Post, QuoteIcon } from '../ui/Post.tsx';
import { useLinkPreviewsOn } from '../ui/LinkPreviewCard.tsx';
import { RunChips } from '../ui/RunChip.tsx';
import { SystemMessage } from '../ui/SystemMessage.tsx';
import { PostTime } from '../ui/Time.tsx';
import { getListNav, listPath, subscribeListNav, threadPath, type ListContext } from '../ui/nav.ts';
import { BrokenLink, ErrorState } from './ListStates.tsx';
import { PendingApprovals } from './Approvals.tsx';
import { TypingLine, useNearBottom, useThrottle, useTypingNames } from './hooks.ts';
import { useEmailInEnabled } from '../lib/emailIn.ts';
import { useAvailable, useThreadIssueList } from '../lib/integrations.ts';
import { ASIDE_QUERY, SHEET_QUERY, detailsLayout, rememberOpen, rememberedOpen, type DetailsLayout } from '../lib/threadDetails.ts';
import { ThreadDetails } from './ThreadDetails.tsx';
import { THREAD_DETAILS_EVENT } from './useHotkeys.ts';
import { CreateIssueDialog, IntegrationNote, IssueStates, isIntegrationNote } from './IntegrationDialogs.tsx';
import { savedItemOf, saveItem, unsaveItem } from '../store/later.ts';
import { openRemindMenu } from '../ui/RemindMenu.tsx';
import { commentMenuEntries, ThreadDialogs, threadMenuEntries, threadPostMenuEntries, type ThreadDialogKind } from './ThreadDialogs.tsx';
import { t } from '../i18n/index.ts';
import { commentRecipients, scheduleFor, ScheduledNote } from './scheduledNote.tsx';

function maxIndex(items: { id: Id; objIndex: number }[]): number {
  let m = 0;
  for (const c of items) if (c.id > 0 && c.objIndex > m) m = c.objIndex;
  return m;
}

function useIsAdmin(): boolean {
  return useStore((s) => s.workspaces.find((w) => w.id === s.wsId)?.role === 'ADMIN');
}

// Twist keeps the author, avatar and date of a deleted comment and puts an italic line where the body was.
function DeletedComment({ c }: { c: Comment }) {
  const author = useStore((s) => (c.creator ? s.users[c.creator] : undefined));
  const name = c.mask?.name ?? author?.name ?? t('threadView.formerMember');
  return (
    <article id={'c' + c.id} className="post is-deleted">
      <div className="post-avatar"><Avatar user={author} mask={c.mask} size="l" /></div>
      <div className="post-body">
        <header className="post-head">
          <span className="post-author">{name}</span>
          {c.postedAt > 0 && <PostTime at={c.postedAt} />}
        </header>
        <p className="post-deleted">{t('threadView.thisCommentWasDeleted')}</p>
      </div>
    </article>
  );
}

function CommentItem({ c, meId, highlight, thread, onUnread }: { c: Comment; meId?: Id; highlight: boolean; thread: Thread; onUnread: () => void }) {
  const [editing, setEditing] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [filing, setFiling] = useState(false);
  const admin = useIsAdmin();
  const previewsOn = useLinkPreviewsOn();
  const ws = useStore((s) => s.wsId);
  const available = useAvailable(ws);
  const blockedIds = useBlocked();
  const suggest = useStore((s) => canSuggest(s, { channelId: thread.channelId }));
  const mine = c.creator === meId && c.id > 0;
  const pollId = useStore((s) => closablePoll(c.parts, s.polls, meId, admin));
  const ref: ThreadRef = thread;
  const draftKey = 't' + c.threadId;
  const laterTarget = { type: 'comment' as const, id: c.id, threadId: c.threadId };
  const saved = useStore((s) => !!savedItemOf(s, laterTarget));
  if (c.deleted) return <DeletedComment c={c} />;
  if (c.systemMessage && !c.content && !c.attachments.length) {
    return isIntegrationNote(c.systemMessage) ? <IntegrationNote id={'c' + c.id} data={c.systemMessage} /> : <SystemMessage id={'c' + c.id} data={c.systemMessage} />;
  }
  // One list for the ⋯ menu and the phone sheet, so they can't drift apart.
  const entries = commentMenuEntries({ mine, admin, github: available.github && c.id > 0, blocked: c.creator != null && blockedIds.has(c.creator), saved, preview: previewsOn && !!c.linkPreview && c.id > 0 }, {
    ...(c.id > 0 ? {
      save: () => void (saved ? unsaveItem(laterTarget) : saveItem(laterTarget)),
      remind: () => openRemindMenu(laterTarget),
    } : {}),
    issue: () => setFiling(true),
    ...(pollId !== null ? { closePoll: () => void closePoll(pollId) } : {}),
    edit: () => setEditing(true),
    markUnread: () => {
      void markThreadUnread(c.threadId, c.objIndex);
      onUnread();
    },
    copyThreadLink: () => void copyThreadLink(ref),
    copyLink: () => void copyCommentLink(c),
    copyText: () => void copyText(c.content),
    quote: () => {
      quoteInto(draftKey, quoteBlock(c.content));
      focusComposer(draftKey);
    },
    remove: () => setRemoving(true),
    ...(c.id > 0 && !c.failed ? {
      followUp: () => openFollowUpDialog({
        mode: 'create', target: 'comment', id: c.id, author: c.creator, channelId: thread.channelId,
        existing: followUpsOn(c.followUps, getState().followUps, 'comment', c.id),
      }),
      ...(suggest ? { suggestFollowUps: () => void suggestFollowUps({ threadId: c.threadId, fromCommentId: c.id }) } : {}),
    } : {}),
    removePreview: () => void removeLinkPreview('comment', c.id),
    ...(c.creator != null && c.id > 0 ? {
      report: () => openReport({ targetType: 'comment', targetId: c.id }),
      block: () => void setBlocked(c.creator!, !blockedIds.has(c.creator!)),
    } : {}),
  });
  return (
    <>
      <Post
        id={c.id}
        anchorId={'c' + c.id}
        target="comment"
        creator={c.creator ?? 0}
        mask={c.mask}
        ai={c.ai}
        via={c.via}
        postedAt={c.postedAt}
        lastEditedAt={c.lastEditedAt}
        content={c.content}
        parts={c.parts}
        version={c.version}
        attachments={c.attachments}
        linkPreview={c.linkPreview}
        onRemoveLinkPreview={(mine || admin) && c.id > 0 ? () => void removeLinkPreview('comment', c.id) : undefined}
        reactions={c.reactions}
        pending={c.id < 0}
        failed={c.failed}
        blocked={c.blocked}
        highlight={highlight}
        label={c.summary ? t('threadView.addedASummary') : c.conclusion ? t('threadView.addedAConclusion') : undefined}
        summary={c.summary}
        notified={c.recipients}
        followUps={c.followUps}
        onRetry={() => void retryComment(c.threadId, c.id)}
        onDiscard={() => discardFailedComment(c.threadId, c.id)}
        onDeleteAttachment={mine ? (a: Attachment) => void deleteAttachment('comment', c.id, a.url) : undefined}
        editor={
          editing ? (
            <Composer
              draftKey={'edit-c' + c.id}
              {...editableText(c)}
              placeholder={t('threadView.editYourComment')}
              submitLabel={t('threadView.save')}
              autoFocus
              onCancel={() => setEditing(false)}
              onSubmit={async (input) => {
                await editComment(c, input.content);
                setEditing(false);
              }}
            />
          ) : undefined
        }
        menu={<Menu label={t('threadView.moreCommentOptions')} items={entries} />}
        sheetEntries={entries}
        sheetLabel={t('sheet.commentActions')}
      />
      {c.summary && suggest && c.id > 0 && (
        <div className="fus-summary">
          <button type="button" className="link-btn" onClick={() => void suggestFollowUps({ threadId: c.threadId })}>
            <Icon name="sparkle" /> {t('followUps.suggest.summaryButton')}
          </button>
        </div>
      )}
      {filing && ws && <CreateIssueDialog ws={ws} threadId={c.threadId} commentId={c.id} onClose={() => setFiling(false)} />}
      <ConfirmDialog open={removing} onClose={() => setRemoving(false)} title={t('threadView.deleteThisComment')} description={t('threadView.thisActionCannotBe')} confirmLabel={t('threadView.delete')} destructive onConfirm={() => deleteComment(c)} />
    </>
  );
}

function CheckCircle() {
  return (
    <svg className="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM8 12.3l2.8 2.7L16 9.5" />
    </svg>
  );
}

export type ThreadFrom = ListContext | 'search';

function useDetailsLayout(): DetailsLayout {
  const read = () => (typeof window === 'undefined' || !window.matchMedia ? 'aside' : detailsLayout((q) => window.matchMedia(q).matches));
  const [layout, setLayout] = useState<DetailsLayout>(read);
  useEffect(() => {
    if (!window.matchMedia) return;
    const lists = [ASIDE_QUERY, SHEET_QUERY].map((q) => window.matchMedia(q));
    const on = () => setLayout(read());
    for (const l of lists) l.addEventListener('change', on);
    return () => lists.forEach((l) => l.removeEventListener('change', on));
  }, []);
  return layout;
}

function useListNeighbours(threadId: Id) {
  const [, force] = useState(0);
  useEffect(() => {
    force((n) => n + 1);
    return subscribeListNav(() => force((n) => n + 1));
  }, []);
  const nav = getListNav();
  const i = nav ? nav.ids.indexOf(threadId) : -1;
  return {
    prev: nav && i > 0 ? nav.ids[i - 1] : null,
    next: nav && i >= 0 && i < nav.ids.length - 1 ? nav.ids[i + 1] : null,
    open: (id: Id) => nav?.open(id, true),
  };
}

function ThreadMenu({ thread, onDialog, onUnread, onDetails }: { thread: Thread; onDialog: (k: ThreadDialogKind) => void; onUnread: () => void; onDetails?: () => void }) {
  const meId = useStore((s) => s.me?.id);
  const admin = useIsAdmin();
  const emailIn = useEmailInEnabled();
  const available = useAvailable(useStore((s) => s.wsId));
  const isRead = (thread.lastReadObjIndex ?? -1) >= thread.lastObjIndex;
  const suggest = useStore((s) => canSuggest(s, { channelId: thread.channelId }));
  return (
    <Menu
      label={t('threadView.threadOptions')}
      triggerClassName="icon-btn thread-more"
      items={threadMenuEntries(thread, { author: thread.creator === meId, admin, unread: !isRead, nowSec: Math.floor(Date.now() / 1000), emailIn, pin: true, github: available.github, notion: available.notionChannels.has(thread.channelId) }, {
        dialog: onDialog,
        save: (saved) => void setStarred(thread.id, saved),
        unmute: () => void muteThread(thread.id, null),
        done: (done) => void setDone(thread.id, done),
        read: (read) => {
          void setThreadRead(thread.id, read);
          if (!read) onUnread();
        },
        pin: (pinned) => void setPinned(thread.id, pinned),
        copyLink: () => void copyThreadLink(thread),
        remind: () => openRemindMenu({ type: 'thread', id: thread.id }),
        ...(suggest ? { suggestFollowUps: () => void suggestFollowUps({ threadId: thread.id }) } : {}),
        details: onDetails,
      })}
    />
  );
}

function backLabel(from: ThreadFrom, channelName?: string): string {
  if (from === 'inbox' || from === 'done') return t('threadView.inbox');
  if (from === 'saved') return t('threadView.saved');
  if (from === 'alerts') return t('threadView.alerts');
  if (from === 'mentions') return t('threadView.mentions');
  if (from === 'search') return t('threadView.search');
  return channelName ?? t('threadView.back');
}

export interface DetailsToggle {
  open: boolean;
  layout: DetailsLayout;
  toggle: () => void;
  buttonRef: React.RefObject<HTMLButtonElement | null>;
}

function ThreadBar({ from, thread, channelName, onBack, titleShown, onDialog, details }: { from: ThreadFrom; thread?: Thread; channelName?: string; onBack: () => void; titleShown: boolean; onDialog?: (k: ThreadDialogKind) => void; details?: DetailsToggle }) {
  const { prev, next, open } = useListNeighbours(thread?.id ?? 0);
  const label = backLabel(from, channelName);
  return (
    <header className="thread-bar">
      <div className="thread-bar-start">
        <button type="button" className="thread-back" onClick={onBack} aria-label={t('threadView.backTo', { label })}>
          <Icon name="back" />
          <span className="thread-back-label">{label}</span>
        </button>
      </div>
      {thread && (
        <div className="thread-bar-title" data-shown={titleShown} aria-hidden={!titleShown}>
          <span className="thread-bar-name truncate">{thread.blocked ? t('safety.blockedThread') : thread.title}</span>
        </div>
      )}
      {thread && (
        <div className="thread-bar-end">
          <button type="button" className="icon-btn thread-step thread-step-prev" disabled={prev === null} onClick={() => prev !== null && open(prev)} aria-label={t('threadView.previousThread')} title={t('threadView.previousThreadK')}><Icon name="chevron" /></button>
          <button type="button" className="icon-btn thread-step thread-step-next" disabled={next === null} onClick={() => next !== null && open(next)} aria-label={t('threadView.nextThread')} title={t('threadView.nextThreadJ')}><Icon name="chevron" /></button>
          <button type="button" className={'btn-save' + (thread.starred ? ' is-saved' : '')} onClick={() => void setStarred(thread.id, !thread.starred)} title={thread.starred ? t('threadView.unsaveThread') : t('threadView.saveThread')}>
            <Icon name="save" />
            <span className="btn-save-label">{thread.starred ? t('threadView.savedThread') : t('threadView.saveThread')}</span>
          </button>
          <button type="button" className="btn-done" onClick={() => setDone(thread.id, !thread.done)} title={thread.done ? t('threadView.markNotDone') : t('threadView.markDone')}>
            <CheckCircle />
            <span className="btn-done-label">{thread.done ? t('threadView.markNotDone') : t('threadView.markDone')}</span>
          </button>
          {details && (
            <button
              type="button"
              ref={details.buttonRef}
              className={'icon-btn thread-info' + (details.open && details.layout !== 'sheet' ? ' is-active' : '')}
              onClick={details.toggle}
              aria-label={t('threadDetails.title')}
              title={details.layout === 'sheet' ? t('threadDetails.title') : t('threadDetails.titleKey')}
              {...(details.layout === 'sheet' ? { 'aria-haspopup': 'dialog' as const } : { 'aria-pressed': details.open })}
            >
              <Icon name="info" />
            </button>
          )}
          <ThreadMenu thread={thread} onDialog={onDialog ?? (() => {})} onUnread={onBack} onDetails={details?.toggle} />
        </div>
      )}
    </header>
  );
}

function Participants({ ids, count }: { ids: Id[]; count: number }) {
  const [open, setOpen] = useState(false);
  const users = useStore((s) => s.users);
  const label = t('threadView.participants', { count });
  return (
    <span className="anchor">
      <button type="button" data-popover-trigger className="thread-participants" title={t('threadView.peopleInThisThread')} aria-expanded={open} onClick={() => setOpen((o) => !o)}>{label}</button>
      <Popover open={open} onClose={() => setOpen(false)} className="people-popover popover-start" label={t('threadView.peopleInThisThread')}>
        <p className="people-title">{t('threadView.peopleInThisThread')}</p>
        <ul className="people-list">
          {ids.map((id) => {
            const u = users[id];
            return (
              <li key={id}>
                <button type="button" className="people-row" onClick={(e) => { setOpen(false); openProfile(id, e.currentTarget); }}>
                  <Avatar user={u} size="m" />
                  <span className="people-name">{u?.name ?? t('threadView.formerMember')}</span>
                  {u?.profession && <span className="people-hint">{u.profession}</span>}
                </button>
              </li>
            );
          })}
        </ul>
      </Popover>
    </span>
  );
}

function QuoteSelection({ scroller, draftKey }: { scroller: React.RefObject<HTMLDivElement | null>; draftKey: string }) {
  const [sel, setSel] = useState<{ text: string; x: number; y: number; below: boolean } | null>(null);
  useEffect(() => {
    const read = () => {
      const s = window.getSelection();
      const root = scroller.current;
      if (!s || s.isCollapsed || !root || s.rangeCount === 0) return setSel(null);
      const within = (n: Node | null) => n?.parentElement?.closest('.post-body .md') ?? null;
      const a = within(s.anchorNode);
      const f = within(s.focusNode);
      const text = s.toString().trim();
      if (!text || !a || !f || !root.contains(a)) return setSel(null);
      const r = s.getRangeAt(0).getBoundingClientRect();
      const below = r.top < 80;
      setSel({ text, x: Math.min(Math.max(r.left + r.width / 2, 80), innerWidth - 80), y: below ? r.bottom : r.top, below });
    };
    document.addEventListener('selectionchange', read);
    const root = scroller.current;
    root?.addEventListener('scroll', read, { passive: true });
    return () => {
      document.removeEventListener('selectionchange', read);
      root?.removeEventListener('scroll', read);
    };
  }, [scroller]);
  if (!sel) return null;
  return (
    <button
      type="button"
      className={'quote-selection' + (sel.below ? ' is-below' : '')}
      style={{ left: sel.x, top: sel.y }}
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => {
        quoteInto(draftKey, quoteBlock(sel.text));
        focusComposer(draftKey);
        window.getSelection()?.removeAllRanges();
        setSel(null);
      }}
    >
      <QuoteIcon /> {t('threadView.quoteSelection')}
    </button>
  );
}

function ThreadEditor({ thread, onDone }: { thread: Thread; onDone: () => void }) {
  const [title, setTitle] = useState(thread.title);
  return (
    <div className="thread-editor">
      <input className="input thread-editor-title" value={title} maxLength={300} aria-label={t('threadView.threadTitle')} onChange={(e) => setTitle(e.target.value)} />
      <Composer
        draftKey={'edit-t' + thread.id}
        offlineKind="thread"
        {...editableText(thread)}
        placeholder={t('threadView.editYourThread')}
        submitLabel={t('threadView.save')}
        canSubmitEmpty
        autoFocus
        onCancel={onDone}
        onSubmit={async (input) => {
          await updateThread(thread, { title: title.trim() || thread.title, content: input.content });
          onDone();
        }}
      />
    </div>
  );
}

function ThreadFooter({ channel, thread, canManage }: { channel: Channel; thread: Thread; canManage: boolean }) {
  const [asking, setAsking] = useState(false);
  if (channel.archived) {
    return (
      <div className="thread-footer" role="note">
        <p><strong>{t('threadView.thisChannelIsArchived')}</strong> {canManage ? t('threadView.membersCanViewThreads') : t('threadView.onlyTheChannelCreator')}</p>
        {canManage && <button type="button" className="btn btn-primary" onClick={() => setAsking(true)}>{t('threadView.unarchiveToReply')}</button>}
        <ConfirmDialog
          open={asking}
          onClose={() => setAsking(false)}
          title={t('threadView.unarchiveChannel')}
          description={t('threadView.allChannelMembersWill')}
          confirmLabel={t('threadView.unarchive')}
          onConfirm={async () => {
            await archiveChannel(channel.id, false);
          }}
        />
      </div>
    );
  }
  return (
    <div className="thread-footer" role="note" data-thread={thread.id}>
      <p><strong>{t('threadView.youRePreviewing', { name: channel.name })}</strong> {t('threadView.joinToReplyAnd')}</p>
      <button type="button" className="btn btn-primary" onClick={() => void channelAction(channel.id, 'join')}>{t('threadView.joinToReply')}</button>
    </div>
  );
}

// Where each thread was last read this session, so reopening a read thread returns to that spot.
const readingSpots = new Map<Id, number>();
const rememberSpot = (id: Id, top: number) => {
  readingSpots.delete(id);
  readingSpots.set(id, top);
  if (readingSpots.size > 200) readingSpots.delete(readingSpots.keys().next().value!);
};

export function ThreadView({ ws, threadId, from, onBack }: { ws: Id; threadId: Id; from: ThreadFrom; onBack: () => void }) {
  const thread = useStore((s) => s.threads[threadId]);
  const comments = useStore((s) => s.comments[threadId]);
  const channel = useStore((s) => (thread ? s.channels[thread.channelId] : undefined));
  const meId = useStore((s) => s.me?.id);
  const typingNames = useTypingNames('t' + threadId);
  const location = useLocation();
  const scroller = useRef<HTMLDivElement>(null);
  const unreadRef = useRef<{ id: Id; from: number | null } | null>(null);
  const positioned = useRef<Id | null>(null);
  const unpin = useRef<(() => void) | null>(null);
  useEffect(() => () => unpin.current?.(), []);
  const skipSpot = useRef(false);
  const seenIndex = useRef(0);
  const paging = useRef(false);
  const anchor = useRef<{ height: number; top: number } | null>(null);
  const [newBelow, setNewBelow] = useState(0);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const [titleShown, setTitleShown] = useState(false);
  const issueRefs = comments?.items.filter((c) => c.systemMessage?.type === 'GITHUB_ISSUE').length ?? 0;
  const issues = useThreadIssueList(threadId, issueRefs);
  const issueLinks = issues.data;
  const issueStates = useMemo(() => new Map(issueLinks.map((l) => [l.id, l])), [issueLinks]);
  const layout = useDetailsLayout();
  const [detailsOpen, setDetailsOpen] = useState(() => layout === 'aside' && rememberedOpen());
  const detailsFocus = useRef(false);
  const infoButton = useRef<HTMLButtonElement>(null);
  const nearBottom = useNearBottom(scroller);
  const navigate = useNavigate();
  const admin = useIsAdmin();
  const previewsOn = useLinkPreviewsOn();
  const threadPollId = useStore((s) => (s.threads[threadId] ? closablePoll(s.threads[threadId]!.parts, s.polls, s.me?.id, admin) : null));
  const [dialog, setDialog] = useState<ThreadDialogKind | null>(null);
  const [editingThread, setEditingThread] = useState(false);
  const [replyOpen, setReplyOpen] = useState(false);
  const blockedIds = useBlocked();

  useEffect(() => {
    setOpenContext({ threadId });
    positioned.current = null;
    setNewBelow(0);
    setEditingThread(false);
    setReplyOpen(false);
    setDialog(null);
    // Desktop keeps the panel open from thread to thread; drawers and sheets start closed.
    detailsFocus.current = false;
    setDetailsOpen(layout === 'aside' && rememberedOpen());
    void openThread(threadId);
    return () => setOpenContext({ threadId: null });
  }, [threadId]);

  const ready = comments?.status === 'ready' && !!thread;
  const revealHash = useCallback((hash: string) => {
    const wanted = /^#c(\d+)$/.exec(hash);
    if (!wanted) return;
    void revealComment(threadId, Number(wanted[1])).then(() => requestAnimationFrame(() => document.getElementById(hash.slice(1))?.scrollIntoView({ block: 'center' })));
  }, [threadId]);
  useHashJump(location.hash, threadId, revealHash);

  if (ready && unreadRef.current?.id !== threadId) unreadRef.current = { id: threadId, from: firstUnreadObjIndex(thread) };
  const unreadFrom = unreadRef.current?.id === threadId ? unreadRef.current.from : null;

  useLayoutEffect(() => {
    if (!ready || positioned.current === threadId || !scroller.current) return;
    positioned.current = threadId;
    seenIndex.current = maxIndex(comments.items);
    const hash = location.hash.slice(1);
    const first = firstUnreadObjIndex(thread);
    const target = hash ? document.getElementById(hash) : first !== null && first > 0 ? scroller.current.querySelector('.new-sep') : null;
    unpin.current?.();
    unpin.current = null;
    if (target) target.scrollIntoView({ block: 'start' });
    else {
      const spot = hash ? undefined : readingSpots.get(threadId);
      const el = scroller.current;
      if (openingPlace({ hash: !!hash, firstUnread: first, spot: spot !== undefined }) === 'bottom') {
        el.scrollTop = el.scrollHeight;
        // images and embeds add height after this effect; follow the bottom until the reader scrolls
        unpin.current = el.firstElementChild ? pinToBottom(el, el.firstElementChild) : null;
      } else {
        skipSpot.current = spot !== undefined;
        el.scrollTop = spot ?? 0;
      }
    }
    const wanted = /^c(\d+)$/.exec(hash);
    if (hash && !target && wanted) {
      paging.current = true;
      void revealComment(threadId, Number(wanted[1])).then(() => {
        paging.current = false;
        requestAnimationFrame(() => document.getElementById(hash)?.scrollIntoView({ block: 'center' }));
      });
    }
    void markThreadRead(threadId);
  });

  useLayoutEffect(() => {
    const a = anchor.current;
    const el = scroller.current;
    if (!a || !el) return;
    el.scrollTop = el.scrollHeight - a.height + a.top;
    anchor.current = null;
  }, [comments?.items]);

  const loadOlder = () => {
    const el = scroller.current;
    if (!el || !comments?.hasOlder || comments.loadingOlder) return;
    anchor.current = { height: el.scrollHeight, top: el.scrollTop };
    paging.current = true;
    void loadOlderComments(threadId).then((n) => {
      paging.current = false;
      if (!n) anchor.current = null;
    });
  };

  const loadNewer = () => {
    if (!comments?.hasNewer || comments.loadingNewer) return;
    paging.current = true;
    void loadNewerComments(threadId).then(() => {
      paging.current = false;
      if (nearBottom.current && document.visibilityState === 'visible') void markThreadRead(threadId);
    });
  };

  useEffect(() => {
    if (!ready || positioned.current !== threadId) return;
    const top = maxIndex(comments.items);
    const added = paging.current ? 0 : comments.items.filter((c) => c.objIndex > seenIndex.current).length;
    seenIndex.current = Math.max(seenIndex.current, top);
    if (added <= 0) return;
    const last = comments.items.at(-1);
    if (last?.creator === meId) {
      requestAnimationFrame(() => scroller.current?.scrollTo({ top: scroller.current.scrollHeight }));
      setNewBelow(0);
      return;
    }
    if (nearBottom.current && document.visibilityState === 'visible') {
      requestAnimationFrame(() => scroller.current?.scrollTo({ top: scroller.current.scrollHeight }));
      void markThreadRead(threadId);
    } else {
      setNewBelow((n) => n + added);
    }
  }, [comments?.items.length, ready, threadId, meId, comments?.items, nearBottom]);

  // A comment that lands while Hidoki is in the background waits under the new-comments pill. Note whether the reader
  // left at the bottom, since comments that arrive while away push it up; when they come back there, show the latest
  // and mark it read, as if it had arrived in view.
  const leftAtBottom = useRef(false);
  useEffect(() => {
    if (!ready) return;
    return onReturn(
      () => {
        const atBottom = leftAtBottom.current || nearBottom.current;
        leftAtBottom.current = false;
        if (positioned.current !== threadId || !atBottom) return;
        requestAnimationFrame(() => scroller.current?.scrollTo({ top: scroller.current.scrollHeight }));
        setNewBelow(0);
        void markThreadRead(threadId);
      },
      () => {
        leftAtBottom.current = nearBottom.current;
      },
    );
  }, [ready, threadId, nearBottom]);

  const onScroll = useCallback(() => {
    // The restore's own scroll event can carry a clamped offset; only a reader's scroll moves the saved spot.
    if (skipSpot.current) skipSpot.current = false;
    else if (positioned.current === threadId && scroller.current) rememberSpot(threadId, scroller.current.scrollTop);
    if (nearBottom.current) {
      if (newBelow > 0) setNewBelow(0);
      if (document.visibilityState === 'visible') void markThreadRead(threadId);
    }
    if (nearBottom.current && comments?.hasNewer && !comments.loadingNewer) loadNewer();
  }, [newBelow, threadId, nearBottom, comments?.hasNewer, comments?.loadingNewer]);

  const hasThread = !!thread;
  const channelId = thread?.channelId;
  useEffect(() => {
    if (channelId !== undefined && !channel) void ensureChannel(channelId);
  }, [channelId, channel]);
  useEffect(() => {
    const el = titleRef.current;
    const root = scroller.current;
    if (!el || !root) {
      setTitleShown(false);
      return;
    }
    const io = new IntersectionObserver(([e]) => setTitleShown(!e.isIntersecting), { root });
    io.observe(el);
    return () => io.disconnect();
  }, [threadId, hasThread]);

  const throttledTyping = useThrottle(() => sendTyping({ threadId }), 3000);
  const suggest = useStore((s) => !!thread && canSuggest(s, { channelId: thread.channelId }));

  // A window that crosses a layout boundary starts over: only the wide layout restores the panel.
  const lastLayout = useRef(layout);
  useEffect(() => {
    if (lastLayout.current === layout) return;
    lastLayout.current = layout;
    detailsFocus.current = false;
    setDetailsOpen(layout === 'aside' && rememberedOpen());
  }, [layout]);
  const closeDetails = useCallback(() => {
    setDetailsOpen(false);
    if (layout === 'aside') rememberOpen(false);
    requestAnimationFrame(() => infoButton.current?.focus({ preventScroll: true }));
  }, [layout]);
  const toggleDetails = useCallback(() => {
    if (detailsOpen) return closeDetails();
    detailsFocus.current = true;
    setDetailsOpen(true);
    if (layout === 'aside') rememberOpen(true);
  }, [detailsOpen, closeDetails, layout]);
  useEffect(() => {
    const on = () => toggleDetails();
    window.addEventListener(THREAD_DETAILS_EVENT, on);
    return () => window.removeEventListener(THREAD_DETAILS_EVENT, on);
  }, [toggleDetails]);
  const jumpTo = useCallback((commentId: Id | null) => {
    if (commentId === null) return void document.getElementById('c0')?.scrollIntoView({ block: 'start', behavior: 'smooth' });
    const hash = '#c' + commentId;
    if (location.hash === hash) {
      const el = document.getElementById(hash.slice(1));
      if (el) el.scrollIntoView({ block: 'center', behavior: 'smooth' });
      else revealHash(hash);
      return;
    }
    navigate({ pathname: location.pathname, search: location.search, hash }, { replace: true });
  }, [location.hash, location.pathname, location.search, navigate, revealHash]);

  if (comments?.status === 'error' && !thread) {
    return (
      <section className="pane pane-main">
        <ThreadBar from={from} onBack={onBack} titleShown={false} />
        {comments.notFound ? <BrokenLink kind="thread" ws={ws} /> : <ErrorState message={comments.error} onRetry={() => openThread(threadId)} />}
      </section>
    );
  }

  if (!thread) {
    return (
      <section className="pane pane-main" aria-busy="true">
        <ThreadBar from={from} onBack={onBack} titleShown={false} />
        <div className="thread-skeleton"><span className="skeleton skeleton-title" /><span className="skeleton skeleton-line" /><span className="skeleton skeleton-line" /></div>
      </section>
    );
  }

  const count = thread.participants?.length ?? 1;
  const channelName = channel?.name;
  const canManage = admin || (!!channel && channel.creator === meId);
  const locked = !!channel && (channel.archived || channel.isMember === false);
  const draftKey = 't' + threadId;
  const author = thread.creator === meId;
  // One list for the first post's ⋯ menu and its phone sheet.
  const postEntries = threadPostMenuEntries({ author, admin, blocked: blockedIds.has(thread.creator), preview: previewsOn && !!thread.linkPreview }, {
    edit: () => setEditingThread(true),
    markUnread: () => {
      void markThreadUnread(thread.id, 0);
      onBack();
    },
    copyThreadLink: () => void copyThreadLink(thread),
    copyText: () => void copyText(thread.content),
    quote: () => {
      quoteInto(draftKey, quoteBlock(thread.content));
      focusComposer(draftKey);
    },
    report: () => openReport({ targetType: 'thread', targetId: thread.id }),
    block: () => void setBlocked(thread.creator, !blockedIds.has(thread.creator)),
    removePreview: () => void removeLinkPreview('thread', thread.id),
    ...(threadPollId !== null ? { closePoll: () => void closePoll(threadPollId) } : {}),
    followUp: () => openFollowUpDialog({
      mode: 'create', target: 'thread', id: thread.id, author: thread.creator, channelId: thread.channelId,
      existing: followUpsOn(thread.followUps, getState().followUps, 'thread', thread.id),
    }),
    ...(suggest ? { suggestFollowUps: () => void suggestFollowUps({ threadId: thread.id }) } : {}),
    remind: () => openRemindMenu({ type: 'thread', id: thread.id }),
  });
  const jumpToLatest = () => {
    scroller.current?.scrollTo({ top: scroller.current.scrollHeight, behavior: 'smooth' });
    setNewBelow(0);
    void markThreadRead(threadId);
  };
  return (
    <IssueStates.Provider value={issueStates}>
    <section className={'pane pane-main thread-pane' + (detailsOpen && layout === 'aside' ? ' has-details' : '')} aria-label={thread.title}>
      <ThreadBar from={from} thread={thread} channelName={channelName} onBack={onBack} titleShown={titleShown} onDialog={setDialog}
        details={{ open: detailsOpen, layout, toggle: toggleDetails, buttonRef: infoButton }} />
      <div className="pane-scroll thread-scroll" ref={scroller} onScroll={onScroll}>
        <div className="reading reading-col">
          <div className="thread-intro">
            <h1 className="thread-title" ref={titleRef}>{thread.blocked ? t('safety.blockedThread') : thread.title}</h1>
            <div className="thread-meta">
              <Participants ids={thread.participants ?? []} count={count} /> · <Link className="thread-channel channel-ref" to={listPath(ws, 'channel', thread.channelId)}><ChannelIcon channel={channel} />{channelName ?? t('threadView.channel')}</Link>
            </div>
          </div>
          {thread.systemMessage && !thread.content && !thread.attachments.length ? <SystemMessage id="c0" data={thread.systemMessage} /> : (
          <Post
            id={thread.id}
            anchorId="c0"
            target="thread"
            creator={thread.creator}
            mask={thread.mask}
            ai={thread.ai}
            via={thread.via}
            postedAt={thread.postedAt}
            lastEditedAt={thread.lastEditedAt}
            content={thread.content}
            parts={thread.parts}
            version={thread.version}
            attachments={thread.attachments}
            linkPreview={thread.linkPreview}
            onRemoveLinkPreview={author || admin ? () => void removeLinkPreview('thread', thread.id) : undefined}
            reactions={thread.reactions}
            followUps={thread.followUps}
            blocked={thread.blocked}
            onDeleteAttachment={author ? (a: Attachment) => void deleteAttachment('thread', thread.id, a.url) : undefined}
            editor={editingThread ? <ThreadEditor thread={thread} onDone={() => setEditingThread(false)} /> : undefined}
            menu={<Menu label={t('threadView.moreCommentOptions')} items={postEntries} />}
            sheetEntries={postEntries}
            sheetLabel={t('sheet.threadActions')}
          />
          )}
          <RunChips place={{ threadId: thread.id }} source={{ type: 'thread', id: thread.id }} />
          <div className="comments" aria-label={t('threadView.comments')}>
            {comments?.status === 'loading' && !comments.items.length && thread.commentCount > 0 && <p className="muted center">{t('threadView.loadingComments')}</p>}
            {comments?.status === 'error' && <ErrorState message={comments.error} onRetry={() => openThread(threadId)} />}
            {comments?.hasOlder && (
              <div className="list-end">
                <button type="button" className="btn btn-s" onClick={loadOlder} disabled={comments.loadingOlder}>{comments.loadingOlder ? t('threadView.loadingEarlierComments') : t('threadView.loadEarlierComments')}</button>
              </div>
            )}
            {comments?.items.map((c) => (
              <Fragment key={c.id}>
                {unreadFrom !== null && unreadFrom > 0 && c.objIndex === unreadFrom && <div className="new-sep" role="separator"><span>{t('threadView.newComments')}</span></div>}
                <CommentItem c={c} meId={meId} highlight={location.hash === '#c' + c.id} thread={thread} onUnread={onBack} />
                <RunChips place={{ threadId: thread.id }} source={{ type: 'comment', id: c.id }} />
              </Fragment>
            ))}
            {comments?.hasNewer && (
              <div className="list-end">
                <button type="button" className="btn btn-s" onClick={loadNewer} disabled={comments.loadingNewer}>{comments.loadingNewer ? t('threadView.loadingNewerComments') : t('threadView.loadNewerComments')}</button>
              </div>
            )}
          </div>
        </div>
        <div className="composer-dock">
          {newBelow > 0 && (
            <div className="new-pill-wrap" role="status" aria-label={t('threadView.newCommentsWerePosted')}>
              <button type="button" className="new-pill" aria-label={t('threadView.jumpToSeeThe')} onClick={jumpToLatest}>
                <Icon name="arrowDown" /> {t('threadView.newComments')} <span className="new-pill-jump">{t('threadView.jump')}</span>
              </button>
              <button type="button" className="new-pill new-pill-read" onClick={() => { setNewBelow(0); void markThreadRead(threadId); }}>{t('threadView.markAsRead')}</button>
            </div>
          )}
          <div className="reading reading-col">
            <FollowUpSuggestions cardKey={'t' + threadId} place={{ channelId: thread.channelId }} composerKey={draftKey} />
            <PendingApprovals threadId={threadId} />
            {locked && channel ? (
              <ThreadFooter channel={channel} thread={thread} canManage={canManage} />
            ) : thread.closed && !replyOpen ? (
              <div className="thread-footer thread-footer-closed" role="note">
                <p><strong>{t('threadView.thisThreadIsClosed')}</strong></p>
                <button type="button" className="btn btn-primary" onClick={() => setReplyOpen(true)}>{t('threadView.replyToReopen')}</button>
              </div>
            ) : (
              <>
                <TypingLine userNames={typingNames} />
                <Composer
                  draftKey={draftKey}
                  poll="thread"
                  placeholder={thread.closed ? t('threadView.commentToReopen') : t('threadView.reply')}
                  submitLabel={thread.closed ? t('threadView.reopen') : t('threadView.reply')}
                  pill={!thread.closed}
                  autoFocus={thread.closed}
                  notify={{ defaultLabel: thread.participants?.length ? t('threadView.everyoneWhoInteracted', { length: thread.participants.length }) : t('threadView.everyoneWhoInteracted2'), defaultPeople: thread.participants }}
                  onTyping={throttledTyping}
                  header={<ScheduledNote ws={ws} threadId={threadId} />}
                  onSchedule={thread.closed ? undefined : scheduleFor(ws, { kind: 'comment', threadId }, draftKey)}
                  laterRecipients={commentRecipients(threadId)}
                  onSubmit={(input) => postComment(threadId, thread.closed ? { ...input, threadAction: 'reopen' } : input, true)}
                />
              </>
            )}
          </div>
        </div>
      </div>
      {detailsOpen && (
        <ThreadDetails thread={thread} channel={channel} layout={layout} issues={issues} focusOnOpen={detailsFocus.current} onClose={closeDetails} jumpTo={jumpTo} />
      )}
      <QuoteSelection scroller={scroller} draftKey={draftKey} />
      <ThreadDialogs
        thread={thread}
        kind={dialog}
        onClose={() => setDialog(null)}
        onMoved={(channelId) => navigate(threadPath(ws, channelId, thread.id), { replace: true })}
        onDeleted={onBack}
      />
    </section>
    </IssueStates.Provider>
  );
}
