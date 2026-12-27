import { useEffect, useMemo, useState, type KeyboardEvent } from 'react';
import { ApiError } from '../api/client.ts';
import type { FollowUp, Id, WorkspaceUser } from '../api/types.ts';
import { t } from '../i18n/index.ts';
import { alreadyAssigned, assignable, defaultAssignee, NOTE_MAX } from '../lib/followUps.ts';
import { dueOptions, localDay, type DueId } from '../lib/laterTimes.ts';
import { errorMessage } from '../store/actions.ts';
import { createFollowUp, updateFollowUp } from '../store/followUps.ts';
import { useStore } from '../store/store.ts';
import { DateInput } from './DateInput.tsx';
import { Dialog } from './Dialog.tsx';
import { setFollowUpOpener, type FollowUpRequest } from './followUpBus.ts';
import { SuggestionList, type Suggestion } from './QuickActions.tsx';

// "Create follow-up": who (a person who can see the post), when (an optional due day) and what (an
// optional note). The same dialog changes the due day or the assignee of one that exists. On phones
// it's a bottom sheet.

type DueChoice = DueId | 'pick' | 'none';

export function FollowUpDialogHost() {
  const [req, setReq] = useState<FollowUpRequest | null>(null);
  useEffect(() => setFollowUpOpener(setReq), []);
  if (!req) return null;
  return <FollowUpDialog key={JSON.stringify(req.mode === 'create' ? [req.target, req.id, req.prefill?.note] : [req.mode, req.followUp.id])} req={req} onClose={() => setReq(null)} />;
}

function PersonPicker({ people, value, onChange, meId }: { people: WorkspaceUser[]; value: Id | null; onChange: (id: Id | null) => void; meId?: Id }) {
  const users = useStore((s) => s.users);
  const [query, setQuery] = useState(value != null ? users[value]?.name ?? '' : '');
  const [open, setOpen] = useState(false);
  const [index, setIndex] = useState(0);
  const q = query.trim().toLowerCase();
  const chosen = value != null ? users[value]?.name ?? '' : '';
  const shown = useMemo(() => people
    .filter((u) => !q || q === chosen.toLowerCase() || u.name.toLowerCase().split(/\s+/).some((w) => w.startsWith(q)) || u.name.toLowerCase().startsWith(q))
    .slice(0, 8), [people, q, chosen]);
  const items: Suggestion[] = shown.map((u) => ({ key: 'u' + u.id, kind: 'user', id: u.id, name: u.name, hint: u.id === meId ? t('followUps.you') : undefined }));
  const pick = (s: Suggestion) => {
    if (s.kind !== 'user') return;
    onChange(s.id);
    setQuery(s.name);
    setOpen(false);
  };
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (!open && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) return setOpen(true);
    if (!open) return;
    if (e.key === 'ArrowDown') (e.preventDefault(), setIndex((i) => Math.min(i + 1, items.length - 1)));
    else if (e.key === 'ArrowUp') (e.preventDefault(), setIndex((i) => Math.max(i - 1, 0)));
    else if (e.key === 'Enter' && items[index]) (e.preventDefault(), pick(items[index]!));
    else if (e.key === 'Escape') (e.preventDefault(), e.stopPropagation(), setOpen(false));
  };
  return (
    <div className="followup-picker">
      <input
        className="input"
        role="combobox"
        aria-expanded={open}
        aria-controls="mention-list"
        aria-autocomplete="list"
        value={query}
        placeholder={t('followUps.searchPeople')}
        autoComplete="off"
        onClick={() => setOpen(true)}
        onBlur={() => setTimeout(() => setOpen(false), 120)}
        onChange={(e) => {
          setQuery(e.target.value);
          setIndex(0);
          setOpen(true);
          if (value != null) onChange(null);
        }}
        onKeyDown={onKey}
      />
      {open && items.length > 0 && (
        <SuggestionList items={items} index={index} label={t('followUps.assignTo')} heading={t('followUps.people')} onPick={pick} onHover={setIndex} />
      )}
    </div>
  );
}

