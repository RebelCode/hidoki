import { useEffect, useMemo } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import type { FollowUp, Id } from '../api/types.ts';
import { t as tr } from '../i18n/index.ts';
import { ChannelIcon } from '../ui/Icon.tsx';
import { assignedLine, canComplete, dueStatus, groupFollowUps, personName } from '../lib/followUps.ts';
import { dayLabel, daySpoken, localDay } from '../lib/laterTimes.ts';
import { useOnline } from '../lib/online.ts';
import { completeFollowUp, loadFollowUps } from '../store/followUps.ts';
import { useStore } from '../store/store.ts';
import { threadPath } from '../ui/nav.ts';
import { conversationTitle } from './ConversationDialogs.tsx';
import { EmptyState, ErrorState, Loading } from './ListStates.tsx';

// The Follow-ups view: "Assigned to me" and "Assigned by me", grouped Overdue, Due today, Upcoming
// and No due date, with "Show completed" adding the completed ones at the end.

export const followUpsPath = (ws: Id, tab: 'mine' | 'by' = 'mine', done = false) =>
  `/w/${ws}/follow-ups${tab === 'by' || done ? '?' + new URLSearchParams({ ...(tab === 'by' ? { tab: 'by' } : {}), ...(done ? { done: '1' } : {}) }) : ''}`;

export function useFollowUpsTab(): { tab: 'mine' | 'by'; done: boolean } {
  const [search] = useSearchParams();
  return { tab: search.get('tab') === 'by' ? 'by' : 'mine', done: search.get('done') === '1' };
}

export function FollowUpsTools({ ws }: { ws: Id }) {
  const { tab, done } = useFollowUpsTab();
  const navigate = useNavigate();
  return (
    <div className="page-tools followup-tools">
      <div className="seg" role="tablist" aria-label={tr('followUps.title')}>
        <Link role="tab" aria-selected={tab === 'mine'} className={'seg-item' + (tab === 'mine' ? ' is-active' : '')} to={followUpsPath(ws, 'mine', done)}>{tr('followUps.tabMine')}</Link>
        <Link role="tab" aria-selected={tab === 'by'} className={'seg-item' + (tab === 'by' ? ' is-active' : '')} to={followUpsPath(ws, 'by', done)}>{tr('followUps.tabBy')}</Link>
      </div>
      <label className="followup-toggle">
        <input type="checkbox" checked={done} onChange={(e) => navigate(followUpsPath(ws, tab, e.target.checked), { replace: true })} />
        <span>{tr('followUps.showCompleted')}</span>
      </label>
    </div>
  );
}

export function FollowUpsBody({ ws }: { ws: Id }) {
  const { tab, done } = useFollowUpsTab();
  const role = tab === 'mine' ? 'assignee' : 'creator';
  const pool = useStore((s) => s.followUps);
  const meId = useStore((s) => s.me?.id);
  useEffect(() => {
    void loadFollowUps(ws, `${role}:open`);
    if (done) void loadFollowUps(ws, `${role}:done`);
  }, [ws, role, done]);
  const today = localDay(Date.now() / 1000);
  const list = useMemo(() => Object.values(pool.items).filter((f) => !pool.gone[f.id]
    && (role === 'assignee' ? f.assigneeId === meId && f.assigneeAccess !== 'no_access' : f.creatorId === meId)
    && (done || f.state === 'open')), [pool, role, meId, done]);
  const groups = groupFollowUps(list, { today, mine: role === 'assignee' });
  const status = pool.lists[`${role}:open`];
  if (status === 'error' && !list.length) return <ErrorState message={pool.error} onRetry={() => void loadFollowUps(ws, `${role}:open`, true)} />;
  if ((status === 'loading' || status === undefined || status === 'idle') && !list.length) return <Loading label={tr('followUps.loading')} />;
  if (!list.length) {
    return role === 'assignee'
      ? <EmptyState title={tr('followUps.emptyMineTitle')}>{tr('followUps.emptyMineBody')}</EmptyState>
      : <EmptyState title={tr('followUps.emptyByTitle')}>{tr('followUps.emptyByBody')}</EmptyState>;
  }
  return (
    <>
      {groups.map((g) => (
        <section key={g.key} className="trow-group" aria-label={g.label}>
          <h2 className="trow-group-head">{g.label}</h2>
          <ul className="thread-list followup-list">{g.items.map((f) => <FollowUpRow key={f.id} f={f} ws={ws} role={role} today={today} />)}</ul>
        </section>
      ))}
    </>
  );
}

