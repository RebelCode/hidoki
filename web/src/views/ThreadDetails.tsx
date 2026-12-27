import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { Channel, Comment, FollowUp, Id, InboxTriage, Thread } from '../api/types.ts';
import { t } from '../i18n/index.ts';
import { summariesOn } from '../lib/ai.ts';
import { useBackClose } from '../lib/backStack.ts';
import { canComplete, followUpsOn, personName } from '../lib/followUps.ts';
import { useThreadNotionPages, type IssueLink, type Loaded } from '../lib/integrations.ts';
import { localDay } from '../lib/laterTimes.ts';
import { useOnline } from '../lib/online.ts';
import { openProfile } from '../lib/profileBus.ts';
import {
  DONE_SHOWN, PEOPLE_SHOWN, followUpMeta, followUpText, linkedRows, panelFollowUps, priorityView, summaryView, threadFollowUps, type DetailsLayout,
} from '../lib/threadDetails.ts';
import { loadNewestComments, loadThreadTriage } from '../store/actions.ts';
import { completeFollowUp, loadThreadFollowUps } from '../store/followUps.ts';
import { getState, useStore } from '../store/store.ts';
import { Avatar } from '../ui/Avatar.tsx';
import { Icon } from '../ui/Icon.tsx';
import { Markdown } from '../ui/Markdown.tsx';
import { shortDate } from '../ui/Time.tsx';
import { openFollowUpDialog } from '../ui/followUpBus.ts';
import { useSheet } from '../ui/useSheet.ts';

// The Thread details panel: why the thread is in your Inbox, its follow-ups, its people, the GitHub
// issues and Notion pages linked from it, and its close summary, in that order. Beside the thread on
// wide screens, a drawer over it on tablets and a bottom sheet on phones. iOS and Mac show the same
// sections with the same words.

type Status = 'loading' | 'ready' | 'error';

export interface ThreadDetailsProps {
  thread: Thread;
  channel?: Channel;
  layout: DetailsLayout;
  issues: Loaded<IssueLink>;
  // Move focus to the heading as it opens (from the ⓘ button or the keyboard).
  focusOnOpen: boolean;
  onClose: () => void;
  // Scroll the thread to a comment (null: the opening post) and highlight it.
  jumpTo: (commentId: Id | null) => void;
}

export function ThreadDetails(p: ThreadDetailsProps) {
  const headingId = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => {
    if (p.focusOnOpen && p.layout !== 'sheet') heading.current?.focus({ preventScroll: true });
    // Only as it opens.
  }, []);
  const jump = (id: Id | null) => {
    if (p.layout !== 'aside') p.onClose();
    p.jumpTo(id);
  };
  const aside = useRef<HTMLElement>(null);
  // The tablet drawer closes on a click outside it (the ⓘ button toggles it itself).
  const { layout, onClose } = p;
  useEffect(() => {
    if (layout !== 'drawer') return;
    const down = (e: PointerEvent) => {
      const target = e.target as Element | null;
      if (!target || aside.current?.contains(target) || target.closest('.thread-info, dialog[open], .popover, [role="menu"]')) return;
      onClose();
    };
    document.addEventListener('pointerdown', down);
    return () => document.removeEventListener('pointerdown', down);
  }, [layout, onClose]);
  useBackClose(layout === 'drawer', onClose);
  const body = <DetailsBody {...p} jumpTo={jump} />;
  if (p.layout === 'sheet') return <DetailsSheet onClose={p.onClose}>{body}</DetailsSheet>;
  return (
    <aside
      ref={aside}
      className={'thread-details' + (p.layout === 'drawer' ? ' is-drawer' : '')}
      aria-labelledby={headingId}
      onKeyDown={(e) => {
        if (e.key !== 'Escape' || e.defaultPrevented) return;
        if (e.target instanceof Element && e.target.closest('[role="menu"], .popover')) return;
        e.preventDefault();
        e.stopPropagation();
        p.onClose();
      }}
    >
      <header className="td-head">
        <h2 id={headingId} ref={heading} tabIndex={-1} className="td-title">{t('threadDetails.title')}</h2>
        <button type="button" className="icon-btn td-close" onClick={p.onClose} aria-label={t('threadDetails.closeLabel')} title={t('threadDetails.closeLabel')}>
          <Icon name="close" />
        </button>
      </header>
      {body}
    </aside>
  );
}

