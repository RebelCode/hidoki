import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { t as tr } from '../i18n/index.ts';
import {
  customDefault, customError, deviceZone, dueFromDate, dueOptions, fromLocalFields, laterLabel, laterSpoken, REMIND_CUSTOM_MIN_SEC, reminderOptions, toLocalFields,
} from '../lib/laterTimes.ts';
import { useBackClose } from '../lib/backStack.ts';
import { nativeHaptic } from '../lib/native.ts';
import { useOnline } from '../lib/online.ts';
import { toast } from '../store/actions.ts';
import { savedItemOf, setDueDate, setReminder, type SavedTarget } from '../store/later.ts';
import { useStore } from '../store/store.ts';
import { DateInput } from './DateInput.tsx';
import { Dialog } from './Dialog.tsx';
import { Icon } from './Icon.tsx';
import { CustomTimeDialog, isPhoneWidth } from './SendLaterMenu.tsx';
import { useSheet } from './useSheet.ts';

// Remind me and Set due date. Any menu opens them with openLaterMenu; one host in the shell shows
// them: a popup menu beside what opened it on desktop, a bottom sheet on phones. Remind me offers
// In 1 hour, This afternoon, then Send later's own Tomorrow morning and Monday morning, and Custom.

export type LaterMenuMode = 'remind' | 'due';
export interface LaterMenuRequest { target: SavedTarget; mode: LaterMenuMode; anchor?: HTMLElement | null }

type Listener = (r: LaterMenuRequest | null) => void;
const listeners = new Set<Listener>();

// Called from a menu item's onSelect: the menu has just put focus back on its trigger, which
// becomes the anchor.
export function openLaterMenu(req: LaterMenuRequest): void {
  const anchor = req.anchor ?? (document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null);
  for (const l of listeners) l({ ...req, anchor });
}

export const openRemindMenu = (target: SavedTarget, anchor?: HTMLElement | null) => openLaterMenu({ target, mode: 'remind', anchor });
export const openDueMenu = (target: SavedTarget, anchor?: HTMLElement | null) => openLaterMenu({ target, mode: 'due', anchor });

interface Choice { id: string; label: string; right?: string; spoken?: string; destructive?: boolean; onPick: () => void }

export function LaterMenuHost() {
  const [req, setReq] = useState<LaterMenuRequest | null>(null);
  const [custom, setCustom] = useState(false);
  const online = useOnline();
  useEffect(() => {
    const l: Listener = (r) => {
      setCustom(false);
      setReq(r);
    };
    listeners.add(l);
    return () => void listeners.delete(l);
  }, []);
  const item = useStore((s) => (req ? savedItemOf(s, req.target) : undefined));
  const nowSec = useMemo(() => Math.floor(Date.now() / 1000), [req]); // eslint-disable-line react-hooks/exhaustive-deps
  const sheet = useMemo(() => isPhoneWidth(), [req]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!req) return null;
  const close = () => {
    setReq(null);
    setCustom(false);
    if (!sheet) req.anchor?.focus({ preventScroll: true });
  };
  const act = (fn: () => void) => () => {
    close();
    if (!online) return void toast({ tone: 'error', message: tr('later.offline') });
    fn();
  };
  const t = req.target;
  const remind = req.mode === 'remind';
  const pending = remind && item?.remindAt && !item.remindedAt ? item.remindAt : null;
  const title = remind ? tr('later.remindMe') : tr('later.dueDate');
  const note = pending ? tr('later.reminderSetFor', { time: laterLabel(pending) }) : null;
  const choices: Choice[] = remind
    ? reminderOptions({ now: nowSec, myZone: deviceZone() }).map((o) => ({
      id: o.id, label: o.label, right: laterLabel(o.at), spoken: tr('ui.sendLater.optionLabel', { label: o.label, time: laterSpoken(o.at) }), onPick: act(() => void setReminder(t, o.at)),
    }))
    : dueOptions(nowSec).map((o) => ({ id: o.id, label: o.label, onPick: act(() => void setDueDate(t, o.at)) }));
  const remove: Choice | null = remind
    ? (pending ? { id: 'remove', label: tr('later.removeReminder'), destructive: true, onPick: act(() => void setReminder(t, null)) } : null)
    : (item?.dueAt ? { id: 'remove', label: tr('later.removeDueDate'), destructive: true, onPick: act(() => void setDueDate(t, null)) } : null);
  const customLabel = tr('ui.sendLater.custom');
  const inner = { title, note, heading: pending ? tr('later.changeTo') : null, choices, remove, customLabel };
  if (sheet) {
    return (
      <LaterSheet {...inner} mode={req.mode} custom={custom} onCustom={() => setCustom(true)} onClose={close} nowSec={nowSec} current={remind ? pending : item?.dueAt ?? null}
        onCustomPick={(at) => act(() => void (remind ? setReminder(t, at) : setDueDate(t, at)))()} />
    );
  }
  return (
    <>
      {!custom && <LaterPopup {...inner} anchor={req.anchor ?? null} onCustom={() => setCustom(true)} onClose={close} />}
      {remind ? (
        <CustomTimeDialog open={custom} title={title} submitLabel={tr('later.setReminder')} minSec={REMIND_CUSTOM_MIN_SEC} initial={pending ?? customDefault(nowSec)}
          onClose={close} onPick={(at) => act(() => void setReminder(t, at))()} />
      ) : (
        <CustomDueDialog open={custom} initial={item?.dueAt ?? null} onClose={close} onPick={(at) => act(() => void setDueDate(t, at))()} />
      )}
    </>
  );
}

