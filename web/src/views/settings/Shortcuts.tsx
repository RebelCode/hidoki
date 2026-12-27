import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useSearchParams } from 'react-router';
import { api } from '../../api/client.ts';
import type { Channel, Id } from '../../api/types.ts';
import { ALL_HOTKEYS, isMac, SEQUENCE_TIMEOUT_MS } from '../../lib/hotkeys.ts';
import {
  canonicalKeys, chordFromEvent, describeShortcut, findClash, loadShortcuts, setShortcuts, shortcutsApi, takeRoutineDraft, useShortcuts,
  type PlaceKind, type RoutineStep, type Shortcut, type ShortcutInput,
} from '../../lib/shortcuts.ts';
import { errorMessage, toast } from '../../store/actions.ts';
import { butlerOn } from '../../lib/ai.ts';
import { useStore } from '../../store/store.ts';
import { Icon } from '../../ui/Icon.tsx';
import { conversationTitle } from '../ConversationDialogs.tsx';
import { Keys } from '../ShortcutsDialog.tsx';
import { ConfirmDialog, Section } from './common.tsx';
import { t } from '../../i18n/index.ts';

const ACTIONS = ALL_HOTKEYS.filter((d) => !d.local && d.id !== 'palette');
const PLACES: { value: PlaceKind; label: string }[] = [
  { value: 'channel', get label() { return t('settings.shortcuts.aChannel'); } }, { value: 'conversation', get label() { return t('settings.shortcuts.aConversation'); } }, { value: 'inbox', get label() { return t('settings.shortcuts.inbox'); } },
  { value: 'done', get label() { return t('settings.shortcuts.done'); } }, { value: 'mentions', get label() { return t('settings.shortcuts.mentions'); } }, { value: 'saved', get label() { return t('settings.shortcuts.saved'); } },
  { value: 'messages', get label() { return t('settings.shortcuts.messages'); } }, { value: 'search', get label() { return t('settings.shortcuts.aSearch'); } },
];

// Press keys to record them: up to three presses in a row make a sequence, as in "g then i".
export function KeyRecorder({ value, onChange, id }: { value: string; onChange: (keys: string) => void; id?: string }) {
  const [recording, setRecording] = useState(false);
  const last = useRef(0);
  // The sequence so far, read synchronously: two presses can land before a re-render.
  const current = useRef(value);
  current.current = value;
  const mac = isMac();
  return (
    <div className="key-recorder">
      <button
        id={id}
        type="button"
        className={'key-recorder-box' + (recording ? ' is-recording' : '')}
        aria-label={recording ? t('settings.shortcuts.recordingPressTheKeys') : value ? t('settings.shortcuts.changeTheKeys') : t('settings.shortcuts.recordKeys')}
        onClick={() => { setRecording(true); last.current = 0; }}
        onBlur={() => setRecording(false)}
        onKeyDown={(e) => {
          if (!recording) return;
          if (e.key === 'Escape' && !value) return setRecording(false);
          if (e.key === 'Tab') return setRecording(false);
          const chord = chordFromEvent(e, mac);
          e.preventDefault();
          e.stopPropagation();
          if (!chord) return;
          const now = Date.now();
          const seq = current.current && now - last.current < SEQUENCE_TIMEOUT_MS ? current.current.split(' ') : [];
          last.current = now;
          current.current = [...seq, chord].slice(-3).join(' ');
          onChange(current.current);
        }}
      >
        {value ? <Keys keys={value} /> : <span className="muted">{recording ? t('settings.shortcuts.pressKeys') : t('settings.shortcuts.clickThenPressKeys')}</span>}
      </button>
      {value && <button type="button" className="btn btn-ghost btn-s" onClick={() => onChange('')}>{t('settings.shortcuts.clear')}</button>}
    </div>
  );
}

