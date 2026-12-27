import { closablePoll, editableText } from '../lib/polls.ts';
import { closePoll } from '../store/polls.ts';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { AuthorBadge, authorBadge, viaLabel } from '../ui/AiBadge.tsx';
import { useLocation } from 'react-router';
import type { Id, Message, PostInput } from '../api/types.ts';
import { focusComposer, quoteInto } from '../lib/composerBus.ts';
import { onReturn } from '../lib/onReturn.ts';
import { pinToBottom } from '../lib/pinToBottom.ts';
import { copyMessageLink, copyText, LINK_TEXT } from '../lib/links.ts';
import { openProfile } from '../lib/profileBus.ts';
import { openReport, setBlocked, useBlocked } from '../lib/safety.ts';
import { fullDate } from '../lib/time.ts';
import { RelativeTime } from '../ui/Time.tsx';
import { deleteAttachment, deleteMessage, removeLinkPreview, editMessage, isKeptUnread, loadConversation, loadOlderMessages, markConversationRead, markConversationUnread, postMessage, releaseUnread, sendTyping, setOpenContext, toast, undoToast } from '../store/actions.ts';
import { isMuted, undoText } from '../store/text.ts';
import { getState, useStore } from '../store/store.ts';
import { Avatar, AvatarPair } from '../ui/Avatar.tsx';
import { Composer } from '../ui/Composer.tsx';
import { ConfirmDialog } from '../ui/ConfirmDialog.tsx';
import { Icon } from '../ui/Icon.tsx';
import { Markdown } from '../ui/Markdown.tsx';
import { Parts } from '../ui/Parts.tsx';
import { Menu, type MenuEntry } from '../ui/Menu.tsx';
import { ActionSheet } from '../ui/ActionSheet.tsx';
import { PHONE_TOUCH, useLongPress, useMediaQuery } from '../ui/useLongPress.ts';
import { AddReaction, Attachments, ReactionBar } from '../ui/Post.tsx';
import { LinkPreviewCard, useLinkPreviewsOn } from '../ui/LinkPreviewCard.tsx';
import { RunChips } from '../ui/RunChip.tsx';
import { SystemMessage } from '../ui/SystemMessage.tsx';
import { followUpEntry, suggestEntry } from './ThreadDialogs.tsx';
import { FollowUpChips } from '../ui/FollowUpChip.tsx';
import { openFollowUpDialog } from '../ui/followUpBus.ts';
import { followUpsOn } from '../lib/followUps.ts';
import { canSuggest, suggestFollowUps } from '../store/followUpSuggestions.ts';
import { FollowUpSuggestions } from '../ui/FollowUpSuggestions.tsx';
import { ConversationMenu, composerPlaceholder, conversationTitle, isGroup, isSelfConversation, ParticipantsDialog } from './ConversationDialogs.tsx';
import { ErrorState } from './ListStates.tsx';
import { PendingApprovals } from './Approvals.tsx';
import { TypingLine, useNearBottom, useThrottle, useTypingNames } from './hooks.ts';
import { t } from '../i18n/index.ts';
import { conversationRecipients, scheduleFor, ScheduledNote } from './scheduledNote.tsx';
import { savedItemOf, saveItem, unsaveItem } from '../store/later.ts';
import { openRemindMenu } from '../ui/RemindMenu.tsx';
import { hotkeyCaps } from '../lib/hotkeys.ts';


export function quoteMarkdown(content: string): string {
  return content.replace(/\s+$/, '').split('\n').map((l) => (l ? '> ' + l : '>')).join('\n') + '\n\n';
}

