import { useEffect, useMemo, useState } from 'react';
import type { RecurrenceRule } from '../api/types.ts';
import { t as tr } from '../i18n/index.ts';
import { laterLabel } from '../lib/laterTimes.ts';
import { atFields, defaultStart, isoWeekday, nextOccurrence, presetLabel, presetOf, REPEAT_PRESETS, ruleWithStart, ruleWords, weekdayName, type RepeatPreset, type StartFields } from '../lib/recurrence.ts';
import { DateInput } from './DateInput.tsx';
import { Dialog } from './Dialog.tsx';
import { PHONE_QUERY } from '../views/tabs.ts';
import { useMediaQuery } from './useLongPress.ts';
import type { MenuEntry } from './Menu.tsx';
import { PillMenu } from './PillMenu.tsx';

// "Repeat ▾" in the new-thread form: Does not repeat, the presets (their weekday and day of the
// month come from the Starts date), and Custom…, which opens a small form.

export type RepeatChoice = { preset: RepeatPreset } | { preset: 'custom'; rule: RecurrenceRule };

export interface RepeatMenuProps {
  start: StartFields;
  choice: RepeatChoice | null;
  rule: RecurrenceRule | null;
  onChoose: (choice: RepeatChoice | null) => void;
  onCustom: () => void;
}

export function repeatMenuEntries(p: Pick<RepeatMenuProps, 'start' | 'choice' | 'onChoose' | 'onCustom'>): MenuEntry[] {
  const current = p.choice?.preset ?? 'none';
  return [
    { label: tr('ui.repeat.none'), checked: current === 'none', onSelect: () => p.onChoose(null) },
    { separator: true },
    ...REPEAT_PRESETS.map((preset): MenuEntry => ({ label: presetLabel(preset, p.start), checked: current === preset, onSelect: () => p.onChoose({ preset }) })),
    { separator: true },
    { label: tr('ui.repeat.custom'), checked: current === 'custom', onSelect: p.onCustom },
  ];
}

export function RepeatMenu(p: RepeatMenuProps) {
  const words = p.rule ? ruleWords(p.rule) : null;
  return (
    <PillMenu
      text={words ? tr('ui.repeat.pillWith', { schedule: words }) : tr('ui.repeat.pill')}
      label={tr('ui.repeat.pillLabel', { schedule: words ?? tr('ui.repeat.none') })}
      title={tr('ui.repeat.pill')}
      items={repeatMenuEntries(p)}
      active={!!words}
    />
  );
}

type MonthMode = 'day' | 'nth';

