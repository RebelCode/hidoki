import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import type { Id } from '../api/types.ts';
import { butlerApi, type ButlerMessage, type ButlerPlan, type ButlerReply } from '../lib/butler.ts';
import { stashRoutineDraft, type StepResult } from '../lib/shortcuts.ts';
import { errorMessage, openThreadId, refreshUnread } from '../store/actions.ts';
import { Icon } from '../ui/Icon.tsx';
import { t as tr } from '../i18n/index.ts';

type Turn =
  | { kind: 'user'; text: string }
  | { kind: 'reply'; reply: ButlerReply; results?: StepResult[]; undone?: boolean; dismissed?: boolean }
  | { kind: 'error'; text: string };

const SLOW_AFTER_S = 6;

function Steps({ steps }: { steps: { description: string; ok?: boolean; error?: { message: string } }[] }) {
  return (
    <ol className="butler-steps">
      {steps.map((s, i) => (
        <li key={i} className={s.ok === false ? 'is-failed' : s.ok ? 'is-done' : ''}>
          {s.ok !== undefined && <Icon name={s.ok ? 'check' : 'close'} label={s.ok ? tr('butlerPanel.done') : tr('butlerPanel.failed')} />}
          <span>{s.description}{s.ok === false && s.error ? <span className="butler-step-error"> {s.error.message}</span> : null}</span>
        </li>
      ))}
    </ol>
  );
}

