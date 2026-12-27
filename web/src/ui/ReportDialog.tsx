import { useEffect, useState, type FormEvent } from 'react';
import { api } from '../api/client.ts';
import type { ReportReason } from '../api/types.ts';
import { setReportOpener, type ReportRequest } from '../lib/safety.ts';
import { errorMessage, toast } from '../store/actions.ts';
import { Dialog } from './Dialog.tsx';
import { t } from '../i18n/index.ts';

const REASONS = (): { value: ReportReason; label: string }[] => [
  { value: 'spam', label: t('safety.reasonSpam') },
  { value: 'harassment', label: t('safety.reasonHarassment') },
  { value: 'inappropriate', label: t('safety.reasonInappropriate') },
  { value: 'other', label: t('safety.reasonOther') },
];

export function ReportDialog() {
  const [target, setTarget] = useState<ReportRequest | null>(null);
  const [reason, setReason] = useState<ReportReason>('spam');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => setReportOpener((r) => {
    setReason('spam');
    setNote('');
    setError('');
    setTarget(r);
  }), []);

  const close = () => setTarget(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!target || busy) return;
    setBusy(true);
    setError('');
    try {
      await api.report({ ...target, reason, ...(note.trim() ? { note: note.trim() } : {}) });
      toast({ message: t('safety.reportSent') });
      close();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={!!target} onClose={close} title={target?.targetType === 'user' ? t('safety.reportPerson') : t('safety.reportPost')} className="dialog-confirm">
      <form className="thread-dialog-body" onSubmit={(e) => void submit(e)}>
        <p className="confirm-text">{t('safety.reportIntro')}</p>
        <div className="choice-list" role="radiogroup" aria-label={t('safety.reason')}>
          {REASONS().map((r) => (
            <label key={r.value} className="choice">
              <input type="radio" name="report-reason" checked={reason === r.value} onChange={() => setReason(r.value)} />
              <span>{r.label}</span>
            </label>
          ))}
        </div>
        <label className="field">
          <span className="field-label">{t('safety.note')}</span>
          <textarea className="input" rows={3} maxLength={1000} value={note} onChange={(e) => setNote(e.target.value)} />
        </label>
        {error && <p className="field-error" role="alert">{error}</p>}
        <div className="confirm-actions">
          <button type="button" className="btn" onClick={close}>{t('safety.cancel')}</button>
          <button type="submit" className="btn btn-primary" disabled={busy}>{busy ? t('safety.sending') : t('safety.send')}</button>
        </div>
      </form>
    </Dialog>
  );
}
