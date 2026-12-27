import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import type { WorkspaceUser } from '../api/types.ts';
import { t as tr } from '../i18n/index.ts';
import { activeAway, awayLine, localTime } from '../lib/away.ts';
import { customDefault, customError, deviceZone, fromLocalFields, laterLabel, laterOptions, laterSpoken, parseTypedTime, sharedZone, toLocalFields } from '../lib/laterTimes.ts';
import { dndTimeOptions } from '../lib/snooze.ts';
import { useBackClose } from '../lib/backStack.ts';
import { PHONE_QUERY } from '../views/tabs.ts';
import { DateInput } from './DateInput.tsx';
import { Dialog } from './Dialog.tsx';
import { Icon } from './Icon.tsx';
import { useSheet } from './useSheet.ts';

// The Send later menu: the recipient's morning, tomorrow morning, Monday morning and a custom
// time, each with the exact time it would go. A popup menu by the send button on desktop; a bottom
// sheet on phones, where it opens with a long press on the send button.

export const isPhoneWidth = () => typeof window !== 'undefined' && !!window.matchMedia?.(PHONE_QUERY).matches;

export interface SendLaterProps {
  open: boolean;
  onClose: () => void;
  onPick: (at: number) => void;
  anchor: RefObject<HTMLElement | null>;
  // The people the post notifies, without the sender: their zone decides "<Name>'s morning".
  recipients?: WorkspaceUser[];
  // Change time: the custom picker starts at the current time.
  current?: number;
  sheet?: boolean;
}

function recipientNote(recipients: WorkspaceUser[], nowSec: number): string[] {
  const zone = sharedZone(recipients);
  if (!zone) return [];
  const time = localTime(zone, nowSec * 1000);
  if (!time) return [];
  const one = recipients.length === 1 ? recipients[0]! : null;
  const name = one ? one.shortName || one.name.split(/\s+/)[0] || one.name : tr('ui.sendLater.them');
  const lines = [tr('ui.sendLater.theirTime', { time, name })];
  const away = one ? activeAway(one.away, nowSec) : null;
  if (away) lines.push(awayLine(away, one!.timezone));
  return lines;
}

export function SendLaterMenu(p: SendLaterProps) {
  const [custom, setCustom] = useState(false);
  const nowSec = useMemo(() => Math.floor(Date.now() / 1000), [p.open]); // eslint-disable-line react-hooks/exhaustive-deps
  const recipients = p.recipients ?? [];
  const options = useMemo(() => laterOptions({ now: nowSec, myZone: deviceZone(), recipients }), [nowSec, recipients]);
  const note = useMemo(() => recipientNote(recipients, nowSec), [recipients, nowSec]);
  useEffect(() => {
    if (!p.open) setCustom(false);
  }, [p.open]);
  const pick = (at: number) => {
    p.onClose();
    p.onPick(at);
  };
  if (p.sheet) return <LaterSheet {...p} options={options} note={note} custom={custom} setCustom={setCustom} pick={pick} nowSec={nowSec} />;
  return (
    <>
      {p.open && !custom && <LaterPopup {...p} options={options} note={note} onCustom={() => setCustom(true)} pick={pick} />}
      <CustomTimeDialog open={p.open && custom} initial={p.current ?? customDefault(nowSec)} onClose={() => { setCustom(false); p.onClose(); }} onPick={pick} />
    </>
  );
}

type Inner = SendLaterProps & { options: ReturnType<typeof laterOptions>; note: string[]; pick: (at: number) => void };

function LaterPopup(p: Inner & { onCustom: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const items = () => Array.from(ref.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? []);
  useLayoutEffect(() => {
    const a = p.anchor.current;
    const m = ref.current;
    if (!a || !m) return;
    const r = a.getBoundingClientRect();
    const pad = 8;
    const gap = 4;
    const left = Math.max(pad, Math.min(r.right - m.offsetWidth, innerWidth - m.offsetWidth - pad));
    let top = r.top - gap - m.offsetHeight;
    if (top < pad) top = Math.min(r.bottom + gap, innerHeight - m.offsetHeight - pad);
    setPos({ left, top: Math.max(pad, top) });
  }, [p.anchor, p.options.length]);
  useEffect(() => {
    if (pos) items()[0]?.focus({ preventScroll: true });
  }, [pos !== null]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      const n = e.target as Node;
      if (!ref.current?.contains(n) && !p.anchor.current?.contains(n)) p.onClose();
    };
    const close = () => p.onClose();
    document.addEventListener('pointerdown', onDown, true);
    window.addEventListener('resize', close);
    return () => {
      document.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('resize', close);
    };
  }, [p]);
  const dismiss = () => {
    p.onClose();
    p.anchor.current?.focus({ preventScroll: true });
  };
  useBackClose(true, dismiss);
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
    else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      dismiss();
    } else if (e.key === 'Tab') p.onClose();
  };
  return (
    <div ref={ref} className="menu later-menu" role="menu" aria-label={tr('ui.sendLater.title')} onKeyDown={onKey}
      style={pos ? { left: pos.left, top: pos.top } : { left: 0, top: 0, visibility: 'hidden' }}>
      <h3 className="menu-heading" role="presentation">{tr('ui.sendLater.title')}</h3>
      {p.note.map((line) => <p key={line} className="later-note" role="presentation">{line}</p>)}
      {p.options.map((o) => (
        <button key={o.id} type="button" role="menuitem" tabIndex={-1} className="menu-entry" data-later={o.id}
          aria-label={tr('ui.sendLater.optionLabel', { label: o.label, time: laterSpoken(o.at) })} onClick={() => p.pick(o.at)}>
          <span className="menu-entry-label">{o.label}</span>
          <span className="later-time">{laterLabel(o.at)}</span>
        </button>
      ))}
      <button type="button" role="menuitem" tabIndex={-1} className="menu-entry" data-later="custom" onClick={p.onCustom}>
        <span className="menu-entry-label">{tr('ui.sendLater.custom')}</span>
      </button>
    </div>
  );
}