// Phones: a bottom sheet, "Close" first so screen readers reach it first; Back and Escape close it.
function DetailsSheet({ onClose, children }: { onClose: () => void; children: ReactNode }) {
  const headingId = useId();
  const { dismiss, dialogProps } = useSheet({ open: true, onClose });
  return (
    <dialog {...dialogProps} className="dialog td-sheet" aria-labelledby={headingId}>
      <div className="td-sheet-inner">
        <header className="td-head td-sheet-head">
          <button type="button" className="btn btn-s td-sheet-close" onClick={() => dismiss()}>{t('threadDetails.closeSheet')}</button>
          <h2 id={headingId} className="td-title">{t('threadDetails.title')}</h2>
        </header>
        {children}
      </div>
    </dialog>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  const id = useId();
  return (
    <section className="td-section" aria-labelledby={id}>
      <h2 id={id} className="td-section-title">{title}</h2>
      {children}
    </section>
  );
}

function Loading() {
  return <p className="td-muted">{t('threadDetails.loading')}</p>;
}

function Failed({ onRetry }: { onRetry: () => void }) {
  return (
    <p className="td-muted td-failed">
      {t('threadDetails.failed')} <button type="button" className="link-btn td-link" onClick={onRetry}>{t('threadDetails.tryAgain')}</button>
    </p>
  );
}

function DetailsBody({ thread, channel, issues, jumpTo }: ThreadDetailsProps) {
  return (
    <div className="td-body">
      <PrioritySection thread={thread} />
      <FollowUpsSection thread={thread} channel={channel} jumpTo={jumpTo} />
      <ParticipantsSection ids={thread.participants ?? []} />
      <LinkedSection thread={thread} issues={issues} />
      <SummarySection thread={thread} jumpTo={jumpTo} />
    </div>
  );
}

function PrioritySection({ thread }: { thread: Thread }) {
  // My open follow-ups here put the thread in Needs you, so completing one changes the answer.
  const mineOpen = useStore((s) => Object.values(s.followUps.items).filter((f) => f.threadId === thread.id && f.assigneeId === s.me?.id && f.state === 'open' && !s.followUps.gone[f.id]).length);
  const [asked, setAsked] = useState<{ status: Status; triage?: InboxTriage | null }>({ status: 'loading' });
  const [round, setRound] = useState(0);
  // Asked again whenever the Inbox flags or the thread move, so the answer follows realtime changes.
  useEffect(() => {
    let live = true;
    setAsked((a) => ({ ...a, status: a.status === 'ready' ? 'ready' : 'loading' }));
    loadThreadTriage(thread.id).then(
      (triage) => live && setAsked({ status: 'ready', triage }),
      () => live && setAsked((a) => ({ ...a, status: a.status === 'ready' ? 'ready' : 'error' })),
    );
    return () => {
      live = false;
    };
  }, [thread.id, thread.inInbox, thread.done, thread.lastObjIndex, mineOpen, round]);
  const view = priorityView(thread, Math.floor(Date.now() / 1000), asked.status === 'ready' ? asked.triage : undefined);
  return (
    <Section title={t('threadDetails.priority')}>
      {view.kind === 'unknown' ? (asked.status === 'error' ? <Failed onRetry={() => setRound((n) => n + 1)} /> : <Loading />) : (
        <>
          <p className="td-strong">{view.title}</p>
          {view.detail && <p className="td-muted">{view.detail}</p>}
        </>
      )}
      {view.muted && <p className="td-muted">{view.muted}</p>}
    </Section>
  );
}

function FollowUpsSection({ thread, channel, jumpTo }: { thread: Thread; channel?: Channel; jumpTo: (id: Id | null) => void }) {
  const ws = useStore((s) => s.wsId);
  const pool = useStore((s) => s.followUps);
  const comments = useStore((s) => s.comments[thread.id]);
  const role = useStore((s) => s.workspaces.find((w) => w.id === s.wsId)?.role);
  const [status, setStatus] = useState<Status>('loading');
  const [round, setRound] = useState(0);
  const [showDone, setShowDone] = useState(false);
  useEffect(() => {
    if (ws == null) return;
    let live = true;
    setStatus((s) => (s === 'ready' ? 'ready' : 'loading'));
    loadThreadFollowUps(ws, thread.id).then(() => live && setStatus('ready'), () => live && setStatus((s) => (s === 'ready' ? 'ready' : 'error')));
    return () => {
      live = false;
    };
  }, [ws, thread.id, round]);
  const all = threadFollowUps(thread.id, pool, [thread.followUps, ...(comments?.items ?? []).map((c) => c.followUps)]);
  const { open, done } = panelFollowUps(all);
  const canCreate = role !== 'GUEST' && !channel?.archived;
  const create = () => openFollowUpDialog({
    mode: 'create', target: 'thread', id: thread.id, author: thread.creator, channelId: thread.channelId,
    existing: followUpsOn(thread.followUps, getState().followUps, 'thread', thread.id),
  });
  const shownDone = showDone ? done : done.slice(0, DONE_SHOWN);
  return (
    <Section title={t('threadDetails.followUps')}>
      {!all.length && status === 'loading' && <Loading />}
      {!all.length && status === 'error' && <Failed onRetry={() => setRound((n) => n + 1)} />}
      {!all.length && status === 'ready' && <p className="td-muted">{t('threadDetails.noFollowUps')}</p>}
      {all.length > 0 && (
        <ul className="td-followups">
          {[...open, ...shownDone].map((f) => <FollowUpRow key={f.id} f={f} archived={!!channel?.archived} jumpTo={jumpTo} />)}
        </ul>
      )}
      {done.length > DONE_SHOWN && (
        <button type="button" className="link-btn td-link td-more" onClick={() => setShowDone((v) => !v)} aria-expanded={showDone}>
          {showDone ? t('threadDetails.hideDone') : t('threadDetails.showDone', { count: done.length - DONE_SHOWN })}
        </button>
      )}
      {canCreate && (
        <button type="button" className="btn btn-s td-create" onClick={create}>
          <Icon name="plus" />
          <span>{t('threadDetails.createFollowUp')}</span>
        </button>
      )}
    </Section>
  );
}

function FollowUpRow({ f, archived, jumpTo }: { f: FollowUp; archived: boolean; jumpTo: (id: Id | null) => void }) {
  const meId = useStore((s) => s.me?.id);
  const users = useStore((s) => s.users);
  const admin = useStore((s) => (s.me ? s.users[s.me.id]?.role === 'ADMIN' : false));
  const online = useOnline();
  const boxId = useId();
  const textId = useId();
  const metaId = useId();
  const whyId = useId();
  const done = f.state === 'done';
  const meta = followUpMeta(f, { users, meId, today: localDay(Date.now() / 1000) });
  const allowed = canComplete(f, meId, admin) && !archived;
  const why = !online
    ? t('threadDetails.offline')
    : !allowed ? t('threadDetails.onlyThem', { name: personName(f.assigneeId, users, undefined) }) : '';
  return (
    <li className={'td-followup' + (done ? ' is-done' : '')}>
      {/* The label is the 44px touch target around the box; the follow-up's text names it. */}
      <label className="td-check" htmlFor={boxId} title={why || undefined}>
        <input
          id={boxId}
          type="checkbox"
          checked={done}
          disabled={!!why}
          aria-labelledby={textId}
          aria-describedby={why ? `${metaId} ${whyId}` : metaId}
          onChange={(e) => void completeFollowUp(f, e.target.checked)}
        />
      </label>
      {/* The text and its meta line are one button: it scrolls the thread to the post. */}
      <button type="button" className="td-followup-main" onClick={() => jumpTo(f.targetType === 'comment' ? f.targetId : null)}>
        <span id={textId} className="td-followup-text">{followUpText(f)}</span>
        <span id={metaId} className={'td-muted td-followup-meta' + (meta.overdue ? ' is-overdue' : '')}>{meta.text}</span>
      </button>
      {why && <span id={whyId} className="visually-hidden">{why}</span>}
    </li>
  );
}

function ParticipantsSection({ ids }: { ids: Id[] }) {
  const users = useStore((s) => s.users);
  const [all, setAll] = useState(false);
  if (!ids.length) return null;
  const shown = all ? ids : ids.slice(0, PEOPLE_SHOWN);
  return (
    <Section title={t('threadDetails.participants')}>
      <ul className={'td-people' + (all ? ' is-all' : '')}>
        {shown.map((id) => {
          const u = users[id];
          return (
            <li key={id}>
              <button type="button" className="people-row td-person" onClick={(e) => openProfile(id, e.currentTarget)}>
                <Avatar user={u} size="m" />
                <span className="people-name">{u?.name ?? t('threadView.formerMember')}</span>
              </button>
            </li>
          );
        })}
      </ul>
      {ids.length > PEOPLE_SHOWN && !all && (
        <button type="button" className="link-btn td-link td-more" onClick={() => setAll(true)}>{t('threadDetails.showMore', { count: ids.length - PEOPLE_SHOWN })}</button>
      )}
    </Section>
  );
}

function LinkedSection({ thread, issues }: { thread: Thread; issues: Loaded<IssueLink> }) {
  const notionRefs = useStore((s) => s.comments[thread.id]?.items.filter((c) => c.systemMessage?.type === 'NOTION_SAVED').length ?? 0);
  const issueRefs = useStore((s) => s.comments[thread.id]?.items.filter((c) => c.systemMessage?.type === 'GITHUB_ISSUE').length ?? 0);
  const pages = useThreadNotionPages(thread.id, notionRefs);
  const rows = linkedRows(issues.data, pages.data);
  const failed = issues.status === 'error' || pages.status === 'error';
  const loading = issues.status === 'loading' || pages.status === 'loading';
  // Hidden when there's nothing linked; while loading only when the thread mentions a link.
  if (!rows.length && !failed && !(loading && notionRefs + issueRefs > 0)) return null;
  return (
    <Section title={t('threadDetails.linked')}>
      {rows.length > 0 && (
        <ul className="td-linked">
          {rows.map((r) => (
            <li key={r.key}>
              <a className="attachment-card td-card" href={r.url} target="_blank" rel="noopener noreferrer">
                <Icon name={r.kind === 'github' ? 'code' : 'archive'} />
                <span className="attachment-card-text">
                  <span className="td-card-head">{r.head}</span>
                  {r.title && <span className="td-muted td-card-title">{r.title}</span>}
                </span>
              </a>
            </li>
          ))}
        </ul>
      )}
      {!rows.length && loading && !failed && <Loading />}
      {failed && <Failed onRetry={() => { if (issues.status === 'error') issues.retry(); if (pages.status === 'error') pages.retry(); }} />}
    </Section>
  );
}

function SummarySection({ thread, jumpTo }: { thread: Thread; jumpTo: (id: Id | null) => void }) {
  const comments = useStore((s) => s.comments[thread.id]);
  const summaries = useStore(summariesOn);
  const view = summaryView(thread, comments, summaries);
  // A closed thread's closing comment is near its end: fetch up to the newest page if it isn't loaded.
  const wantNewest = view.kind === 'loading' && !!comments?.hasNewer && !comments.loadingNewer;
  useEffect(() => {
    if (wantNewest) void loadNewestComments(thread.id);
  }, [wantNewest, thread.id]);
  return (
    <Section title={t('threadDetails.summary')}>
      {view.kind === 'loading' && <Loading />}
      {view.kind === 'closedBare' && <p className="td-muted">{t('threadDetails.closedBare')}</p>}
      {view.kind === 'open' && (
        <>
          <p className="td-muted">{t('threadDetails.notClosed')}{view.hint ? ' ' + t('threadDetails.summaryHint') : ''}</p>
          {view.last && <button type="button" className="link-btn td-link" onClick={() => jumpTo(view.last!.id)}>{t('threadDetails.seeLast')}</button>}
        </>
      )}
      {view.kind === 'closed' && <ClosingComment c={view.comment} label={view.label} jumpTo={jumpTo} />}
    </Section>
  );
}

function ClosingComment({ c, label, jumpTo }: { c: Comment; label: string; jumpTo: (id: Id | null) => void }) {
  const users = useStore((s) => s.users);
  const meId = useStore((s) => s.me?.id);
  const [all, setAll] = useState(false);
  const [clipped, setClipped] = useState(false);
  const text = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = text.current;
    if (el && !all) setClipped(el.scrollHeight > el.clientHeight + 1);
  }, [c.content, all]);
  const name = c.mask?.name ?? (c.creator != null ? personName(c.creator, users, meId) : t('threadView.formerMember'));
  return (
    <div className="td-summary">
      <p className="td-muted td-label">{label}</p>
      <p className="td-muted">{name} · {shortDate(c.postedAt)}</p>
      <div ref={text} className={'td-summary-text' + (all ? ' is-all' : '')}><Markdown content={c.content} /></div>
      <p className="td-actions">
        {(clipped || all) && <button type="button" className="link-btn td-link" onClick={() => setAll((v) => !v)} aria-expanded={all}>{all ? t('threadDetails.showLess') : t('threadDetails.showAll')}</button>}
        <button type="button" className="link-btn td-link" onClick={() => jumpTo(c.id)}>{t('threadDetails.showInThread')}</button>
      </p>
    </div>
  );
}
