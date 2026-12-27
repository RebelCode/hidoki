import { useEffect, useRef, useState } from 'react';
import { t as tr, type MessageKey } from '../i18n/index.ts';
import { fromLocalFields, toLocalFields } from '../lib/laterTimes.ts';
import { CLOSE_PRESETS, emptyPoll, MAX_OPTION, MAX_OPTIONS, MAX_QUESTION, MIN_OPTIONS, pollChanged, pollErrors, pollValid, presetCloses, type ClosePreset, type PollDraft, type PollErrors } from '../lib/polls.ts';
import { ConfirmDialog } from './ConfirmDialog.tsx';
import { Dialog } from './Dialog.tsx';
import { Icon } from './Icon.tsx';

// "Create poll": the question, the options, one or several answers, when it closes and whether
// votes are named. "Add poll" hands the poll to the composer; sending the post creates it.

const PRESET_LABEL: Record<ClosePreset, MessageKey> = { tomorrow: 'polls.tomorrow', threeDays: 'polls.inThreeDays', week: 'polls.inAWeek', never: 'polls.never' };

const OPTION_ERROR: Record<'required' | 'tooLong' | 'duplicate', MessageKey> = { required: 'polls.optionRequired', tooLong: 'polls.optionTooLong', duplicate: 'polls.optionsDifferent' };