type Inner = { title: string; note: string | null; heading: string | null; choices: Choice[]; remove: Choice | null; customLabel: string };

function LaterPopup(p: Inner & { anchor: HTMLElement | null; onCustom: () => void; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const items = () => Array.from(ref.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? []);
  useLayoutEffect(() => {
    const m = ref.current;
    if (!m) return;
    const pad = 8;
    const r = p.anchor?.isConnected ? p.anchor.getBoundingClientRect() : null;
    let left = r ? r.right - m.offsetWidth : (innerWidth - m.offsetWidth) / 2;
    let top = r ? r.bottom + 4 : innerHeight / 4;
    if (r && top + m.offsetHeight > innerHeight - pad) top = r.top - 4 - m.offsetHeight;
    left = Math.max(pad, Math.min(left, innerWidth - m.offsetWidth - pad));
    top = Math.max(pad, Math.min(top, innerHeight - m.offsetHeight - pad));
    setPos({ left, top });
  }, [p.anchor, p.choices.length]);
  useEffect(() => {
    if (pos) items()[0]?.focus({ preventScroll: true });
  }, [pos !== null]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) p.onClose();
    };
    const close = () => p.onClose();
    document.addEventListener('pointerdown', onDown, true);
    window.addEventListener('resize', close);
    return () => {
      document.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('resize', close);
    };
  }, [p]);
  useBackClose(true, p.onClose);
  const onKey = (e: KeyboardEvent) => {
    const list = items();
    const i = list.indexOf(document.activeElement as HTMLButtonElement);
    const go = (n: number) => {
      e.preventDefault();
      list[(n + list.length) % list.length]?.focus({ preventScroll: true });
    };
    if (e.key === 'ArrowDown') go(i + 1);
    else if (e.key === 'ArrowUp') go(i < 0 ? -1 : i - 1);
    else if (e.key === 'Home') go(0);
    else if (e.key === 'End') go(-1);
    else if (e.key === 'Escape' || e.key === 'ArrowLeft') {
      e.preventDefault();
      e.stopPropagation();
      p.onClose();
    } else if (e.key === 'Tab') p.onClose();
  };
  return (
    <div ref={ref} className="menu later-menu" role="menu" aria-label={p.title} onKeyDown={onKey} data-later-menu
      style={pos ? { left: pos.left, top: pos.top } : { left: 0, top: 0, visibility: 'hidden' }}>
      <h3 className="menu-heading" role="presentation">{p.title}</h3>
      {p.note && <p className="later-note" role="presentation">{p.note}</p>}
      {p.heading && <h3 className="menu-heading" role="presentation">{p.heading}</h3>}
      {p.choices.map((o) => (
        <button key={o.id} type="button" role="menuitem" tabIndex={-1} className="menu-entry" data-later={o.id} aria-label={o.spoken} onClick={o.onPick}>
          <span className="menu-entry-label">{o.label}</span>
          {o.right && <span className="later-time">{o.right}</span>}
        </button>
      ))}
      <button type="button" role="menuitem" tabIndex={-1} className="menu-entry" data-later="custom" onClick={p.onCustom}>
        <span className="menu-entry-label">{p.customLabel}</span>
      </button>
      {p.remove && (
        <>
          <div className="menu-sep" role="separator" />
          <button type="button" role="menuitem" tabIndex={-1} className="menu-entry" data-later="remove" onClick={p.remove.onPick}>
            <span className="menu-entry-label">{p.remove.label}</span>
          </button>
        </>
      )}
    </div>
  );
}