function Working() {
  const [s, setS] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setS((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, []);
  return (
    <div className="butler-working" role="status">
      <span className="butler-spinner" aria-hidden="true" />
      <span>{tr('butlerPanel.working')}{s >= 2 ? tr('butlerPanel.s', { s }) : ''}</span>
      {s >= SLOW_AFTER_S && <span className="muted"> {tr('butlerPanel.aModelRunningOn')}</span>}
    </div>
  );
}

export function ButlerPanel({ ws, first, onClose }: { ws: Id; first: string; onClose: () => void }) {
  const navigate = useNavigate();
  const [turns, setTurns] = useState<Turn[]>([]);
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState('');
  const input = useRef<HTMLTextAreaElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const started = useRef(false);
  // The thread open when the butler was called, so "this thread" means that one.
  const thread = useRef(openThreadId());

  // The conversation the model sees: what the person asked and what it answered. Plans and results stay here.
  const history = (list: Turn[]): ButlerMessage[] =>
    list.flatMap((t): ButlerMessage[] => (t.kind === 'user' ? [{ role: 'user', content: t.text }] : t.kind === 'reply' && t.reply.reply ? [{ role: 'assistant', content: t.reply.reply }] : []));

  const ask = async (text: string) => {
    const q = text.trim();
    if (!q || busy) return;
    const next: Turn[] = [...turns.map((t) => (t.kind === 'reply' && t.reply.plan && !t.results ? { ...t, dismissed: true } : t)), { kind: 'user', text: q }];
    setTurns(next);
    setDraft('');
    setBusy(true);
    try {
      const reply = await butlerApi.ask(ws, history(next), thread.current);
      setTurns((cur) => [...cur, { kind: 'reply', reply }]);
      if (reply.executed.length) void refreshUnread();
    } catch (e) {
      setTurns((cur) => [...cur, { kind: 'error', text: errorMessage(e) }]);
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    if (first.trim()) void ask(first);
    else input.current?.focus();
  });

  const last = turns.at(-1);
  const pending = last?.kind === 'reply' && last.reply.plan && !last.results && !last.dismissed ? last : null;
  useEffect(() => {
    if (pending) confirmRef.current?.focus();
    else if (!busy) input.current?.focus();
  }, [pending, busy]);

  const runPlan = async (i: number, plan: ButlerPlan, mark: (t: Extract<Turn, { kind: 'reply' }>, results: StepResult[]) => Extract<Turn, { kind: 'reply' }>) => {
    setBusy(true);
    try {
      const results = await butlerApi.execute(ws, plan);
      setTurns((cur) => cur.map((t, j) => (j === i && t.kind === 'reply' ? mark(t, results) : t)));
      void refreshUnread();
    } catch (e) {
      setTurns((cur) => [...cur, { kind: 'error', text: errorMessage(e) }]);
    } finally {
      setBusy(false);
    }
  };

  const saveAsShortcut = (steps: ButlerPlan['steps'], label: string) => {
    stashRoutineDraft(ws, steps, label);
    onClose();
    navigate('/settings/shortcuts?new=routine');
  };

  return (
    <div className="butler">
      <div className="butler-log" aria-live="polite">
        {!turns.length && !busy && <p className="muted butler-hint">{tr('butlerPanel.askForChangesTo')}</p>}
        {turns.map((t, i) => {
          if (t.kind === 'user') return <p key={i} className="butler-user">{t.text}</p>;
          if (t.kind === 'error') return <p key={i} className="butler-error" role="alert">{t.text}</p>;
          const { reply } = t;
          const ran = reply.executed;
          return (
            <div key={i} className="butler-reply">
              {reply.reply && <p className="butler-text">{reply.reply}</p>}
              {ran.length > 0 && (
                <div className="butler-card">
                  <Steps steps={ran} />
                  <div className="butler-actions">
                    {reply.undo && !t.undone && ran.every((s) => s.ok) && (
                      <button type="button" className="btn btn-s" disabled={busy} onClick={() => void runPlan(i, reply.undo!, (x) => ({ ...x, undone: true }))}><Icon name="undo" /> {tr('butlerPanel.undo')}</button>
                    )}
                    {t.undone && <span className="muted">{tr('butlerPanel.undone')}</span>}
                  </div>
                </div>
              )}
              {reply.plan && (
                <div className="butler-card">
                  <p className="butler-card-title">{t.results ? tr('butlerPanel.ran') : t.dismissed ? tr('butlerPanel.notRun') : reply.plan.steps.length === 1 ? tr('butlerPanel.oneChangeWillRun') : tr('butlerPanel.changesWillRun', { count: reply.plan.steps.length })}</p>
                  <Steps steps={t.results ?? reply.plan.steps} />
                  <div className="butler-actions">
                    {t === pending && (
                      <>
                        <button ref={confirmRef} type="button" className="btn btn-primary btn-s" disabled={busy} onClick={() => void runPlan(i, reply.plan!, (x, results) => ({ ...x, results }))}>
                          {reply.plan.steps.length === 1 ? tr('butlerPanel.runIt') : tr('butlerPanel.runAll', { count: reply.plan.steps.length })}
                        </button>
                        <button type="button" className="btn btn-s" disabled={busy} onClick={() => setTurns((cur) => cur.map((x, j) => (j === i && x.kind === 'reply' ? { ...x, dismissed: true } : x)))}>{tr('butlerPanel.cancel')}</button>
                      </>
                    )}
                    {!t.dismissed && (
                      <button type="button" className="btn btn-ghost btn-s" onClick={() => saveAsShortcut(reply.plan!.steps, turns.slice(0, i).reverse().find((x) => x.kind === 'user')?.text.slice(0, 80) ?? '')}>
                        {tr('butlerPanel.saveAsShortcut')}
                      </button>
                    )}
                  </div>
                </div>
              )}
            </div>
          );
        })}
        {busy && <Working />}
      </div>
      <form className="butler-ask" onSubmit={(e) => { e.preventDefault(); void ask(draft); }}>
        <textarea
          ref={input}
          className="input"
          rows={1}
          value={draft}
          placeholder={turns.length ? tr('butlerPanel.replyOrAskFor') : tr('butlerPanel.askTheButlerE')}
          aria-label={tr('butlerPanel.askTheButler')}
          maxLength={4000}
          disabled={busy}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void ask(draft);
            }
          }}
        />
        <button type="submit" className="btn btn-primary" disabled={busy || !draft.trim()}>{tr('butlerPanel.ask')}</button>
      </form>
    </div>
  );
}
