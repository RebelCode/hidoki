import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import type { Id, PostInput, ThreadTemplate } from '../api/types.ts';
import { createThread } from '../store/actions.ts';
import { createRecurring, createTemplate, loadTemplates } from '../store/recurring.ts';
import { useStore } from '../store/store.ts';
import { hasDraft, replaceDraft, restoreDraft, restoredFrom } from '../lib/composerBus.ts';
import { draftStorageKey } from '../lib/drafts.ts';
import { deviceZone } from '../lib/laterTimes.ts';
import { initialNotifyForChannel, notifyFromPayload, type NotifyState } from '../lib/notify.ts';
import { fillDate } from '../lib/recurrence.ts';
import { Composer } from '../ui/Composer.tsx';
import { ConfirmDialog } from '../ui/ConfirmDialog.tsx';
import { Dialog } from '../ui/Dialog.tsx';
import { ChannelIcon } from '../ui/Icon.tsx';
import { CustomRepeatDialog, RepeatMenu, StartsField, useRepeat } from '../ui/RepeatMenu.tsx';
import { TemplateMenu } from '../ui/TemplateMenu.tsx';
import { SaveTemplateDialog, TemplatesDialog } from './TemplatesDialog.tsx';
import { threadPath } from '../ui/nav.ts';
import { t as tr } from '../i18n/index.ts';
import { scheduleFor, threadRecipients } from './scheduledNote.tsx';
import { useShell } from './shellContext.ts';

const TITLE_MAX = 300;

