import { useEffect, useState } from 'react';
import { dismissToast } from '../store/actions.ts';
import { useStore } from '../store/store.ts';
import type { Toast } from '../store/state.ts';
import { undoText } from '../store/text.ts';
import { Icon } from './Icon.tsx';

function ToastItem({ t }: { t: Toast }) {
  const [paused, setPaused] = useState(false);
  useEffect(() => {
    if (paused) return;
    const ms = t.timeoutMs ?? (t.tone === 'error' ? 10_000 : 5000);
    const id = setTimeout(() => dismissToast(t.id), ms);
    return () => clearTimeout(id);
  }, [t, paused]);
  return (
    <div
      className={'toast' + (t.tone === 'error' ? ' toast-error' : '')}
      role={t.tone === 'error' ? 'alert' : 'status'}
      onPointerEnter={() => setPaused(true)}
      onPointerLeave={() => setPaused(false)}
      onFocus={() => setPaused(true)}
      onBlur={() => setPaused(false)}
    >
      <span className="toast-msg">{t.message}</span>
      {t.action && t.actionLabel && (
        <button type="button" className="btn btn-ghost toast-action" title={t.actionLabel === undoText.undoLabel ? undoText.undoLabel : undefined} onClick={() => { t.action!(); dismissToast(t.id); }}>
          {t.actionLabel}
        </button>
      )}
      <button type="button" className="icon-btn" onClick={() => dismissToast(t.id)} aria-label={undoText.closeLabel} title={undoText.closeLabel}>
        <Icon name="close" />
      </button>
    </div>
  );
}

export function Toasts() {
  const toasts = useStore((s) => s.toasts);
  return (
    <div className="toasts" aria-live="polite">
      {toasts.map((t) => <ToastItem key={t.id} t={t} />)}
    </div>
  );
}