// Custom…: "Every [1-12] [weeks | months]", weekdays for weeks, "on day N" or "on the first ...
// last <weekday>" for months. The time is the Starts field's.
export function CustomRepeatDialog({ open, start, initial, onClose, onDone }: {
  open: boolean;
  start: StartFields;
  initial: RecurrenceRule | null;
  onClose: () => void;
  onDone: (rule: RecurrenceRule) => void;
}) {
  const startDay = (() => {
    const [y, m, d] = start.date.split('-').map(Number) as [number, number, number];
    return { y, m, d, wd: isoWeekday({ y, m, d }) };
  })();
  const [interval, setInterval_] = useState(1);
  const [unit, setUnit] = useState<'weekly' | 'monthly'>('weekly');
  const [days, setDays] = useState<number[]>([startDay.wd]);
  const [mode, setMode] = useState<MonthMode>('day');
  const [monthDay, setMonthDay] = useState(startDay.d);
  const [nth, setNth] = useState<1 | 2 | 3 | 4 | -1>(1);
  const [weekday, setWeekday] = useState(startDay.wd);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    const r = initial;
    setInterval_(r?.interval ?? 1);
    setUnit(r?.freq ?? 'weekly');
    setDays(r?.weekdays?.length ? r.weekdays : [startDay.wd]);
    setMode(r?.freq === 'monthly' && r.monthDay == null ? 'nth' : 'day');
    setMonthDay(r?.monthDay ?? startDay.d);
    setNth(r?.nth ?? 1);
    setWeekday(r?.weekday ?? startDay.wd);
    setError(null);
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  const toggle = (d: number) => setDays((cur) => (cur.includes(d) ? cur.filter((x) => x !== d) : [...cur, d].sort((a, b) => a - b)));
  const done = () => {
    if (unit === 'weekly' && !days.length) return setError(tr('ui.repeat.pickDay'));
    const rule: RecurrenceRule = unit === 'weekly'
      ? { freq: 'weekly', interval, weekdays: days, time: start.time }
      : mode === 'day'
        ? { freq: 'monthly', interval, monthDay, time: start.time }
        : { freq: 'monthly', interval, nth, weekday, time: start.time };
    onDone(rule);
  };
  const nthNames: [1 | 2 | 3 | 4 | -1, string][] = [[1, tr('lib.recurrence.first')], [2, tr('lib.recurrence.second')], [3, tr('lib.recurrence.third')], [4, tr('lib.recurrence.fourth')], [-1, tr('lib.recurrence.last')]];
  return (
    <Dialog open={open} onClose={onClose} title={tr('ui.repeat.customTitle')} className="dialog-s repeat-custom">
      <form className="repeat-custom-form" onSubmit={(e) => { e.preventDefault(); done(); }}>
        <div className="repeat-custom-row">
          <span className="field-label" id="repeat-every">{tr('ui.repeat.every')}</span>
          <input className="input repeat-interval" type="number" min={1} max={12} value={interval} aria-labelledby="repeat-every"
            onChange={(e) => setInterval_(Math.min(12, Math.max(1, Number(e.target.value) || 1)))} />
          <select className="input" value={unit} aria-labelledby="repeat-every" onChange={(e) => setUnit(e.target.value as 'weekly' | 'monthly')}>
            <option value="weekly">{tr('ui.repeat.weeks')}</option>
            <option value="monthly">{tr('ui.repeat.months')}</option>
          </select>
        </div>
        {unit === 'weekly' ? (
          <fieldset className="repeat-days">
            <legend className="field-label">{tr('ui.repeat.onDays')}</legend>
            {[1, 2, 3, 4, 5, 6, 7].map((d) => (
              <label key={d} className="repeat-day">
                <input type="checkbox" checked={days.includes(d)} onChange={() => { toggle(d); setError(null); }} />
                <span>{weekdayName(d, undefined, 'short')}</span>
              </label>
            ))}
          </fieldset>
        ) : (
          <div className="repeat-month" role="radiogroup">
            <label className="repeat-custom-row">
              <input type="radio" name="repeat-month" checked={mode === 'day'} onChange={() => setMode('day')} />
              <span>{tr('ui.repeat.onDayLabel')}</span>
              <input className="input repeat-interval" type="number" min={1} max={31} value={monthDay} disabled={mode !== 'day'}
                aria-label={tr('ui.repeat.onDayLabel')} onChange={(e) => setMonthDay(Math.min(31, Math.max(1, Number(e.target.value) || 1)))} />
            </label>
            <label className="repeat-custom-row">
              <input type="radio" name="repeat-month" checked={mode === 'nth'} onChange={() => setMode('nth')} />
              <span>{tr('ui.repeat.onTheLabel')}</span>
              <select className="input" value={nth} disabled={mode !== 'nth'} aria-label={tr('ui.repeat.onTheLabel')} onChange={(e) => setNth(Number(e.target.value) as 1 | 2 | 3 | 4 | -1)}>
                {nthNames.map(([v, label]) => <option key={v} value={v}>{label}</option>)}
              </select>
              <select className="input" value={weekday} disabled={mode !== 'nth'} aria-label={tr('ui.repeat.onTheLabel')} onChange={(e) => setWeekday(Number(e.target.value))}>
                {[1, 2, 3, 4, 5, 6, 7].map((d) => <option key={d} value={d}>{weekdayName(d)}</option>)}
              </select>
            </label>
          </div>
        )}
        {error && <p className="field-error" role="alert">{error}</p>}
        <div className="confirm-actions">
          <button type="button" className="btn btn-ghost" onClick={onClose}>{tr('ui.repeat.cancel')}</button>
          <button type="submit" className="btn btn-primary">{tr('ui.repeat.done')}</button>
        </div>
      </form>
    </Dialog>
  );
}

