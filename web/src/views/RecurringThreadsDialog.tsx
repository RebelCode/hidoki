import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router';
import type { Channel, RecurringThread } from '../api/types.ts';
import { t as tr } from '../i18n/index.ts';
import { deviceZone, laterLabel } from '../lib/laterTimes.ts';
import { DATE_PLACEHOLDER, fieldsIn, ruleWords } from '../lib/recurrence.ts';
import { errorMessage } from '../store/actions.ts';
import { loadRecurring, postRecurringNow, setRecurringPaused, stopRecurring, updateRecurring } from '../store/recurring.ts';
import { useStore } from '../store/store.ts';
import { threadPath } from '../ui/nav.ts';
import { ConfirmDialog } from '../ui/ConfirmDialog.tsx';
import { Dialog } from '../ui/Dialog.tsx';
import { CustomRepeatDialog, RepeatMenu, StartsField, useRepeat } from '../ui/RepeatMenu.tsx';

// The channel ⋯ menu's "Recurring threads…": each one with its schedule in words, its next run or
// "Paused", its author, and Edit, Pause or Resume, Post now and Stop… for its author and admins.

function reasonText(r: RecurringThread): string | null {
  switch (r.pausedReason) {
    case 'not_member': return tr('recurring.reason.not_member');
    case 'archived': return tr('recurring.reason.archived');
    case 'read_only': return tr('recurring.reason.read_only');
    case 'author_removed': return tr('recurring.reason.author_removed');
    case 'agent_paused': return tr('recurring.reason.agent_paused');
    case 'credential_revoked': return tr('recurring.reason.credential_revoked');
    default: return null;
  }
}

export function recurringStatus(r: RecurringThread): string {
  if (r.nextAt != null) return tr('recurring.next', { time: laterLabel(r.nextAt) });
  const reason = reasonText(r);
  return reason ? tr('recurring.pausedWhy', { reason }) : tr('recurring.paused');
}