export function NewThreadDialog({ open, onClose, ws, channelId }: { open: boolean; onClose: () => void; ws: Id; channelId?: Id }) {
  const channels = useStore((s) => s.channels);
  const navigate = useNavigate();
  const { newThread } = useShell();
  const mine = useMemo(() => Object.values(channels).filter((c) => c.isMember && !c.archived).sort((a, b) => a.name.localeCompare(b.name)), [channels]);
  const [target, setTarget] = useState<Id | ''>('');
  const [title, setTitle] = useState(() => localStorage.getItem(draftStorageKey('new-thread-title')) ?? '');
  const [titleError, setTitleError] = useState('');
  const meId = useStore((s) => s.me?.id);
  const targetChannel = target === '' ? undefined : channels[target];
  const initialNotify = useMemo(() => initialNotifyForChannel(targetChannel, meId), [targetChannel, meId]);
  const guest = useStore((s) => (s.me ? s.users[s.me.id]?.role === 'GUEST' : false));
  const templates = useStore((s) => (target === '' ? undefined : s.templates[target]));
  // The template picked, with the text as it was filled in: what's still that text is saved with
  // {date} unreplaced, so a recurring thread or a new template gets the placeholder, not today.
  const [picked, setPicked] = useState<{ template: ThreadTemplate; title: string; content: string } | null>(null);
  const [tplNotify, setTplNotify] = useState<{ n: number; state: NotifyState } | null>(null);
  const [asking, setAsking] = useState<ThreadTemplate | null>(null);
  const [saving, setSaving] = useState(false);
  const [managing, setManaging] = useState(false);
  const payloadRef = useRef<(() => PostInput) | null>(null);
  const zone = deviceZone();
  const repeat = useRepeat(zone);

  useEffect(() => {
    if (open) setTarget(channelId ?? mine.find((c) => c.favorited)?.id ?? mine[0]?.id ?? '');
  }, [open, channelId, mine]);

  useEffect(() => {
    if (title) localStorage.setItem(draftStorageKey('new-thread-title'), title);
    else localStorage.removeItem(draftStorageKey('new-thread-title'));
  }, [title]);

  useEffect(() => {
    if (open && target !== '') void loadTemplates(target).catch(() => undefined);
    setPicked(null);
    setTplNotify(null);
  }, [open, target]);

  const fill = (tpl: ThreadTemplate) => {
    const at = Math.floor(Date.now() / 1000);
    const t = fillDate(tpl.title, at, zone);
    const c = fillDate(tpl.content, at, zone);
    setTitle(t);
    setTitleError('');
    replaceDraft('new-thread', c);
    setPicked({ template: tpl, title: t, content: c });
    const n = notifyFromPayload(tpl, meId);
    setTplNotify(n ? { n: Date.now(), state: n } : null);
  };
  const pick = (tpl: ThreadTemplate) => {
    if (title.trim() || hasDraft('new-thread')) setAsking(tpl);
    else fill(tpl);
  };
  // What to save: the template's own text where the form still shows it as filled in.
  const raw = (input: PostInput) => ({
    title: picked && title.trim() === picked.title.trim() ? picked.template.title : title.trim(),
    content: picked && input.content.trim() === picked.content.trim() ? picked.template.content : input.content,
  });
  const notifyKey = String(target) + ':' + JSON.stringify(initialNotify) + ':' + (tplNotify?.n ?? '');
  const finish = () => {
    setTitle('');
    setTitleError('');
    setPicked(null);
    setTplNotify(null);
    repeat.reset();
    onClose();
  };

  return (
    <>
    <Dialog open={open} onClose={onClose} title={tr('dialogs.newThread')} className="dialog-newthread">
      <Composer
        draftKey="new-thread"
        poll="thread"
        offlineKind="thread"
        placeholder={tr('dialogs.shareYourThoughts')}
        submitLabel={repeat.rule ? tr('ui.repeat.schedule') : tr('dialogs.post')}
        payloadRef={payloadRef}
        discard="thread"
        onDiscarded={finish}
        notify={{ defaultKind: 'channel', defaultLabel: tr('dialogs.channelDefaults'), channelId: target === '' ? undefined : target, initial: tplNotify?.state ?? initialNotify, resetKey: notifyKey }}
        canSubmitEmpty
        blocked={!title.trim() || (!!repeat.rule && !!repeat.error)}
        laterRecipients={threadRecipients(() => (target === '' ? undefined : target))}
        onSchedule={repeat.rule ? undefined : async (input, sendAt) => {
          if (!target) throw new Error(tr('dialogs.pickAChannel'));
          const kept = title.trim();
          const channel = target;
          await scheduleFor(ws, { kind: 'thread', channelId: channel, title: kept }, 'new-thread', () => {
            setTitle(kept);
            newThread(channel);
          })(input, sendAt);
          setTitle('');
          onClose();
        }}
        header={
          <div className="new-thread-head">
            <label className="new-thread-post-in">
              <span className="composer-tag">{tr('dialogs.postIn')}</span>
              <span className="new-thread-channel">
                <ChannelIcon channel={targetChannel} />
                <select value={target} onChange={(e) => setTarget(Number(e.target.value))} required aria-label={tr('dialogs.postInOpenChannel')}>
                  {mine.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                </select>
              </span>
            </label>
            {target !== '' && (
              <div className="newthread-pills">
                {(!!templates?.length || !guest) && (
                  <TemplateMenu templates={templates ?? []} selected={picked?.template} canCreate={!guest}
                    hasText={!!title.trim() || hasDraft('new-thread')} onPick={pick} onSaveAs={() => setSaving(true)} onManage={() => setManaging(true)} />
                )}
                {!guest && <RepeatMenu start={repeat.start} choice={repeat.choice} rule={repeat.rule} onChoose={repeat.setChoice} onCustom={() => repeat.setCustomOpen(true)} />}
              </div>
            )}
            {repeat.rule && <StartsField repeat={repeat} />}
          </div>
        }
        lead={
          <div className="new-thread-title">
            <label className="field">
              <span className="visually-hidden">{tr('dialogs.threadTitle')}</span>
              <input className="input input-title" value={title} onChange={(e) => { setTitle(e.target.value); setTitleError(''); }} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); (e.currentTarget.form?.querySelector('[data-composer]') as HTMLElement | null)?.focus(); } }} placeholder={tr('dialogs.threadTitle')} maxLength={TITLE_MAX} autoFocus required aria-invalid={!!titleError} aria-describedby={titleError ? 'title-err' : undefined} />
              {titleError && <span className="field-error" id="title-err">{titleError}</span>}
              {title.length > TITLE_MAX - 40 && <span className="muted small" aria-live="polite">{tr('dialogs.characters', { length: title.length, TITLE_MAX })}</span>}
            </label>
          </div>
        }
        onSubmit={async (input) => {
          if (!title.trim()) {
            setTitleError(tr('dialogs.addATitle'));
            throw new Error(tr('dialogs.addATitleFirst'));
          }
          if (!target) throw new Error(tr('dialogs.pickAChannel'));
          if (repeat.rule) {
            if (repeat.error || repeat.startsAt == null) throw new Error(repeat.error ?? tr('ui.repeat.pastStart'));
            if (input.attachments?.length) throw new Error(tr('ui.repeat.noAttachments'));
            if (input.poll) throw new Error(tr('ui.repeat.noPoll'));
            const kept = title.trim();
            const channel = target;
            const text = raw(input);
            await createRecurring(channel, {
              title: text.title, content: text.content, recipients: input.recipients, groups: input.groups, notifyAudience: input.notifyAudience,
              rule: repeat.rule, startsAt: repeat.startsAt, timezone: zone, templateId: picked?.template.id,
            }, () => {
              // Undo: the text and its Repeat setting go back into the form, as with Send later.
              setTitle(kept);
              repeat.restore(repeat);
              restoreDraft('new-thread', restoredFrom(input, meId, channel));
              newThread(channel);
            });
            finish();
            return;
          }
          const t = await createThread(target, { ...input, title: title.trim() });
          finish();
          navigate(threadPath(ws, t.channelId, t.id));
        }}
      />
    </Dialog>
      {/* Outside the new-thread dialog, whose styles would otherwise reach these. */}
      <CustomRepeatDialog open={repeat.customOpen} start={repeat.start} initial={repeat.choice ? repeat.rule : null}
        onClose={() => repeat.setCustomOpen(false)}
        onDone={(rule) => { repeat.setChoice({ preset: 'custom', rule }); repeat.setCustomOpen(false); }} />
      <ConfirmDialog open={!!asking} onClose={() => setAsking(null)} title={tr('ui.templates.replaceTitle')} confirmLabel={tr('ui.templates.replace')}
        cancelLabel={tr('ui.templates.cancel')} onConfirm={() => { if (asking) fill(asking); setAsking(null); }} />
      {saving && target !== '' && (
        <SaveTemplateDialog open onClose={() => setSaving(false)} onSave={async (name) => {
          const input = payloadRef.current?.() ?? { content: '' };
          const text = raw(input);
          const tpl = await createTemplate(target, { name, title: text.title, content: text.content, recipients: input.recipients, groups: input.groups, notifyAudience: input.notifyAudience });
          setPicked({ template: tpl, title: title.trim(), content: input.content });
          setSaving(false);
        }} />
      )}
      {managing && target !== '' && <TemplatesDialog open channelId={target} onClose={() => setManaging(false)} />}
    </>
  );
}