// Desktop custom time: the date in the person's date format, and a time in half-hour steps that
// takes any typed time too.
export function CustomTimeDialog({ open, initial, onClose, onPick, title, submitLabel, minSec }: { open: boolean; initial: number; onClose: () => void; onPick: (at: number) => void; title?: string; submitLabel?: string; minSec?: number }) {
  const [date, setDate] = useState<string | undefined>(toLocalFields(initial).date);
  const [time, setTime] = useState(toLocalFields(initial).time);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!open) return;
    const f = toLocalFields(initial);
    setDate(f.date);
    setTime(f.time);
    setError(null);
  }, [open, initial]);
  const times = useMemo(() => dndTimeOptions(time), [time]);
  const submit = () => {
    const typed = parseTypedTime(times.find((o) => o.label === time)?.value ?? time);
    const at = fromLocalFields(date, typed ?? undefined);
    const err = customError(at, Math.floor(Date.now() / 1000), minSec);
    if (err) return setError(err);
    onPick(at!);
  };
  return (
    <Dialog open={open} onClose={onClose} title={title ?? tr('ui.sendLater.title')} className="dialog-s later-custom">
      <form className="later-custom-form" onSubmit={(e) => { e.preventDefault(); submit(); }}>
        <div className="later-custom-fields">
          <label className="field">
            <span className="field-label">{tr('ui.sendLater.date')}</span>
            <DateInput value={date} onChange={(v) => { setDate(v); setError(null); }} />
          </label>
          <label className="field">
            <span className="field-label">{tr('ui.sendLater.time')}</span>
            <input className="input" list="later-times" value={time} onChange={(e) => { setTime(e.target.value); setError(null); }} inputMode="numeric" autoComplete="off" aria-invalid={!!error} aria-describedby={error ? 'later-error' : undefined} />
            <datalist id="later-times">{times.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}</datalist>
          </label>
        </div>
        {error && <p className="field-error" id="later-error" role="alert">{error}</p>}
        <div className="dialog-actions">
          <button type="button" className="btn btn-ghost" onClick={onClose}>{tr('ui.sendLater.cancel')}</button>
          <button type="submit" className="btn btn-primary">{submitLabel ?? tr('ui.sendLater.schedule')}</button>
        </div>
      </form>
    </Dialog>
  );
}

function LaterSheet(p: Inner & { custom: boolean; setCustom: (v: boolean) => void; nowSec: number }) {
  const { dismiss, dialogProps } = useSheet({ open: p.open, onClose: p.onClose });
  const start = toLocalFields(p.current ?? customDefault(p.nowSec));
  const [date, setDate] = useState(start.date);
  const [time, setTime] = useState(start.time);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!p.custom) return;
    const f = toLocalFields(p.current ?? customDefault(p.nowSec));
    setDate(f.date);
    setTime(f.time);
    setError(null);
  }, [p.custom]); // eslint-disable-line react-hooks/exhaustive-deps
  const schedule = () => {
    const at = fromLocalFields(date, time);
    const err = customError(at, Math.floor(Date.now() / 1000));
    if (err) return setError(err);
    p.pick(at!);
  };
  return (
    <dialog {...dialogProps} className="later-sheet" aria-label={tr('ui.sendLater.title')}>
      {p.open && (
        <div className="later-sheet-inner" role="menu" aria-label={tr('ui.sendLater.title')}>
          <h2 className="later-sheet-title">{tr('ui.sendLater.title')}</h2>
          {p.note.map((line) => <p key={line} className="later-note">{line}</p>)}
          {p.options.map((o) => (
            <button key={o.id} type="button" role="menuitem" className="later-row" data-later={o.id}
              aria-label={tr('ui.sendLater.optionLabel', { label: o.label, time: laterSpoken(o.at) })} onClick={() => p.pick(o.at)}>
              <span>{o.label}</span>
              <span className="later-time">{laterLabel(o.at)}</span>
            </button>
          ))}
          {!p.custom ? (
            <button type="button" role="menuitem" className="later-row" data-later="custom" onClick={() => p.setCustom(true)}>
              <span>{tr('ui.sendLater.custom')}</span>
              <Icon name="chevron" />
            </button>
          ) : (
            <form className="later-sheet-custom" onSubmit={(e) => { e.preventDefault(); schedule(); }}>
              <div className="later-custom-fields">
                <label className="field">
                  <span className="field-label">{tr('ui.sendLater.date')}</span>
                  <input className="input" type="date" value={date} onChange={(e) => { setDate(e.target.value); setError(null); }} />
                </label>
                <label className="field">
                  <span className="field-label">{tr('ui.sendLater.time')}</span>
                  <input className="input" type="time" value={time} onChange={(e) => { setTime(e.target.value); setError(null); }} />
                </label>
              </div>
              {error && <p className="field-error" role="alert">{error}</p>}
              <button type="submit" className="btn btn-primary later-sheet-schedule">{tr('ui.sendLater.schedule')}</button>
            </form>
          )}
          <button type="button" className="btn btn-ghost later-sheet-cancel" onClick={() => dismiss()}>{tr('ui.sendLater.cancel')}</button>
        </div>
      )}
    </dialog>
  );
}