type Draft = { keys: string; label: string; kind: Shortcut['kind']; action: string; place: PlaceKind; placeId: string; query: string; steps: RoutineStep[] };
const emptyDraft = (): Draft => ({ keys: '', label: '', kind: 'place', action: ACTIONS[0]!.id, place: 'channel', placeId: '', query: '', steps: [] });
const draftOf = (s: Shortcut): Draft => ({
  ...emptyDraft(), keys: s.keys, label: s.label, kind: s.kind,
  ...(s.kind === 'action' ? { action: s.target.action } : s.kind === 'place' ? { place: s.target.place, placeId: s.target.id ? String(s.target.id) : '', query: s.target.query ?? '' } : { steps: s.target.steps }),
});

function inputOf(d: Draft): ShortcutInput {
  const base = { keys: canonicalKeys(d.keys), label: d.label.trim() };
  if (d.kind === 'action') return { ...base, kind: 'action', target: { action: d.action } };
  if (d.kind === 'routine') return { ...base, kind: 'routine', target: { steps: d.steps } };
  const needsId = d.place === 'channel' || d.place === 'conversation';
  return { ...base, kind: 'place', target: { place: d.place, ...(needsId ? { id: Number(d.placeId) } : {}), ...(d.place === 'search' ? { query: d.query.trim() } : {}) } };
}

