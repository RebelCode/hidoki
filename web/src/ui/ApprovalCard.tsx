import { useState, type FormEvent } from 'react';
import { Link } from 'react-router';
import { api, ApiError } from '../api/client.ts';
import type { Approval } from '../api/types.ts';
import { errorMessage, toast } from '../store/actions.ts';
import { useStore } from '../store/store.ts';
import { threadPath } from './nav.ts';
import { approvalPreview, approversText, canDecide, statusLine } from '../views/approvals.ts';
import { AuthorBadge, userBadge } from './AiBadge.tsx';
import { Avatar } from './Avatar.tsx';
import { Dialog } from './Dialog.tsx';
import { Markdown } from './Markdown.tsx';
import { PasswordInput } from './PasswordInput.tsx';
import { t } from '../i18n/index.ts';

// Deciding needs a session confirmed in the last 10 minutes; ask for the password, then decide.
function ConfirmPassword({ open, onClose, onConfirmed }: { open: boolean; onClose: () => void; onConfirmed: () => Promise<void> }) {
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await api.reauthenticate(password);
      setPassword('');
      await onConfirmed();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open={open} onClose={onClose} title={t('ui.approvalCard.confirmYourPassword')}>
      <form className="stack" onSubmit={submit}>
        <p className="muted">{t('ui.approvalCard.approvingOrDenyingA')}</p>
        <label className="field"><span className="field-label">{t('ui.approvalCard.password')}</span><PasswordInput autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required autoFocus /></label>
        {error && <p className="field-error" role="alert">{error}</p>}
        <div className="row-end">
          <button type="button" className="btn" onClick={onClose}>{t('ui.approvalCard.cancel')}</button>
          <button type="submit" className="btn btn-primary" disabled={busy || !password}>{busy ? t('ui.approvalCard.checking') : t('ui.approvalCard.confirm')}</button>
        </div>
      </form>
    </Dialog>
  );
}

// An approval as people see it: who asks, exactly what will run, and Approve and Deny for approvers.
const EXCERPT = 600;

// The text an approval would publish, as stored. A long one shows its start and opens in full.
export function PublishedText({ text }: { text: string }) {
  if (!text) return <p className="muted small">{t('ui.approvalCard.noDescription')}</p>;
  if (text.length <= EXCERPT) return <pre className="approval-body" aria-label={t('ui.approvalCard.issueBody')}>{text}</pre>;
  return (
    <details className="approval-body-more">
      <summary>
        <pre className="approval-body" aria-label={t('ui.approvalCard.issueBody')}>{text.slice(0, EXCERPT) + '…'}</pre>
        <span className="approval-body-toggle">{t('ui.approvalCard.showWholeDescription')}</span>
      </summary>
      <pre className="approval-body">{text}</pre>
    </details>
  );
}

