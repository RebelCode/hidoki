import { useEffect, useRef, type ReactNode } from 'react';
import { Icon } from './Icon.tsx';
import { t } from '../i18n/index.ts';
import { useBackClose } from '../lib/backStack.ts';

export function Dialog({ open, onClose, title, children, className }: { open: boolean; onClose: () => void; title: string; children: ReactNode; className?: string }) {
  const ref = useRef<HTMLDialogElement>(null);
  useBackClose(open, onClose);
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) {
      d.showModal();
      // showModal focuses the first control, which is Close. Put focus on the first text field instead, or the dialog itself.
      const field = d.querySelector<HTMLElement>('.dialog-inner > :not(.dialog-head) :is(input:not([type=checkbox],[type=radio],[type=hidden],[type=file]), textarea, select), .dialog-inner > :is(input:not([type=checkbox],[type=radio],[type=hidden],[type=file]), textarea, select)');
      if (d.contains(document.activeElement) && !d.querySelector('.dialog-inner > :not(.dialog-head)')?.contains(document.activeElement)) {
        (field ?? d.querySelector<HTMLElement>('.dialog-inner'))?.focus({ preventScroll: true });
      }
    }
    if (!open && d.open) d.close();
  }, [open]);
  // Chrome closes a dialog by itself on a repeated Escape, also one that stays open to ask first. Show it
  // again once nothing opened from it is in front.
  useEffect(() => {
    if (!open) return;
    const reopen = () => {
      const d = ref.current;
      if (d && !d.open && [...document.querySelectorAll('dialog[open]')].every((o) => o.contains(d))) d.showModal();
    };
    document.addEventListener('close', reopen, true);
    return () => document.removeEventListener('close', reopen, true);
  }, [open]);
  return (
    <dialog
      ref={ref}
      className={'dialog ' + (className ?? '')}
      aria-label={title}
      onCancel={(e) => {
        // Cancelling a file picker inside bubbles a cancel up to here.
        if (e.target !== e.currentTarget) return;
        e.preventDefault();
        // A dialog opened from inside another closes alone: React would bubble Escape to the outer one.
        e.stopPropagation();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === ref.current) onClose();
      }}
    >
      {open && (
        <div className="dialog-inner" tabIndex={-1}>
          <header className="dialog-head">
            <h2>{title}</h2>
            <button type="button" className="icon-btn" onClick={onClose} aria-label={t('ui.dialog.close')}>
              <Icon name="close" />
            </button>
          </header>
          {children}
        </div>
      )}
    </dialog>
  );
}
