import { useState } from 'react';
import { Dialog } from './Dialog.tsx';
import { t } from '../i18n/index.ts';

export function ConfirmDialog({ open, onClose, onConfirm, title, description, confirmLabel, cancelLabel = t('ui.confirmDialog.cancel'), destructive }: {
  open: boolean;
  onClose: () => void;
  onConfirm: () => void | Promise<void>;
  title: string;
  description?: string;
  confirmLabel: string;
  cancelLabel?: string;
  destructive?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const confirm = async () => {
    setBusy(true);
    try {
      await onConfirm();
      onClose();
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open={open} onClose={onClose} title={title} className="dialog-confirm">
      {description && <p className="confirm-text">{description}</p>}
      <div className="confirm-actions">
        <button type="button" className="btn" onClick={onClose} disabled={busy}>{cancelLabel}</button>
        <button type="button" className={'btn btn-primary' + (destructive ? ' btn-danger' : '')} onClick={() => void confirm()} disabled={busy} autoFocus>{confirmLabel}</button>
      </div>
    </Dialog>
  );
}