function FollowUpRow({ f, ws, role, today }: { f: FollowUp; ws: Id; role: 'assignee' | 'creator'; today: string }) {
  const navigate = useNavigate();
  const online = useOnline();
  const meId = useStore((s) => s.me?.id);
  const users = useStore((s) => s.users);
  const admin = useStore((s) => (s.me ? s.users[s.me.id]?.role === 'ADMIN' : false));
  const conv = useStore((s) => (f.conversationId != null ? s.conversations[f.conversationId] : undefined));
  const channelId = f.post?.channelId ?? null;
  const channel = useStore((s) => (channelId != null ? s.channels[channelId] : undefined));
  const text = f.note || f.post?.snippet || f.post?.threadTitle || '';
  const where = f.conversationId != null
    ? tr('followUps.inConversation', { name: conv ? conversationTitle(conv, users, meId) : tr('followUps.aConversation') })
    : tr('followUps.inThread', { title: f.post?.threadTitle ?? '' });
  const who = role === 'assignee'
    ? tr('followUps.from', { name: f.creatorId === meId ? tr('followUps.yourself') : personName(f.creatorId, users, meId) })
    : tr('followUps.to', { name: personName(f.assigneeId, users, meId) });
  const status = dueStatus(f, role === 'assignee' ? today : undefined);
  const done = f.state === 'done';
  const open = () => {
    if (f.conversationId != null) return navigate(`/w/${ws}/msg/${f.conversationId}#m${f.targetId}`);
    if (channelId != null && f.threadId != null) navigate(threadPath(ws, channelId, f.threadId) + (f.targetType === 'comment' ? `#c${f.targetId}` : ''));
  };
  const due = !f.dueOn ? null : status === 'overdue' ? tr('followUps.overdueSince', { date: dayLabel(f.dueOn) }) : tr('followUps.due', { date: dayLabel(f.dueOn) });
  const label = text || tr('followUps.untitled');
  return (
    <li className={'followup-row' + (done ? ' is-done' : '')}>
      <label className="followup-check">
        {canComplete(f, meId, admin) && (
          <input type="checkbox" checked={done} disabled={!online} aria-label={done ? tr('followUps.reopenLabel', { note: label }) : tr('followUps.completeLabel', { note: label })}
            onChange={(e) => void completeFollowUp(f, e.target.checked)} />
        )}
      </label>
      <button type="button" className="followup-open" onClick={open}>
        <span className="followup-text">{label}</span>
        <span className="followup-meta">{where}{channel && <> · <span className="channel-ref"><ChannelIcon channel={channel} />{channel.name}</span></>} · {who}{f.assigneeAccess === 'no_access' && role === 'creator' ? ' · ' + tr('followUps.cantSee', { name: personName(f.assigneeId, users, meId).split(' ')[0]! }) : ''}</span>
      </button>
      <span className="followup-side">
        {done
          ? <span className="scheduled-chip">{tr('followUps.completed')}</span>
          : due && <span className={'scheduled-chip' + (status === 'overdue' ? ' is-overdue' : '')} aria-label={status === 'overdue' ? tr('followUps.overdueSince', { date: daySpoken(f.dueOn!) }) : tr('followUps.due', { date: daySpoken(f.dueOn!) })}>{due}</span>}
      </span>
    </li>
  );
}

// The Inbox row's "Assigned to you by …" line, for ThreadRow.
export function AssignedLine({ f }: { f: FollowUp }) {
  const users = useStore((s) => s.users);
  const meId = useStore((s) => s.me?.id);
  const line = assignedLine(f, { users, meId, today: localDay(Date.now() / 1000) });
  return <p className={'trow-assigned' + (line.overdue ? ' is-overdue' : '')}>{line.text}</p>;
}