function DueField({ value, onChange, picked, onPick }: { value: DueChoice; onChange: (v: DueChoice) => void; picked: string | undefined; onPick: (d: string | undefined) => void }) {
  const options = dueOptions(Date.now() / 1000);
  return (
    <>
      <select className="input" value={value} onChange={(e) => onChange(e.target.value as DueChoice)}>
        {options.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
        <option value="pick">{t('later.due.pick')}</option>
        <option value="none">{t('later.due.none')}</option>
      </select>
      {value === 'pick' && <DateInput value={picked} onChange={onPick} min={localDay(Date.now() / 1000)} />}
    </>
  );
}

const dayFor = (choice: DueChoice, picked: string | undefined): string | null | undefined => {
  if (choice === 'none') return null;
  if (choice === 'pick') return picked;
  return dueOptions(Date.now() / 1000).find((o) => o.id === choice)?.day ?? null;
};

function FollowUpDialog({ req, onClose }: { req: FollowUpRequest; onClose: () => void }) {
  const meId = useStore((s) => s.me?.id);
  const users = useStore((s) => s.users);
  const channels = useStore((s) => s.channels);
  const conversations = useStore((s) => s.conversations);
  const threads = useStore((s) => s.threads);
  const existing: FollowUp | null = req.mode === 'create' ? null : req.followUp;
  const place = req.mode === 'create'
    ? { channelId: req.channelId, conversationId: req.conversationId }
    : { channelId: existing!.threadId != null ? threads[existing!.threadId]?.channelId : undefined, conversationId: existing!.conversationId ?? undefined };
  const people = useMemo(() => assignable({
    users,
    channel: place.channelId != null ? channels[place.channelId] ?? null : null,
    conversation: place.conversationId != null ? conversations[place.conversationId] ?? null : null,
  }), [users, channels, conversations, place.channelId, place.conversationId]);
  const prefill = req.mode === 'create' ? req.prefill : undefined;
  // A suggestion with nobody named starts with nobody picked, so the person chooses.
  const [assignee, setAssignee] = useState<Id | null>(() => (req.mode !== 'create' ? req.followUp.assigneeId
    : prefill ? (prefill.assigneeId != null && people.some((u) => u.id === prefill.assigneeId) ? prefill.assigneeId : null)
      : defaultAssignee(req.author, meId, people)));
  const startDue = existing?.dueOn ?? prefill?.dueOn ?? null;
  const [due, setDue] = useState<DueChoice>(() => (startDue ? 'pick' : 'none'));
  const [picked, setPicked] = useState<string | undefined>(startDue ?? undefined);
  const [note, setNote] = useState(prefill?.note ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Another open follow-up for the same person on a reassigned post is refused by the server (409).
  const taken = req.mode === 'create' ? alreadyAssigned(req.existing ?? [], assignee, users, meId) : null;
  const dueDay = dayFor(due, picked);
  const showWho = req.mode !== 'due';
  const showDue = req.mode !== 'reassign';
  const ready = !busy && !taken && (!showWho || assignee != null) && (!showDue || dueDay !== undefined)
    && !(req.mode === 'reassign' && assignee === existing!.assigneeId);
  const title = req.mode === 'create' ? t('followUps.createTitle') : req.mode === 'due' ? t('followUps.changeDueTitle') : t('followUps.reassignTitle');

  const submit = async () => {
    if (!ready) return;
    setBusy(true);
    setError(null);
    try {
      if (req.mode === 'create') {
        const name = assignee === meId ? t('followUps.yourself') : users[assignee!]?.name ?? '';
        const f = await createFollowUp({
          targetType: req.target, targetId: req.id, assigneeId: assignee!, dueOn: dueDay ?? null, ...(note.trim() ? { note: note.trim() } : {}),
          ...(req.source ? { source: req.source } : {}),
        }, name, { toast: !req.onCreated });
        req.onCreated?.(f);
      } else {
        const done = await updateFollowUp(existing!, req.mode === 'due' ? { dueOn: dueDay ?? null } : { assigneeId: assignee! });
        if (!done) return setBusy(false);
      }
      onClose();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : errorMessage(e));
      setBusy(false);
    }
  };

  return (
    <Dialog open onClose={onClose} title={title} className="dialog-followup">
      <form className="thread-dialog-body followup-form" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        {showWho && (
          <div className="field">
            <span className="field-label" id="followup-who">{t('followUps.assignTo')}</span>
            <PersonPicker people={people} value={assignee} onChange={(id) => { setAssignee(id); setError(null); }} meId={meId} />
            {taken && <p className="field-error" role="status">{taken}</p>}
          </div>
        )}
        {showDue && (
          <label className="field">
            <span className="field-label">{t('followUps.dueLabel')}</span>
            <DueField value={due} onChange={(v) => { setDue(v); setError(null); }} picked={picked} onPick={setPicked} />
          </label>
        )}
        {req.mode === 'create' && (
          <label className="field">
            <span className="field-label">{t('followUps.noteLabel')}</span>
            <input className="input" value={note} maxLength={NOTE_MAX} placeholder={t('followUps.notePlaceholder')} onChange={(e) => setNote(e.target.value)} />
          </label>
        )}
        {error && <p className="field-error" role="alert">{error}</p>}
        <div className="confirm-actions">
          <button type="button" className="btn" onClick={onClose}>{t('followUps.cancel')}</button>
          <button type="submit" className="btn btn-primary" disabled={!ready}>{req.mode === 'create' ? t('followUps.create') : t('followUps.save')}</button>
        </div>
      </form>
    </Dialog>
  );
}
