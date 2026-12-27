import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import type { Id, User } from '../../api/types.ts';
import { errorMessage, toast } from '../../store/actions.ts';
import { Avatar } from '../../ui/Avatar.tsx';
import { Dialog } from '../../ui/Dialog.tsx';
import { Icon } from '../../ui/Icon.tsx';
import { ErrorState } from '../ListStates.tsx';
import { t as tr } from '../../i18n/index.ts';
import { formatDay } from '../../lib/time.ts';

export function Section({ title, description, action, children }: { title: string; description?: ReactNode; action?: ReactNode; children: ReactNode }) {
  const id = useId();
  return (
    <section className="card" aria-labelledby={id}>
      <header className="card-head">
        <div>
          <h2 id={id}>{title}</h2>
          {description && <p className="muted small">{description}</p>}
        </div>
        {action}
      </header>
      {children}
    </section>
  );
}

export type SaveState = 'idle' | 'saving' | 'saved' | 'error';

export function SaveStatus({ state, error }: { state: SaveState; error?: string }) {
  return (
    <span className={'save-status' + (state === 'error' ? ' is-error' : '')} role="status" aria-live="polite">
      {state === 'saving' ? tr('settings.common.saving') : state === 'saved' ? tr('settings.common.saved') : state === 'error' ? error || tr('settings.common.couldnTSave') : ''}
    </span>
  );
}

export function useSaver<T>(save: (value: T) => Promise<unknown>) {
  const [state, setState] = useState<SaveState>('idle');
  const [error, setError] = useState('');
  const ref = useRef(save);
  ref.current = save;
  const run = useCallback(async (value: T) => {
    setState('saving');
    setError('');
    try {
      await ref.current(value);
      setState('saved');
      return true;
    } catch (e) {
      setError(errorMessage(e));
      setState('error');
      return false;
    }
  }, []);
  useEffect(() => {
    if (state !== 'saved') return;
    const t = setTimeout(() => setState('idle'), 2500);
    return () => clearTimeout(t);
  }, [state]);
  const reset = useCallback(() => setState((s) => (s === 'error' ? 'idle' : s)), []);
  return { state, error, run, reset };
}

export type Resource<T> = { data: T | undefined; status: 'loading' | 'ready' | 'error'; error: string; slow: boolean; reload: () => void; set: (fn: (cur: T) => T) => void };

export function useResource<T>(load: () => Promise<T>, deps: unknown[]): Resource<T> {
  const [data, setData] = useState<T>();
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [error, setError] = useState('');
  const [slow, setSlow] = useState(false);
  const [n, setN] = useState(0);
  const loader = useRef(load);
  loader.current = load;
  useEffect(() => {
    let live = true;
    setStatus((s) => (data === undefined ? 'loading' : s));
    const t = setTimeout(() => live && setSlow(true), 200);
    loader.current().then(
      (d) => {
        if (!live) return;
        setData(d);
        setStatus('ready');
      },
      (e) => {
        if (!live) return;
        setError(errorMessage(e));
        setStatus('error');
      },
    ).finally(() => clearTimeout(t));
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [...deps, n]);
  return {
    data,
    status,
    error,
    slow,
    reload: () => setN((x) => x + 1),
    set: (fn) => setData((cur) => (cur === undefined ? cur : fn(cur))),
  };
}

export function ResourceView<T>({ r, children, skeleton = 3 }: { r: Resource<T>; children: (data: T) => ReactNode; skeleton?: number }) {
  if (r.status === 'error' && r.data === undefined) return <ErrorState message={r.error} onRetry={r.reload} />;
  if (r.data === undefined) {
    return r.slow ? (
      <div className="skeleton-list" aria-busy="true" aria-label={tr('settings.common.loading')}>
        {Array.from({ length: skeleton }, (_, i) => <div key={i} className="skeleton-row"><span className="skeleton skeleton-avatar" /><span className="skeleton-lines"><span className="skeleton skeleton-line" /><span className="skeleton skeleton-line skeleton-line-s" /></span></div>)}
      </div>
    ) : null;
  }
  return <>{children(r.data)}</>;
}

export function CopyField({ label, value, hint, compact }: { label: string; value: string; hint?: ReactNode; compact?: boolean }) {
  const [copied, setCopied] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      input.current?.select();
      toast({ message: tr('settings.common.selectTheTextAnd') });
    }
  };
  return (
    <div className="copy-field">
      <label className="field">
        <span className={compact ? 'visually-hidden' : 'field-label'}>{label}</span>
        <span className="copy-row">
          <input ref={input} className="input mono" readOnly value={value} onFocus={(e) => e.target.select()} />
          <button type="button" className="btn" onClick={copy}><Icon name={copied ? 'check' : 'copy'} />{copied ? tr('settings.common.copied') : tr('settings.common.copy')}</button>
        </span>
      </label>
      {hint && <p className="field-hint">{hint}</p>}
    </div>
  );
}