export function messageMenuEntries(m: Message, mine: boolean, a: { edit: () => void; remove: () => void; markUnread: () => void; quote: () => void; followUp?: () => void; suggestFollowUps?: () => void; report?: () => void; block?: () => void; blocked?: boolean; save?: () => void; saved?: boolean; remind?: () => void; closePoll?: () => void; removePreview?: () => void }): MenuEntry[] {
  const items: MenuEntry[] = [];
  if (mine) items.push({ label: t('conversationView.editMessage'), icon: 'edit', onSelect: a.edit });
  items.push(
    { label: t('conversationView.quoteMessage'), icon: 'message', onSelect: a.quote },
    { label: LINK_TEXT.copyText, icon: 'file', onSelect: () => void copyText(m.content) },
  );
  if (a.save) items.push({ id: 'save', label: a.saved ? t('later.removeFromSaved') : t('later.saveMessage'), icon: 'save', onSelect: a.save });
  items.push(
    { label: LINK_TEXT.message, icon: 'copy', onSelect: () => void copyMessageLink(m) },
    { label: t('conversationView.markUnread'), icon: 'unread', onSelect: a.markUnread },
  );
  if (a.remind) items.push({ id: 'remind', label: t('later.remindMeItem'), icon: 'bell', shortcut: hotkeyCaps('remindMe'), onSelect: a.remind });
  items.push(...followUpEntry(a.followUp), ...suggestEntry(a.suggestFollowUps));
  if (a.closePoll) items.push({ label: t('polls.closePoll'), icon: 'poll', onSelect: a.closePoll });
  // Passed only to the author and admins, and only when the message shows a link preview.
  if (a.removePreview) items.push({ label: t('threadDialogs.removeLinkPreview'), icon: 'eyeOff', onSelect: a.removePreview });
  if (!mine && (a.report || a.block)) {
    items.push({ separator: true });
    if (a.report) items.push({ label: t('safety.report'), icon: 'flag', onSelect: a.report });
    if (a.block) items.push({ label: a.blocked ? t('safety.unblock') : t('safety.block'), icon: 'block', onSelect: a.block });
  }
  if (mine) items.push({ separator: true }, { label: t('conversationView.deleteMessage'), icon: 'trash', destructive: true, onSelect: a.remove });
  return items;
}

interface Failed {
  key: number;
  input: PostInput;
}