export function ApprovalCard({ approval, onChange, showPlace }: { approval: Approval; onChange: (a: Approval) => void; showPlace?: boolean }) {
  const users = useStore((s) => s.users);
  const groups = useStore((s) => s.groups);
  const channels = useStore((s) => s.channels);
  const meId = useStore((s) => s.me?.id);
  const [busy, setBusy] = useState<'approve' | 'deny' | null>(null);
  const [retry, setRetry] = useState<(() => Promise<void>) | null>(null);
  const requester = users[approval.requestedBy];
  const name = (id: number) => users[id]?.name;
  // Channels this person can't see aren't in the store, so they're never named.
  const channelLabel = (id: number | null) => (id != null && channels[id] ? '#' + channels[id].name : t('ui.approvalCard.unseenChannel'));
  const preview = approvalPreview(approval, { channel: channelLabel, user: (id) => name(id) ?? t('ui.approvalCard.someoneLower') });
  const decider = canDecide(approval, {
    id: meId,
    admin: meId !== undefined && users[meId]?.role === 'ADMIN',
    groupIds: meId === undefined ? [] : groups.filter((g) => g.userIds.includes(meId)).map((g) => g.id),
  });

  const decide = async (decision: 'approve' | 'deny') => {
    const run = async () => {
      setBusy(decision);
      try {
        onChange(await api.decideApproval(approval.id, decision, approval.commandHash));
      } finally {
        setBusy(null);
      }
    };
    try {
      await run();
    } catch (err) {
      if (err instanceof ApiError && err.code === 'reauth_required') setRetry(() => run);
      else if (err instanceof ApiError && err.code === 'command_changed') {
        toast({ tone: 'error', message: t('ui.approvalCard.thisRequestChangedSince') });
        onChange(await api.approval(approval.id));
      } else toast({ tone: 'error', message: errorMessage(err) });
    }
  };

  const channel = approval.channelId != null ? channels[approval.channelId] : undefined;
  const place = approval.threadId != null && channel
    ? <Link to={threadPath(approval.workspaceId, channel.id, approval.threadId)}>{t('ui.approvalCard.openTheThread')}</Link>
    : approval.conversationId != null ? <Link to={`/w/${approval.workspaceId}/msg/${approval.conversationId}`}>{t('ui.approvalCard.openTheConversation')}</Link> : null;

  return (
    <article className="card approval-card" aria-label={approval.title} data-status={approval.status}>
      <header className="card-head">
        <div className="row">
          <Avatar user={requester} size="s" />
          <div>
            <h2>{approval.title}</h2>
            <p className="muted small">
              {requester?.name ?? t('ui.approvalCard.someone')} <AuthorBadge kind={userBadge(requester)} /> {t('ui.approvalCard.asked')} {approversText(approval, name, (id) => groups.find((g) => g.id === id)?.name)}
            </p>
          </div>
        </div>
      </header>
      {approval.body && <p>{approval.body}</p>}
      {preview.kind === 'post' ? (
        <div className="approval-preview">
          {preview.title && <p><strong>{preview.title}</strong></p>}
          <Markdown content={preview.content} />
          {preview.poll && <>
            <p><strong>{t('polls.chip', { question: preview.poll.question })}</strong></p>
            <ul className="approval-details">{preview.poll.options.map((o, i) => <li key={i}>{o}</li>)}</ul>
          </>}
          {preview.attachments > 0 && <p className="muted small">{t('ui.approvalCard.attachments', { count: preview.attachments })}</p>}
        </div>
      ) : preview.kind === 'move' ? (
        <p className="approval-preview">
          {t('ui.approvalCard.moveThisThreadFrom', { channelLabel: channelLabel(preview.fromChannelId), channelLabel2: channelLabel(preview.toChannelId) })}
        </p>
      ) : preview.kind === 'action' ? (
        <div className="approval-preview">
          <p>{preview.text}</p>
          {preview.details.length > 0 && <ul className="approval-details">{preview.details.map((d, i) => <li key={i}>{d}</li>)}</ul>}
          {preview.body !== undefined && <PublishedText text={preview.body} />}
        </div>
      ) : (
        <pre className="approval-command"><code>{preview.json}</code></pre>
      )}
      <p className="muted small" role="status">{statusLine(approval, name, Math.floor(Date.now() / 1000))}</p>
      {(decider || (showPlace && place)) && (
        <div className="row-end">
          {showPlace && place}
          {decider && (
            <>
              <button type="button" className="btn" disabled={!!busy} onClick={() => void decide('deny')}>{busy === 'deny' ? t('ui.approvalCard.denying') : t('ui.approvalCard.deny')}</button>
              <button type="button" className={approval.highImpact ? 'btn btn-danger' : 'btn btn-primary'} disabled={!!busy} onClick={() => void decide('approve')}>{busy === 'approve' ? t('ui.approvalCard.approving') : t('ui.approvalCard.approve')}</button>
            </>
          )}
        </div>
      )}
      <ConfirmPassword open={!!retry} onClose={() => setRetry(null)} onConfirmed={async () => {
        const run = retry;
        setRetry(null);
        await run?.().catch((err) => toast({ tone: 'error', message: errorMessage(err) }));
      }} />
    </article>
  );
}