// Desktop custom due date: a day in the person's date format.
function CustomDueDialog({ open, initial, onClose, onPick }: { open: boolean; initial: number | null; onClose: () => void; onPick: (at: number) => void }) {
  const start = () => toLocalFields(initial ?? customDefault(Math.floor(Date.now() / 1000))).date;
  const [date, setDate] = useState<string | undefined>(start);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (open) {
      setDate(start());
      setError(null);
    }
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  const submit = () => {
    const at = dueFromDate(date);
    if (at === null) return setError(tr('later.pickADay'));
    onPick(at);
  };
  return (
    <Dialog open={open} onClose={onClose} title={tr('later.dueDate')} className="dialog-s later-custom">
      <form className="later-custom-form" onSubmit={(e) => { e.preventDefault(); submit(); }}>
        <label className="field">
          <span className="field-label">{tr('ui.sendLater.date')}</span>
          <DateInput value={date} onChange={(v) => { setDate(v); setError(null); }} />
        </label>
        {error && <p className="field-error" role="alert">{error}</p>}
        <div className="dialog-actions">
          <button type="button" className="btn btn-ghost" onClick={onClose}>{tr('ui.sendLater.cancel')}</button>
          <button type="submit" className="btn btn-primary">{tr('later.setDueDate')}</button>
        </div>
      </form>
    </Dialog>
  );
}

// Phones: the options as full-width rows in a bottom sheet, Custom with the native pickers.
function LaterSheet(p: Inner & {
  mode: LaterMenuMode; custom: boolean; onCustom: () => void; onClose: () => void; nowSec: number; current: number | null; onCustomPick: (at: number) => void;
}) {
  const { dismiss, dialogProps } = useSheet({ open: true, onClose: p.onClose });
  const start = toLocalFields(p.current ?? customDefault(p.nowSec));
  const [date, setDate] = useState(start.date);
  const [time, setTime] = useState(start.time);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => nativeHaptic('light'), []);
  const submit = () => {
    if (p.mode === 'due') {
      const at = dueFromDate(date);
      if (at === null) return setError(tr('later.pickADay'));
      return p.onCustomPick(at);
    }
    const at = fromLocalFields(date, time);
    const err = customError(at, Math.floor(Date.now() / 1000), REMIND_CUSTOM_MIN_SEC);
    if (err) return setError(err);
    p.onCustomPick(at!);
  };
  return (
    <dialog {...dialogProps} className="later-sheet" aria-label={p.title} data-later-menu>
      <div className="later-sheet-inner" role="menu" aria-label={p.title}>
        <h2 className="later-sheet-title">{p.title}</h2>
        {p.note && <p className="later-note">{p.note}</p>}
        {p.heading && <p className="later-note later-heading">{p.heading}</p>}
        {p.choices.map((o) => (
          <button key={o.id} type="button" role="menuitem" className="later-row" data-later={o.id} aria-label={o.spoken} onClick={o.onPick}>
            <span>{o.label}</span>
            {o.right && <span className="later-time">{o.right}</span>}
          </button>
        ))}
        {!p.custom ? (
          <button type="button" role="menuitem" className="later-row" data-later="custom" onClick={p.onCustom}>
            <span>{p.customLabel}</span>
            <Icon name="chevron" />
          </button>
        ) : (
          <form className="later-sheet-custom" onSubmit={(e) => { e.preventDefault(); submit(); }}>
            <div className="later-custom-fields">
              <label className="field">
                <span className="field-label">{tr('ui.sendLater.date')}</span>
                <input className="input" type="date" value={date} onChange={(e) => { setDate(e.target.value); setError(null); }} />
              </label>
              {p.mode === 'remind' && (
                <label className="field">
                  <span className="field-label">{tr('ui.sendLater.time')}</span>
                  <input className="input" type="time" value={time} onChange={(e) => { setTime(e.target.value); setError(null); }} />
                </label>
              )}
            </div>
            {error && <p className="field-error" role="alert">{error}</p>}
            <button type="submit" className="btn btn-primary later-sheet-schedule">{p.mode === 'remind' ? tr('later.setReminder') : tr('later.setDueDate')}</button>
          </form>
        )}
        {p.remove && (
          <button type="button" role="menuitem" className="later-row" data-later="remove" onClick={p.remove.onPick}>
            <span>{p.remove.label}</span>
          </button>
        )}
        <button type="button" className="btn btn-ghost later-sheet-cancel" onClick={() => dismiss()}>{tr('ui.sendLater.cancel')}</button>
      </div>
    </dialog>
  );
}