function MessageItem({ m, first, last, meId, group, highlight, onMarkUnread }: { m: Message; first: boolean; last: boolean; meId?: Id; group: boolean; highlight: boolean; onMarkUnread: (m: Message) => void }) {
  const laterTarget = { type: 'message' as const, id: m.id, conversationId: m.conversationId };
  const saved = useStore((s) => !!savedItemOf(s, laterTarget));
  const [editing, setEditing] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const author = useStore((s) => s.users[m.creator]);
  const blockedIds = useBlocked();
  const suggest = useStore((s) => canSuggest(s));
  const self = m.creator === meId;
  const mine = self && m.id > 0;
  const admin = useStore((s) => s.workspaces.find((w) => w.id === s.wsId)?.role === 'ADMIN');
  const previewsOn = useLinkPreviewsOn();
  const canRemovePreview = m.id > 0 && (mine || admin);
  const hasReactions = Object.values(m.reactions).some((u) => u.length);
  const name = self ? t('conversationView.me') : m.mask?.name ?? author?.name ?? t('conversationView.formerMember');
  const draftKey = 'c' + m.conversationId;
  const pollId = useStore((s) => closablePoll(m.parts, s.polls, meId, admin));
  // One list for the ⋯ menu and the phone sheet, so they can't drift apart.
  const entries = messageMenuEntries(m, mine, {
    edit: () => setEditing(true),
    remove: () => setConfirmDelete(true),
    markUnread: () => onMarkUnread(m),
    quote: () => {
      quoteInto(draftKey, quoteMarkdown(m.content));
      focusComposer(draftKey);
    },
    save: () => void (saved ? unsaveItem(laterTarget) : saveItem(laterTarget)),
    saved,
    remind: () => openRemindMenu(laterTarget),
    followUp: () => openFollowUpDialog({
      mode: 'create', target: 'message', id: m.id, author: m.creator, conversationId: m.conversationId,
      existing: followUpsOn(m.followUps, getState().followUps, 'message', m.id),
    }),
    ...(suggest ? { suggestFollowUps: () => void suggestFollowUps({ conversationId: m.conversationId, fromMessageId: m.id }) } : {}),
    ...(pollId !== null ? { closePoll: () => void closePoll(pollId) } : {}),
    ...(canRemovePreview && previewsOn && m.linkPreview ? { removePreview: () => void removeLinkPreview('message', m.id) } : {}),
    ...(self ? {} : {
      report: () => openReport({ targetType: 'message', targetId: m.id }),
      block: () => void setBlocked(m.creator, !blockedIds.has(m.creator)),
      blocked: blockedIds.has(m.creator),
    }),
  });
  const phoneTouch = useMediaQuery(PHONE_TOUCH);
  const [sheet, setSheet] = useState(false);
  const bubble = useRef<HTMLDivElement>(null);
  // Long-press is off while the action row would be hidden anyway: sending, blocked or being edited.
  const pressable = phoneTouch && m.id > 0 && !editing && !m.blocked;
  const press = useLongPress({ enabled: pressable, onLong: () => setSheet(true) });
  const avatar = (
    <button type="button" className="msg-avatar-btn" aria-label={t('conversationView.openProfileOf', { name })} onClick={(e) => openProfile(m.creator, e.currentTarget)}>
      <Avatar user={author} mask={m.mask} size="l" />
    </button>
  );
  return (
    <article id={'m' + m.id} className={'msg' + (self ? ' is-self' : '') + (first ? ' is-first' : '') + (last ? ' is-last' : '') + (m.id < 0 ? ' is-pending' : '') + (highlight ? ' is-highlight' : '')}>
      {!self && <div className="msg-avatar">{last && avatar}</div>}
      <div className="msg-col">
        {/* Twist: the time above every run, yours included; the name too in a group */}
        {first && (
          <header className="msg-head">
            {!self && (group || m.mask) && <span className="post-author">{name}</span>}
            {!self && <AuthorBadge kind={authorBadge({ author, mask: m.mask, ai: m.ai })} />}
            {!self && !m.mask && viaLabel(m.via, name) && <span className="post-via">{viaLabel(m.via, name)}</span>}
            <RelativeTime at={m.postedAt} className="post-time" />
            {m.lastEditedAt ? <span className="post-edited" title={t('conversationView.edited2', { fullDate: fullDate(m.lastEditedAt) })}>{t('conversationView.edited')}</span> : null}
            {m.id < 0 && <span className="post-edited">{t('conversationView.sending')}</span>}
          </header>
        )}
        <div className="msg-bubble-wrap">
          {editing ? (
            <Composer draftKey={'edit-m' + m.id} offlineKind="message" {...editableText(m)} placeholder={t('conversationView.editMessage')} submitLabel={t('conversationView.save')} autoFocus enterToSends onCancel={() => setEditing(false)}
              onSubmit={async (input) => {
                await editMessage(m, input.content);
                setEditing(false);
              }} />
          ) : m.blocked ? (
            <div className="msg-bubble"><p className="post-blocked muted">{t('safety.blockedPost')}</p></div>
          ) : (
            <div ref={bubble} className="msg-bubble" tabIndex={pressable ? -1 : undefined} {...press}>
              {m.parts
                ? <Parts parts={m.parts} content={m.content} target={{ type: 'message', id: m.id, version: m.version, authorName: name, authorId: m.creator }} />
                : m.content && <Markdown content={m.content} />}
              {previewsOn && m.linkPreview && <LinkPreviewCard preview={m.linkPreview} onRemove={canRemovePreview ? () => void removeLinkPreview('message', m.id) : undefined} />}
              <Attachments items={m.attachments} onDelete={mine ? (a) => void deleteAttachment('message', m.id, a.url) : undefined} />
            </div>
          )}
          {m.id > 0 && !editing && !m.blocked && (
            <div className="msg-actions">
              <AddReaction target="message" id={m.id} />
              <Menu label={t('conversationView.messageOptions')} items={entries} />
            </div>
          )}
        </div>
        {!editing && !m.blocked && m.id > 0 && <FollowUpChips target="message" id={m.id} initial={m.followUps} />}
        {hasReactions && !editing && !m.blocked && (
          <div className="post-foot">
            <ReactionBar target="message" id={m.id} reactions={m.reactions} />
            <AddReaction target="message" id={m.id} round />
          </div>
        )}
      </div>
      {sheet && (
        <ActionSheet
          open
          label={t('sheet.messageActions')}
          entries={entries}
          reactions={{ target: 'message', id: m.id, reactions: m.reactions }}
          returnFocus={bubble}
          onClose={() => setSheet(false)}
        />
      )}
      <ConfirmDialog open={confirmDelete} onClose={() => setConfirmDelete(false)} title={t('conversationView.deleteThisMessage')} description={t('conversationView.thisActionCannotBe')} confirmLabel={t('conversationView.delete')} destructive onConfirm={async () => void (await deleteMessage(m))} />
    </article>
  );
}