export function ShortcutsSettings() {
  const workspaces = useStore((s) => s.workspaces);
  const current = useStore((s) => s.wsId) ?? workspaces[0]?.id;
  const butler = useStore(butlerOn);
  const [ws, setWs] = useState<Id | undefined>(current);
  const [params, setParams] = useSearchParams();
  const { ws: loadedWs, items } = useShortcuts();
  const [status, setStatus] = useState<'loading' | 'ready'>('loading');
  const [channels, setChannels] = useState<Channel[]>([]);
  const users = useStore((s) => s.users);
  const meId = useStore((s) => s.me?.id);
  const conversations = useStore((s) => s.conversations);
  const [editing, setEditing] = useState<Shortcut | 'new' | null>(null);
  const [draft, setDraft] = useState<Draft>(emptyDraft);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [removing, setRemoving] = useState<Shortcut | null>(null);
  const mac = isMac();

  useEffect(() => {
    if (ws === undefined) return;
    setStatus('loading');
    void loadShortcuts(ws).then(() => setStatus('ready'));
    api.channels(ws).then(setChannels, () => setChannels([]));
  }, [ws]);

  // A routine handed over from the butler opens the form with its steps.
  useEffect(() => {
    if (params.get('new') !== 'routine') return;
    const handed = takeRoutineDraft();
    setParams({}, { replace: true });
    if (!handed) return;
    setWs(handed.ws);
    setEditing('new');
    setDraft({ ...emptyDraft(), kind: 'routine', steps: handed.steps, label: handed.label });
  }, [params, setParams]);

  const shown = loadedWs === ws ? items : [];
  const convs = useMemo(() => Object.values(conversations).filter((c) => c.workspaceId === ws && !c.archived), [conversations, ws]);
  const names = {
    channel: (id: Id) => channels.find((c) => c.id === id)?.name,
    conversation: (id: Id) => { const c = conversations[id]; return c ? conversationTitle(c, users, meId) : undefined; },
  };
  const clash = draft.keys ? findClash(draft.keys, shown, { mac, exceptId: editing && editing !== 'new' ? editing.id : undefined, describe: (s) => s.label || describeShortcut(s, names) }) : null;
  const needsId = draft.kind === 'place' && (draft.place === 'channel' || draft.place === 'conversation');
  const ready = !!draft.keys && !clash && (!needsId || !!draft.placeId) && !(draft.kind === 'place' && draft.place === 'search' && !draft.query.trim());

  const open = (s: Shortcut | 'new') => {
    setEditing(s);
    setDraft(s === 'new' ? emptyDraft() : draftOf(s));
    setError('');
  };
  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (!ready || ws === undefined || !editing) return;
    setBusy(true);
    setError('');
    try {
      const input = inputOf(draft);
      const saved = editing === 'new' ? await shortcutsApi.create(ws, input) : await shortcutsApi.update(editing.id, input);
      setShortcuts(ws, [...shown.filter((s) => s.id !== saved.id), saved]);
      setEditing(null);
      toast({ message: t('settings.shortcuts.shortcutSaved') });
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  const remove = async (s: Shortcut) => {
    await shortcutsApi.remove(s.id);
    if (ws !== undefined) setShortcuts(ws, shown.filter((x) => x.id !== s.id));
  };

  const set = (patch: Partial<Draft>) => setDraft((d) => ({ ...d, ...patch }));

  return (
    <Section
      title={t('settings.shortcuts.keyboardShortcuts')}
      description={t('settings.shortcuts.yourOwnKeysFor')}
      action={!editing && <button type="button" className="btn btn-primary btn-s" onClick={() => open('new')}><Icon name="plus" /> {t('settings.shortcuts.addShortcut')}</button>}
    >
      {workspaces.length > 1 && (
        <label className="field field-inline">
          <span className="field-label">{t('settings.shortcuts.workspace')}</span>
          <select className="input" value={ws} onChange={(e) => { setWs(Number(e.target.value)); setEditing(null); }}>
            {workspaces.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
          </select>
        </label>
      )}
      {editing && (
        <form className="shortcut-form" onSubmit={save}>
          <div className="field">
            <label className="field-label" htmlFor="shortcut-keys">{t('settings.shortcuts.keys')}</label>
            <KeyRecorder id="shortcut-keys" value={draft.keys} onChange={(keys) => set({ keys })} />
            {clash ? <span className="field-error" role="alert">{t('settings.shortcuts.alreadyUsedBy', { label: clash.label, keys: clash.keys })}</span> : <span className="field-hint">{t('settings.shortcuts.aSingleKeyWith')} {mac ? '⌘' : t('settings.shortcuts.ctrl')}{t('settings.shortcuts.orUpToThree')}</span>}
          </div>
          <label className="field">
            <span className="field-label">{t('settings.shortcuts.whatItDoes')}</span>
            <select className="input" value={draft.kind} onChange={(e) => set({ kind: e.target.value as Draft['kind'] })} disabled={draft.kind === 'routine'}>
              <option value="place">{t('settings.shortcuts.openAPlace')}</option>
              <option value="action">{t('settings.shortcuts.runABuiltIn')}</option>
              {draft.kind === 'routine' && <option value="routine">{t('settings.shortcuts.runAButlerRoutine')}</option>}
            </select>
          </label>
          {draft.kind === 'action' && (
            <label className="field">
              <span className="field-label">{t('settings.shortcuts.action')}</span>
              <select className="input" value={draft.action} onChange={(e) => set({ action: e.target.value })}>
                {ACTIONS.filter((a) => a.id !== 'butler' || butler || draft.action === 'butler').map((a) => <option key={a.id} value={a.id}>{a.label}</option>)}
              </select>
            </label>
          )}
          {draft.kind === 'place' && (
            <div className="row row-wrap">
              <label className="field">
                <span className="field-label">{t('settings.shortcuts.place')}</span>
                <select className="input" value={draft.place} onChange={(e) => set({ place: e.target.value as PlaceKind, placeId: '' })}>
                  {PLACES.map((p) => <option key={p.value} value={p.value}>{p.label}</option>)}
                </select>
              </label>
              {draft.place === 'channel' && (
                <label className="field field-grow">
                  <span className="field-label">{t('settings.shortcuts.channel')}</span>
                  <select className="input" value={draft.placeId} onChange={(e) => set({ placeId: e.target.value })} required>
                    <option value="">{t('settings.shortcuts.chooseAChannel')}</option>
                    {channels.filter((c) => !c.archived).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                  </select>
                </label>
              )}
              {draft.place === 'conversation' && (
                <label className="field field-grow">
                  <span className="field-label">{t('settings.shortcuts.conversation')}</span>
                  <select className="input" value={draft.placeId} onChange={(e) => set({ placeId: e.target.value })} required>
                    <option value="">{convs.length ? t('settings.shortcuts.chooseAConversation') : t('settings.shortcuts.openMessagesFirstTo')}</option>
                    {convs.map((c) => <option key={c.id} value={c.id}>{conversationTitle(c, users, meId)}</option>)}
                  </select>
                </label>
              )}
              {draft.place === 'search' && (
                <label className="field field-grow">
                  <span className="field-label">{t('settings.shortcuts.searchFor')}</span>
                  <input className="input" value={draft.query} maxLength={200} onChange={(e) => set({ query: e.target.value })} required />
                </label>
              )}
            </div>
          )}
          {draft.kind === 'routine' && (
            <div className="field">
              <span className="field-label">{t('settings.shortcuts.stepsReplayedAsThey')}</span>
              <ol className="shortcut-steps">{draft.steps.map((s, i) => <li key={i}>{s.description}</li>)}</ol>
            </div>
          )}
          <label className="field">
            <span className="field-label">{t('settings.shortcuts.nameOptional')}</span>
            <input className="input" value={draft.label} maxLength={80} onChange={(e) => set({ label: e.target.value })} placeholder={(needsId && !draft.placeId) || (draft.kind === 'place' && draft.place === 'search' && !draft.query.trim()) ? t('settings.shortcuts.shownInTheShortcuts') : describeShortcut(inputOf(draft), names)} />
          </label>
          {error && <p className="field-error" role="alert">{error}</p>}
          <div className="row">
            <button type="submit" className="btn btn-primary" disabled={busy || !ready}>{busy ? t('settings.shortcuts.saving') : t('settings.shortcuts.saveShortcut')}</button>
            <button type="button" className="btn" onClick={() => setEditing(null)}>{t('settings.shortcuts.cancel')}</button>
          </div>
        </form>
      )}
      {status === 'loading' && !shown.length ? (
        <p className="muted" role="status">{t('settings.shortcuts.loadingYourShortcuts')}</p>
      ) : !shown.length && !editing ? (
        <p className="muted">{butler ? t('settings.shortcuts.noShortcutsYetAdd') : t('settings.shortcuts.noShortcutsYet')}</p>
      ) : (
        <ul className="shortcut-list">
          {shown.map((s) => (
            <li key={s.id} className="shortcut-row">
              <Keys keys={s.keys} />
              <span className="shortcut-what">
                <span className="shortcut-name">{s.label || describeShortcut(s, names)}</span>
                {s.label && <span className="muted small">{describeShortcut(s, names)}</span>}
                {s.kind === 'routine' && (
                  <ol className="shortcut-steps muted small" aria-label={t('settings.shortcuts.whatItRuns')}>
                    {s.target.steps.map((step, i) => <li key={i}>{step.description}</li>)}
                  </ol>
                )}
              </span>
              <span className="row">
                <button type="button" className="btn btn-ghost btn-s" onClick={() => open(s)} aria-label={t('settings.shortcuts.edit2', { value: s.label || s.keys })}>{t('settings.shortcuts.edit')}</button>
                <button type="button" className="icon-btn" onClick={() => setRemoving(s)} aria-label={t('settings.shortcuts.delete', { value: s.label || s.keys })}><Icon name="trash" /></button>
              </span>
            </li>
          ))}
        </ul>
      )}
      <ConfirmDialog open={!!removing} title={t('settings.shortcuts.deleteThisShortcut')} confirmLabel={t('settings.shortcuts.delete2')} danger onConfirm={async () => { await remove(removing!); setRemoving(null); }} onClose={() => setRemoving(null)}>
        <p>{removing && (removing.label || describeShortcut(removing, names))} {t('settings.shortcuts.wonTHaveA')}</p>
      </ConfirmDialog>
    </Section>
  );
}