// The Repeat pill's state: the choice, the Starts date and time in `zone`, the rule they make, and
// the first run. A preset takes its weekday or day of the month from the Starts date.
export function useRepeat(zone: string, initial?: { rule: RecurrenceRule; start: StartFields }) {
  const [choice, setChoice] = useState<RepeatChoice | null>(() => {
    if (!initial) return null;
    const preset = presetOf(initial.rule, initial.start);
    return preset === 'custom' ? { preset, rule: initial.rule } : { preset };
  });
  const [start, setStart] = useState<StartFields>(() => initial?.start ?? defaultStart(Math.floor(Date.now() / 1000), zone));
  const [customOpen, setCustomOpen] = useState(false);
  const rule = useMemo(() => (choice ? ruleWithStart(choice.preset === 'custom' ? choice.rule : ({} as RecurrenceRule), choice.preset, start) : null), [choice, start]);
  const startsAt = atFields(zone, start);
  const first = rule && startsAt != null ? nextOccurrence(rule, zone, startsAt, startsAt - 1) : null;
  const nowSec = Math.floor(Date.now() / 1000);
  const error = rule && (startsAt == null || startsAt < nowSec + 30) ? tr('ui.repeat.pastStart') : null;
  const reset = () => {
    setChoice(null);
    setStart(defaultStart(Math.floor(Date.now() / 1000), zone));
  };
  // Undo of a recurring thread: the choice and start it was set up with.
  const restore = (was: { choice: RepeatChoice | null; start: StartFields }) => {
    setChoice(was.choice);
    setStart(was.start);
  };
  return { choice, setChoice, start, setStart, rule, startsAt, first, error, customOpen, setCustomOpen, reset, restore };
}

export type RepeatState = ReturnType<typeof useRepeat>;

// The pill with its Custom… form.
export function RepeatPill({ repeat }: { repeat: RepeatState }) {
  return (
    <>
      <RepeatMenu start={repeat.start} choice={repeat.choice} rule={repeat.rule} onChoose={repeat.setChoice} onCustom={() => repeat.setCustomOpen(true)} />
      <CustomRepeatDialog open={repeat.customOpen} start={repeat.start} initial={repeat.choice ? repeat.rule : null}
        onClose={() => repeat.setCustomOpen(false)}
        onDone={(rule) => { repeat.setChoice({ preset: 'custom', rule }); repeat.setCustomOpen(false); }} />
    </>
  );
}

// "Starts" date and time, and the muted "Next: Mon 23 Dec, 09:00" line. Native inputs on phones.
export function StartsField({ repeat }: { repeat: RepeatState }) {
  const phone = useMediaQuery(PHONE_QUERY);
  const { start, setStart } = repeat;
  return (
    <div className="repeat-starts">
      <span className="composer-tag" id="repeat-starts-label">{tr('ui.repeat.starts')}</span>
      {phone ? (
        <input className="input" type="date" value={start.date} aria-label={tr('ui.repeat.startsDate')} onChange={(e) => e.target.value && setStart({ ...start, date: e.target.value })} />
      ) : (
        <span className="repeat-starts-date" aria-label={tr('ui.repeat.startsDate')}><DateInput value={start.date} onChange={(v) => v && setStart({ ...start, date: v })} /></span>
      )}
      <input className="input repeat-starts-time" type="time" value={start.time} aria-label={tr('ui.repeat.startsTime')} onChange={(e) => e.target.value && setStart({ ...start, time: e.target.value })} />
      {repeat.error
        ? <span className="field-error" role="alert">{repeat.error}</span>
        : repeat.first != null && <span className="muted small repeat-next" aria-live="polite">{tr('ui.repeat.next', { time: laterLabel(repeat.first) })}</span>}
    </div>
  );
}