function EmptyConversation({ title, self, group, others }: { title: string; self: boolean; group: boolean; others: Id[] }) {
  const users = useStore((s) => s.users);
  const first = users[others[0]];
  const me = useStore((s) => (s.me ? s.users[s.me.id] : undefined));
  return (
    <div className="state conv-empty">
      {group ? <span className="group-badge group-badge-xl" aria-hidden="true">{others.length + 1}</span> : <Avatar user={self ? me : first} size="xl" />}
      {self ? (
        <h3>{t('conversationView.sendAPrivateMessage')}</h3>
      ) : (
        <h3>{group ? t('conversationView.sendAGroupMessage') : t('conversationView.sendAPrivateMessage2')}<strong>{title}</strong></h3>
      )}
      {!self && (
        <div className="conv-tips">
          <h4>{group ? t('conversationView.groupMessageOrThread') : t('conversationView.donTExpectAn')}</h4>
          {group ? (
            <p>{t('conversationView.would')} <span className="tip-link">{t('conversationView.thisMessageFitBetter')}</span> {t('conversationView.whereEveryoneCanFind')}</p>
          ) : (
            <p>{t('conversationView.teamsAreMoreProductive')} <span className="tip-link">{t('conversationView.respondWhenTheyRe')}</span><br />{t('conversationView.insteadOfSayingYou')} <span className="tip-link">{t('conversationView.askYourFullQuestion')}</span></p>
          )}
        </div>
      )}
    </div>
  );
}