export function RecurringThreadsDialog({ channel, open, onClose }: { channel: Channel; open: boolean; onClose: () => void }) {
  const list = useStore((s) => s.recurring[channel.id]);
  const users = useStore((s) => s.users);
  const me = useStore((s) => s.me);
  const admin = useStore((s) => (s.me ? s.users[s.me.id]?.role === 'ADMIN' : false));
  const navigate = useNavigate();
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<RecurringThread | null>(null);
  const [stopping, setStopping] = useState<RecurringThread | null>(null);
  useEffect(() => {
    if (!open) return;
    setError(null);
    loadRecurring(channel.id, true).catch((e) => setError(errorMessage(e)));
  }, [open, channel.id]);
  const canChange = (r: RecurringThread) => admin || r.authorId === me?.id;
  return (
    <Dialog open={open} onClose={onClose} title={tr('recurring.title')} className="dialog-wide recurring-dialog">
      {error ? (
        <p className="field-error" role="alert">{error}</p>
      ) : !list ? (
        <p className="muted" role="status">{tr('recurring.loading')}</p>
      ) : list.length === 0 ? (
        <div className="recurring-empty">
          <p className="recurring-empty-title">{tr('recurring.emptyTitle')}</p>
          <p className="muted">{tr('recurring.emptyBody')}</p>
        </div>
      ) : (
        <ul className="recurring-list">
          {list.map((r) => (
            <li key={r.id} className={'recurring-row' + (r.paused ? ' is-paused' : '')}>
              <div className="recurring-main">
                <strong className="recurring-title">{r.title}</strong>
                <span className="recurring-meta">
                  <span>{ruleWords(r.rule)}{r.timezone !== deviceZone() && ` (${r.timezone.split('/').pop()!.replaceAll('_', ' ')})`}</span>
                  <span aria-hidden="true"> · </span>
                  <span className={r.paused ? 'recurring-paused' : undefined}>{recurringStatus(r)}</span>
                  {users[r.authorId] && <><span aria-hidden="true"> · </span><span>{tr('recurring.by', { name: users[r.authorId]!.name })}</span></>}
                </span>
              </div>
              {canChange(r) && (
                <div className="recurring-actions" role="group" aria-label={tr('recurring.actions', { title: r.title })}>
                  <button type="button" className="btn btn-s" onClick={() => setEditing(r)}>{tr('recurring.edit')}</button>
                  <button type="button" className="btn btn-s" onClick={() => void setRecurringPaused(r, !r.paused)}>{r.paused ? tr('recurring.resume') : tr('recurring.pause')}</button>
                  <button type="button" className="btn btn-s" onClick={() => void postRecurringNow(r).then((id) => {
                    if (id == null) return;
                    onClose();
                    navigate(threadPath(channel.workspaceId, channel.id, id));
                  })}>{tr('recurring.postNow')}</button>
                  <button type="button" className="btn btn-s" onClick={() => setStopping(r)}>{tr('recurring.stop')}</button>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      {editing && <EditRecurringDialog recurring={editing} onClose={() => setEditing(null)} />}
      <ConfirmDialog open={!!stopping} onClose={() => setStopping(null)} destructive title={tr('recurring.stopTitle')} description={tr('recurring.stopBody')}
        confirmLabel={tr('recurring.stopConfirm')} onConfirm={async () => { if (stopping) await stopRecurring(stopping); setStopping(null); }} />
    </Dialog>
  );
}

// Edit: title, body, repeat and start. It keeps the time zone it was set up in, unless the person
// asks to use their current one. An admin retimes someone else's: only its author changes the words.
function EditRecurringDialog({ recurring: r, onClose }: { recurring: RecurringThread; onClose: () => void }) {
  const mine = deviceZone();
  const isAuthor = useStore((s) => s.me?.id === r.authorId);
  const [useMine, setUseMine] = useState(false);
  const zone = useMine ? mine : r.timezone;
  const repeat = useRepeat(zone, { rule: r.rule, start: fieldsIn(r.timezone, r.nextAt ?? r.startsAt) });
  const [title, setTitle] = useState(r.title);
  const [content, setContent] = useState(r.content);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const save = async () => {
    if (!title.trim() || !repeat.rule) return;
    if (repeat.error || repeat.startsAt == null) return setError(repeat.error ?? tr('ui.repeat.pastStart'));
    setBusy(true);
    try {
      await updateRecurring(r.id, { ...(isAuthor ? { title: title.trim(), content } : {}), rule: repeat.rule, startsAt: repeat.startsAt, timezone: zone });
      onClose();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open onClose={onClose} title={tr('recurring.editTitle')} className="dialog-wide template-dialog">
      <form className="template-form" onSubmit={(e) => { e.preventDefault(); void save(); }}>
        {isAuthor ? <>
        <label className="field">
          <span className="field-label">{tr('ui.templates.titleField')}</span>
          <input className="input" value={title} maxLength={300} required onChange={(e) => setTitle(e.target.value)} aria-describedby="recurring-help" />
        </label>
        <label className="field">
          <span className="field-label">{tr('ui.templates.bodyField')}</span>
          <textarea className="input template-body" value={content} rows={6} onChange={(e) => setContent(e.target.value)} aria-describedby="recurring-help" />
        </label>
        <p className="muted small" id="recurring-help">{tr('ui.templates.help', { placeholder: DATE_PLACEHOLDER })}</p>
        </> : <p><strong>{r.title}</strong></p>}
        <div className="newthread-pills">
          <RepeatMenu start={repeat.start} choice={repeat.choice} rule={repeat.rule} onChoose={(c) => c && repeat.setChoice(c)} onCustom={() => repeat.setCustomOpen(true)} />
        </div>
        <StartsField repeat={repeat} />
        {r.timezone !== mine ? (
          <label className="recurring-zone">
            <input type="checkbox" checked={useMine} onChange={(e) => setUseMine(e.target.checked)} />
            <span>{tr('recurring.useMyZone', { zone: mine })}</span>
          </label>
        ) : null}
        {r.timezone !== mine && !useMine && <p className="muted small">{tr('recurring.zoneNote', { zone: r.timezone })}</p>}
        {error && <p className="field-error" role="alert">{error}</p>}
        <div className="confirm-actions">
          <button type="button" className="btn btn-ghost" onClick={onClose}>{tr('ui.templates.cancel')}</button>
          <button type="submit" className="btn btn-primary" disabled={busy || !title.trim()}>{tr('recurring.save')}</button>
        </div>
      </form>
      <CustomRepeatDialog open={repeat.customOpen} start={repeat.start} initial={repeat.rule}
        onClose={() => repeat.setCustomOpen(false)}
        onDone={(rule) => { repeat.setChoice({ preset: 'custom', rule }); repeat.setCustomOpen(false); }} />
    </Dialog>
  );
}
