import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { api } from '../api/client.ts';
import type { Approval, Id } from '../api/types.ts';
import { onApprovalEvent } from '../lib/approvalBus.ts';
import { errorMessage } from '../store/actions.ts';
import { useStore } from '../store/store.ts';
import { ApprovalCard } from '../ui/ApprovalCard.tsx';
import { Icon } from '../ui/Icon.tsx';
import { approvalPath } from './approvals.ts';
import { ErrorState } from './ListStates.tsx';
import { t } from '../i18n/index.ts';

// Loads with load(), and again whenever an approval event matches.
function useApprovals<T>(load: () => Promise<T>, matches: (ev: { id: Id; threadId?: Id | null; conversationId?: Id | null }) => boolean, deps: unknown[]) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState('');
  const [n, setN] = useState(0);
  useEffect(() => {
    let live = true;
    load().then((d) => live && (setData(d), setError('')), (e) => live && setError(errorMessage(e)));
    return () => {
      live = false;
    };
  }, [...deps, n]);
  useEffect(() => onApprovalEvent((ev) => {
    if (matches(ev)) setN((x) => x + 1);
  }), deps);
  return { data, setData, error, reload: () => setN((x) => x + 1) };
}

// The page a push opens: one approval card.
export function ApprovalView({ ws, approvalId, onBack }: { ws: Id; approvalId: Id; onBack: () => void }) {
  const { data, setData, error, reload } = useApprovals(() => api.approval(approvalId), (ev) => ev.id === approvalId, [approvalId]);
  return (
    <section className="pane pane-main" aria-label={t('approvals.approvalRequest')} aria-busy={!data && !error}>
      <header className="pane-head">
        <button type="button" className="icon-btn" onClick={onBack} aria-label={t('approvals.backToTheInbox')}><Icon name="back" /></button>
        <h1 className="pane-title">{t('approvals.approvalRequest')}</h1>
      </header>
      <div className="pane-scroll">
        <div className="reading reading-col stack">
          {error ? <ErrorState message={error} onRetry={reload} /> : data ? (
            data.workspaceId === ws ? <ApprovalCard approval={data} onChange={setData} showPlace /> : <p className="muted">{t('approvals.thisRequestBelongsTo')}</p>
          ) : <div className="thread-skeleton"><span className="skeleton skeleton-title" /><span className="skeleton skeleton-line" /></div>}
        </div>
      </div>
    </section>
  );
}

// Pending requests whose card sits in this thread or conversation, above the composer.
export function PendingApprovals({ threadId, conversationId }: { threadId?: Id; conversationId?: Id }) {
  const ws = useStore((s) => s.wsId);
  const { data, setData } = useApprovals(
    () => (ws == null ? Promise.resolve([]) : api.approvals(ws, { status: 'pending', ...(threadId ? { threadId } : { conversationId }) })),
    (ev) => (threadId != null && ev.threadId === threadId) || (conversationId != null && ev.conversationId === conversationId),
    [ws, threadId, conversationId],
  );
  if (!data?.length) return null;
  return (
    <div className="stack" aria-label={t('approvals.waitingForApproval')}>
      {data.map((a) => (
        <ApprovalCard key={a.id} approval={a} onChange={(next) => setData((list) => (list ?? []).map((x) => (x.id === next.id ? next : x)).filter((x) => x.status === 'pending'))} />
      ))}
    </div>
  );
}

// The inbox item: requests waiting on me, each opening its card.
export function ApprovalsInbox({ ws }: { ws: Id }) {
  const users = useStore((s) => s.users);
  const { data } = useApprovals(() => api.approvals(ws, { status: 'pending', role: 'approver' }), () => true, [ws]);
  if (!data?.length) return null;
  return (
    <section className="card" aria-label={t('approvals.waitingForYourApproval')}>
      <header className="card-head"><h2>{t('approvals.waitingForYourApproval')}</h2></header>
      <ul className="stack">
        {data.map((a: Approval) => (
          <li key={a.id}>
            <Link to={approvalPath(ws, a.id)}>{a.title}</Link>
            <span className="muted small"> · {users[a.requestedBy]?.name ?? t('approvals.someone')}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