export function ConversationView({ conversationId, onBack }: { conversationId: Id; onBack: () => void }) {
  const wsId = useStore((st) => st.wsId);
  const conv = useStore((s) => s.conversations[conversationId]);
  const msgs = useStore((s) => s.messages[conversationId]);
  const users = useStore((s) => s.users);
  const meId = useStore((s) => s.me?.id);
  const typingNames = useTypingNames('c' + conversationId);
  const scroller = useRef<HTMLDivElement>(null);
  const positioned = useRef<Id | null>(null);
  const unpin = useRef<(() => void) | null>(null);
  const seen = useRef(0);
  const anchor = useRef<{ height: number; top: number; firstId: Id } | null>(null);
  const nearBottom = useNearBottom(scroller);
  const [newBelow, setNewBelow] = useState(0);
  const [dividerAt, setDividerAt] = useState<number | null>(null);
  const [failed, setFailed] = useState<Failed[]>([]);
  const [people, setPeople] = useState(false);

  useEffect(() => {
    setOpenContext({ conversationId });
    positioned.current = null;
    setNewBelow(0);
    setDividerAt(null);
    setFailed([]);
    void loadConversation(conversationId);
    return () => setOpenContext({ conversationId: null });
  }, [conversationId]);

  useEffect(() => () => unpin.current?.(), []);

  const ready = msgs?.status === 'ready';

  useLayoutEffect(() => {
    if (!ready || positioned.current === conversationId || !scroller.current) return;
    positioned.current = conversationId;
    seen.current = msgs.items.at(-1)?.objIndex ?? 0;
    if (conv && conv.lastReadObjIndex < conv.lastObjIndex) setDividerAt(conv.lastReadObjIndex + 1);
    const target = location.hash ? document.getElementById(location.hash.slice(1)) : null;
    // A pin left from the conversation before would pull a linked message back down to the bottom.
    unpin.current?.();
    unpin.current = null;
    if (target) target.scrollIntoView({ block: 'center' });
    else {
      const el = scroller.current;
      el.scrollTop = el.scrollHeight;
      // the unread divider, images and embeds add height after this effect; follow the bottom until the reader scrolls
      unpin.current = el.firstElementChild ? pinToBottom(el, el.firstElementChild) : null;
    }
    void markConversationRead(conversationId);
  });

  useEffect(() => () => releaseUnread(conversationId), [conversationId]);

  useEffect(() => {
    if (!ready || positioned.current !== conversationId) return;
    const lastIndex = msgs.items.at(-1)?.objIndex ?? 0;
    const added = msgs.items.filter((m) => m.objIndex > seen.current && !m.deleted).length;
    seen.current = Math.max(seen.current, lastIndex);
    if (added <= 0) return;
    releaseUnread(conversationId);
    const mine = msgs.items.at(-1)?.creator === meId;
    if (mine || nearBottom.current) {
      requestAnimationFrame(() => scroller.current?.scrollTo({ top: scroller.current.scrollHeight }));
      if (!mine && document.visibilityState === 'visible') void markConversationRead(conversationId);
    } else setNewBelow((n) => n + added);
  }, [msgs?.items.length, ready, conversationId, meId, msgs?.items, nearBottom]);

  // A message that lands while Hidoki is in the background stays unread. Note whether the reader left at the bottom:
  // posts that arrive while away push it up and the scroll that would follow them waits for the tab to be seen.
  // When they come back there, show the latest and mark it read, as if it had arrived in view.
  const leftAtBottom = useRef(false);
  useEffect(() => {
    if (!ready) return;
    return onReturn(
      () => {
        const atBottom = leftAtBottom.current || nearBottom.current;
        leftAtBottom.current = false;
        if (positioned.current !== conversationId || !atBottom || isKeptUnread(conversationId)) return;
        requestAnimationFrame(() => scroller.current?.scrollTo({ top: scroller.current.scrollHeight }));
        setNewBelow(0);
        void markConversationRead(conversationId);
      },
      () => {
        leftAtBottom.current = nearBottom.current;
      },
    );
  }, [ready, conversationId, nearBottom]);

  useLayoutEffect(() => {
    const a = anchor.current;
    const el = scroller.current;
    if (!a || !el || msgs?.items[0]?.id === a.firstId) return;
    el.scrollTop = el.scrollHeight - a.height + a.top;
    anchor.current = null;
  }, [msgs?.items]);

  const { hash } = useLocation();
  const seek = useRef({ pages: 0, done: false, hash: '' });
  useEffect(() => {
    const want = hash.startsWith('#m') ? Number(hash.slice(2)) : 0;
    if (seek.current.hash !== hash) seek.current = { pages: 0, done: false, hash };
    const s = seek.current;
    if (!ready || !want || s.done || positioned.current !== conversationId) return;
    const el = document.getElementById('m' + want);
    if (el) {
      s.done = true;
      el.scrollIntoView({ block: 'center' });
      return;
    }
    if (msgs.loadingOlder) return;
    if (!msgs.hasOlder || s.pages >= 10) {
      s.done = true;
      toast({ message: msgs.hasOlder ? t('conversationView.thatMessageIsFurther') : t('conversationView.thatMessageIsnT') });
      return;
    }
    s.pages++;
    void loadOlderMessages(conversationId, 200);
  }, [ready, msgs?.items, msgs?.hasOlder, msgs?.loadingOlder, conversationId, hash]);

  const loadOlder = () => {
    const el = scroller.current;
    const first = msgs?.items[0];
    if (!el || !first || !msgs?.hasOlder || msgs.loadingOlder) return;
    anchor.current = { height: el.scrollHeight, top: el.scrollTop, firstId: first.id };
    void loadOlderMessages(conversationId).then((n) => {
      if (!n) anchor.current = null;
    });
  };

  const jumpToLatest = () => {
    scroller.current?.scrollTo({ top: scroller.current.scrollHeight, behavior: 'smooth' });
    setNewBelow(0);
  };

  const onScroll = () => {
    if (nearBottom.current && newBelow) {
      setNewBelow(0);
      void markConversationRead(conversationId);
    }
    if ((scroller.current?.scrollTop ?? 1000) < 400) loadOlder();
  };

  const markUnreadFrom = (m: Message) => {
    setDividerAt(m.objIndex);
    void markConversationUnread(conversationId, m.objIndex).then(() => undoToast(undoText.read('conversation', false), () => {
      setDividerAt(null);
      void markConversationRead(conversationId);
    }));
  };

  const send = async (input: PostInput) => {
    try {
      await postMessage(conversationId, input);
    } catch {
      setFailed((f) => [...f, { key: Date.now(), input }]);
    }
  };

  const retry = async (f: Failed) => {
    try {
      await postMessage(conversationId, f.input);
      setFailed((list) => list.filter((x) => x.key !== f.key));
    } catch {
      toast({ tone: 'error', message: t('conversationView.couldnTSendThe') });
    }
  };

  const throttledTyping = useThrottle(() => sendTyping({ conversationId }), 3000);
  const items = msgs?.items;
  const title = conv ? conversationTitle(conv, users, meId) : t('conversationView.conversation');
  const others = conv?.userIds.filter((id) => id !== meId) ?? [];
  const self = !!conv && isSelfConversation(conv, meId);
  const group = !!conv && isGroup(conv, meId);
  const muted = isMuted(conv?.mutedUntil, Math.floor(Date.now() / 1000));
  const broken = !conv && msgs?.status === 'error';
  const system = (m: Message) => !!m.systemMessage || !!m.deleted;
  let dividerShown = false;

  return (
    <section className="pane pane-main pane-chat" aria-label={title}>
      <header className="pane-head">
        <button type="button" className="icon-btn only-narrow only-mobile" onClick={onBack} aria-label={t('conversationView.back')}>
          <Icon name="back" />
        </button>
        {group ? (
          <AvatarPair users={[users[others[0]], users[others[1]]]} />
        ) : (
          <button type="button" className="msg-avatar-btn" aria-label={t('conversationView.openProfileOf2', { title })} onClick={(e) => (others[0] ?? meId) !== undefined && openProfile((others[0] ?? meId) as Id, e.currentTarget)}>
            <Avatar user={users[others[0] ?? (meId as Id)]} size="s" />
          </button>
        )}
        <div className="conv-head">
          <h1 className="pane-title"><span className="truncate">{title}</span></h1>
          {conv && group && (
            <p className="conv-sub">
              <button type="button" className="link-btn" title={t('conversationView.peopleInThisGroup')} onClick={() => setPeople(true)}>{t('members.count', { count: conv.userIds.length })}</button>
            </p>
          )}
        </div>
        {muted && <span className="head-muted" title={t('conversationView.muted')}><Icon name="speakerOff" label={t('conversationView.muted')} /></span>}
        {conv && (
          <div className="pane-head-actions">
            <ConversationMenu conv={conv} variant="header" />
          </div>
        )}
      </header>
      {conv && <ParticipantsDialog open={people} onClose={() => setPeople(false)} conv={conv} />}
      <div className="pane-scroll chat-scroll" ref={scroller} onScroll={onScroll}>
        <div className="reading reading-col chat">
          {ready && msgs.items.length > 0 && (
            msgs.hasOlder ? (
              <div className="list-end">
                <button type="button" className="btn btn-s" onClick={loadOlder} disabled={msgs.loadingOlder}>{msgs.loadingOlder ? t('conversationView.loadingMoreMessages') : t('conversationView.loadEarlierMessages')}</button>
              </div>
            ) : (
              <p className="list-end">{t('conversationView.thisIsTheStart', { title })}</p>
            )
          )}
          {broken && (
            <div className="state">
              <h3>{t('conversationView.hmmThatMessageCouldn')}</h3>
              <p>{t('conversationView.itMayHaveBeen')}</p>
              <button type="button" className="btn" onClick={() => void loadConversation(conversationId)}>{t('conversationView.tryAgain')}</button>
            </div>
          )}
          {msgs?.status === 'error' && !broken && <ErrorState message={msgs.error} onRetry={() => loadConversation(conversationId)} />}
          {(!msgs || msgs.status === 'loading') && !msgs?.items.length && <p className="muted center">{t('conversationView.loadingMessages')}</p>}
          {ready && !msgs.items.length && <EmptyConversation title={title} self={self} group={group} others={others} />}
          {items?.map((m, i) => {
            const prev = items[i - 1];
            const next = items[i + 1];
            const sameRun = (a?: Message) => !!a && !system(a) && a.creator === m.creator && Math.abs(m.postedAt - a.postedAt) < 300;
            const first = system(m) || !sameRun(prev);
            const last = !sameRun(next);
            const divider = dividerAt !== null && !dividerShown && m.objIndex >= dividerAt && i > 0;
            if (divider) dividerShown = true;
            return (
              <div key={m.id} className="msg-slot">
                {divider && <div className="new-divider" role="separator"><span>{t('conversationView.newMessages')}</span></div>}
                {m.deleted ? (
                  <p id={'m' + m.id} className="msg-deleted">{t('conversationView.thisMessageWasDeleted')}</p>
                ) : m.systemMessage ? (
                  <SystemMessage id={'m' + m.id} data={m.systemMessage} />
                ) : (
                  <MessageItem m={m} first={first} last={last} meId={meId} group={group} highlight={hash === '#m' + m.id} onMarkUnread={markUnreadFrom} />
                )}
                <RunChips place={{ conversationId }} source={{ type: 'message', id: m.id }} />
              </div>
            );
          })}
          {failed.map((f) => (
            <div key={f.key} className="msg is-self is-first msg-failed" role="alert">
              <div className="msg-col">
                <div className="msg-bubble"><Markdown content={f.input.content} /></div>
                <p className="msg-failed-note">
                  {t('conversationView.failedToSend')}{' '}
                  <button type="button" className="link-btn" onClick={() => void retry(f)}>{t('conversationView.tryAgain')}</button>
                  {' '}
                  <button type="button" className="link-btn" onClick={() => setFailed((list) => list.filter((x) => x.key !== f.key))}>{t('conversationView.discard')}</button>
                </p>
              </div>
            </div>
          ))}
        </div>
        <div className="composer-dock">
          {newBelow > 0 && (
            <div className="new-pill-row">
              <button type="button" className="new-pill" aria-label={t('conversationView.jumpToSeeThe')} onClick={() => { jumpToLatest(); void markConversationRead(conversationId); }}>
                <Icon name="arrowDown" /> {t('conversationView.newMessages')}
              </button>
              <button type="button" className="new-pill new-pill-quiet" onClick={() => { setNewBelow(0); void markConversationRead(conversationId); }}>{t('conversationView.markAsRead')}</button>
              <span className="visually-hidden" role="status">{t('conversationView.newMessagesWerePosted')}</span>
            </div>
          )}
          <div className="reading reading-col reading-dock">
            <FollowUpSuggestions cardKey={'c' + conversationId} place={{ conversationId }} composerKey={'c' + conversationId} />
            <PendingApprovals conversationId={conversationId} />
            <TypingLine userNames={typingNames} />
            {wsId !== null && <ScheduledNote ws={wsId} conversationId={conversationId} />}
            <Composer draftKey={'c' + conversationId} poll="message" offlineKind="message" placeholder={conv ? composerPlaceholder(conv, users, meId) : t('conversationView.groupMessage')} enterToSends compact onTyping={throttledTyping} onSubmit={send}
              onSchedule={wsId !== null ? scheduleFor(wsId, { kind: 'message', conversationId }, 'c' + conversationId) : undefined}
              laterRecipients={conversationRecipients(conversationId)} />
          </div>
        </div>
      </div>
    </section>
  );
}