export function PollDialog({ open, initial, summary, onClose, onAdd }: {
  open: boolean;
  initial: PollDraft | null;
  // Threads and comments offer "Add the result to the thread summary"; conversations don't.
  summary: boolean;
  onClose: () => void;
  onAdd: (poll: PollDraft) => void;
}) {
  const [d, setD] = useState<PollDraft>(() => initial ?? emptyPoll());
  const [shown, setShown] = useState(false);
  const [asking, setAsking] = useState(false);
  const opened = useRef(d);
  const optionRefs = useRef<(HTMLInputElement | null)[]>([]);
  const focusNext = useRef<number | null>(null);
  useEffect(() => {
    if (!open) return;
    opened.current = initial ?? emptyPoll();
    setD(opened.current);
    setShown(false);
  }, [open, initial]);
  useEffect(() => {
    if (focusNext.current === null) return;
    optionRefs.current[focusNext.current]?.focus();
    focusNext.current = null;
  });

  const errors: PollErrors = pollErrors(d);
  const set = (patch: Partial<PollDraft>) => setD((x) => ({ ...x, ...patch }));
  const setOption = (i: number, v: string) => setD((x) => ({ ...x, options: x.options.map((o, j) => (j === i ? v : o)) }));
  const addOption = () => {
    if (d.options.length >= MAX_OPTIONS) return;
    focusNext.current = d.options.length;
    set({ options: [...d.options, ''] });
  };
  const removeOption = (i: number) => set({ options: d.options.filter((_, j) => j !== i) });
  const fields = d.closesAt === null ? null : toLocalFields(d.closesAt);
  const preset = CLOSE_PRESETS.find((p) => {
    const at = presetCloses(p);
    return at === null ? d.closesAt === null : d.closesAt !== null && Math.abs(d.closesAt - at) < 60;
  });
  const setDate = (date: string, time: string) => {
    const at = fromLocalFields(date, time);
    if (at !== null) set({ closesAt: at });
  };
  const submit = () => {
    setShown(true);
    if (!pollValid(errors)) {
      const first = errors.question ? 'poll-question' : null;
      if (first) document.getElementById(first)?.focus();
      else optionRefs.current[errors.options.findIndex(Boolean)]?.focus();
      return;
    }
    onAdd({ ...d, question: d.question.trim(), options: d.options.map((o) => o.trim()) });
  };
  // Every way out but "Add poll" throws the changes away, so ask first when there are any.
  const close = () => (pollChanged(opened.current, d) ? setAsking(true) : onClose());
  const show = (e: unknown) => shown && !!e;

  return (
    <>
    <Dialog open={open} onClose={close} title={tr('polls.createPoll')} className="dialog-poll">
      <form className="poll-form" noValidate onSubmit={(e) => { e.preventDefault(); submit(); }}>
        <label className="field">
          <span className="field-label">{tr('polls.question')}</span>
          <input id="poll-question" className="input" value={d.question} maxLength={MAX_QUESTION} placeholder={tr('polls.questionPlaceholder')}
            onChange={(e) => set({ question: e.target.value })} aria-invalid={show(errors.question)} aria-describedby={show(errors.question) ? 'poll-question-err' : undefined} />
          {show(errors.question) && <span className="field-error" id="poll-question-err">{tr(errors.question === 'tooLong' ? 'polls.questionTooLong' : 'polls.questionRequired')}</span>}
        </label>

        <fieldset className="poll-fieldset">
          <legend className="field-label">{tr('polls.options')}</legend>
          <ol className="poll-option-rows">
            {d.options.map((o, i) => {
              const err = errors.options[i];
              const id = `poll-option-${i}`;
              return (
                <li key={i} className="poll-option-row">
                  <input ref={(el) => { optionRefs.current[i] = el; }} id={id} className="input" value={o} maxLength={MAX_OPTION}
                    placeholder={tr('polls.optionN', { n: i + 1 })} aria-label={tr('polls.optionN', { n: i + 1 })}
                    aria-invalid={show(err)} aria-describedby={show(err) ? id + '-err' : undefined}
                    onChange={(e) => setOption(i, e.target.value)}
                    onKeyDown={(e) => { if (e.key === 'Enter' && i === d.options.length - 1 && d.options.length < MAX_OPTIONS) { e.preventDefault(); addOption(); } }} />
                  {d.options.length > MIN_OPTIONS && (
                    <button type="button" className="icon-btn" onClick={() => removeOption(i)} aria-label={tr('polls.removeOption')} title={tr('polls.removeOption')}>
                      <Icon name="close" />
                    </button>
                  )}
                  {show(err) && <span className="field-error" id={id + '-err'}>{tr(OPTION_ERROR[err!])}</span>}
                </li>
              );
            })}
          </ol>
          {d.options.length < MAX_OPTIONS && (
            <button type="button" className="btn btn-ghost poll-add-option" onClick={addOption}>
              <Icon name="plus" /> {tr('polls.addOption')}
            </button>
          )}
        </fieldset>

        <fieldset className="poll-fieldset">
          <legend className="field-label">{tr('polls.answers')}</legend>
          <div className="seg poll-seg" role="radiogroup" aria-label={tr('polls.answers')}>
            {([false, true] as const).map((m) => (
              <button key={String(m)} type="button" role="radio" aria-checked={d.multiple === m} className={'seg-item' + (d.multiple === m ? ' is-active' : '')} onClick={() => set({ multiple: m })}>
                {tr(m ? 'polls.several' : 'polls.oneChoice')}
              </button>
            ))}
          </div>
        </fieldset>

        <fieldset className="poll-fieldset">
          <legend className="field-label">{tr('polls.closes')}</legend>
          <div className="seg poll-seg poll-presets" role="radiogroup" aria-label={tr('polls.closes')}>
            {CLOSE_PRESETS.map((p) => (
              <button key={p} type="button" role="radio" aria-checked={preset === p} className={'seg-item' + (preset === p ? ' is-active' : '')} onClick={() => set({ closesAt: presetCloses(p) })}>
                {tr(PRESET_LABEL[p])}
              </button>
            ))}
          </div>
          {fields && (
            <div className="poll-when">
              <label className="field">
                <span className="field-label">{tr('ui.sendLater.date')}</span>
                <input className="input" type="date" value={fields.date} onChange={(e) => setDate(e.target.value, fields.time)} />
              </label>
              <label className="field">
                <span className="field-label">{tr('ui.sendLater.time')}</span>
                <input className="input" type="time" value={fields.time} onChange={(e) => setDate(fields.date, e.target.value)} />
              </label>
            </div>
          )}
          {show(errors.closes) && <span className="field-error" role="alert">{tr('polls.closesTooSoon')}</span>}
        </fieldset>

        <fieldset className="poll-fieldset">
          <legend className="field-label">{tr('polls.votes')}</legend>
          <div className="seg poll-seg" role="radiogroup" aria-label={tr('polls.votes')}>
            {([false, true] as const).map((a) => (
              <button key={String(a)} type="button" role="radio" aria-checked={d.anonymous === a} className={'seg-item' + (d.anonymous === a ? ' is-active' : '')} onClick={() => set({ anonymous: a })}>
                {tr(a ? 'polls.anonymous' : 'polls.shownWithNames')}
              </button>
            ))}
          </div>
          {d.anonymous && <p className="muted small poll-help">{tr('polls.anonymousHelp')}</p>}
        </fieldset>

        {summary && (
          <label className="check poll-summary">
            <input type="checkbox" checked={d.addToSummary} onChange={(e) => set({ addToSummary: e.target.checked })} />
            <span>{tr('polls.addToSummary')}</span>
          </label>
        )}

        <div className="poll-form-actions">
          <button type="button" className="btn btn-ghost" onClick={close}>{tr('polls.cancel')}</button>
          <button type="submit" className="btn btn-primary">{tr('polls.addPoll')}</button>
        </div>
      </form>
    </Dialog>
    <ConfirmDialog open={open && asking} onClose={() => setAsking(false)} onConfirm={onClose} title={tr('ui.composer.discardThisDraft')}
      description={tr('ui.composer.thisActionCannotBe')} confirmLabel={tr('ui.composer.discard')} />
    </>
  );
}