export function ConfirmDialog({ open, title, children, confirmLabel, danger, onConfirm, onClose }: { open: boolean; title: string; children: ReactNode; confirmLabel: string; danger?: boolean; onConfirm: () => Promise<void> | void; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    if (open) setError('');
  }, [open]);
  const go = async () => {
    setBusy(true);
    setError('');
    try {
      await onConfirm();
      onClose();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open={open} onClose={onClose} title={title}>
      <div className="stack">
        <div className="muted">{children}</div>
        {error && <p className="field-error" role="alert">{error}</p>}
        <div className="row-end">
          <button type="button" className="btn" onClick={onClose}>{tr('settings.common.cancel')}</button>
          <button type="button" className={'btn ' + (danger ? 'btn-danger' : 'btn-primary')} onClick={go} disabled={busy} autoFocus>{busy ? tr('settings.common.working') : confirmLabel}</button>
        </div>
      </div>
    </Dialog>
  );
}

export function deferred(message: string, run: () => Promise<unknown>, onUndo: () => void, onFail: (e: unknown) => void): void {
  let undone = false;
  const timer = setTimeout(async () => {
    if (undone) return;
    try {
      await run();
    } catch (e) {
      onFail(e);
    }
  }, 6000);
  toast({
    message,
    actionLabel: tr('settings.common.undo'),
    timeoutMs: 6000,
    action: () => {
      undone = true;
      clearTimeout(timer);
      onUndo();
    },
  });
}

export function PeoplePicker({ users, selected, onChange, label }: { users: User[]; selected: Id[]; onChange: (ids: Id[]) => void; label: string }) {
  const [q, setQ] = useState('');
  const needle = q.trim().toLowerCase();
  const shown = needle ? users.filter((u) => (u.name + ' ' + (u.email ?? '')).toLowerCase().includes(needle)) : users;
  const set = new Set(selected);
  return (
    <fieldset className="picker">
      <legend className="field-label">{tr('settings.common.selected', { label, length: selected.length })}</legend>
      <input className="input" type="search" placeholder={tr('settings.common.filterPeople')} value={q} onChange={(e) => setQ(e.target.value)} aria-label={tr('settings.common.filterPeople')} />
      <ul className="picker-list">
        {shown.map((u) => (
          <li key={u.id}>
            <label className="picker-item">
              <input type="checkbox" checked={set.has(u.id)} onChange={(e) => onChange(e.target.checked ? [...selected, u.id] : selected.filter((x) => x !== u.id))} />
              <Avatar user={u} size="s" />
              <span className="picker-name">{u.name}</span>
              <span className="muted small truncate">{u.email}</span>
            </label>
          </li>
        ))}
        {!shown.length && <li className="muted small picker-empty">{tr('settings.common.noOneMatches', { q })}</li>}
      </ul>
    </fieldset>
  );
}

export function formatDate(at: number | null | undefined): string {
  if (!at) return tr('settings.common.never');
  return formatDay(at);
}
