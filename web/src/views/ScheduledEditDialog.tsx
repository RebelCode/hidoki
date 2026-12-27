import { useMemo, useRef, useState } from 'react';
import type { Attachment, Id, NotifyAudience, PostInput, ScheduledPost } from '../api/types.ts';
import { t as tr } from '../i18n/index.ts';
import { laterLabel, laterSpoken } from '../lib/laterTimes.ts';
import { copyToClipboard } from '../lib/links.ts';
import { DEFAULT_NOTIFY, type NotifyState } from '../lib/notify.ts';
import { updateScheduled } from '../store/scheduled.ts';
import { useStore } from '../store/store.ts';
import { Composer } from '../ui/Composer.tsx';
import { Dialog } from '../ui/Dialog.tsx';
import { Icon } from '../ui/Icon.tsx';
import { isPhoneWidth, SendLaterMenu } from '../ui/SendLaterMenu.tsx';

function notifyOf(p: ScheduledPost, meId: Id | undefined): NotifyState {
  if (p.notifyAudience === 'channel') return { mode: 'channel', userIds: [], groupIds: [] };
  const users = p.recipients ?? [];
  const groups = p.groups ?? [];
  if (users.length === 1 && users[0] === meId && !groups.length) return { mode: 'nobody', userIds: [], groupIds: [] };
  if (users.length || groups.length) return { mode: 'custom', userIds: users, groupIds: groups };
  return DEFAULT_NOTIFY;
}

export function ScheduledEditDialog({ open, p, onClose }: { open: boolean; p: ScheduledPost; onClose: () => void }) {
  const meId = useStore((s) => s.me?.id);
  const thread = useStore((s) => (p.threadId != null ? s.threads[p.threadId] : undefined));
  const [title, setTitle] = useState(p.title ?? '');
  const [kept, setKept] = useState<Attachment[]>(p.attachments);
  const [sendAt, setSendAt] = useState(p.sendAt);
  const [timeOpen, setTimeOpen] = useState(false);
  const pill = useRef<HTMLButtonElement>(null);
  // Sent, or deleted on another device, while this was open: nothing left to save, but the text stays.
  const gone = useStore((s) => s.scheduled.status === 'ready' && !s.scheduled.items[p.id]);
  const payload = useRef<(() => PostInput) | null>(null);
  const copyText = () => void copyToClipboard([p.kind === 'thread' ? title.trim() : '', payload.current?.().content ?? ''].filter(Boolean).join('\n\n'), tr('scheduled.copied'));
  const initial = useMemo(() => notifyOf(p, meId), [p, meId]);
  const notify = p.kind === 'message' ? undefined : p.kind === 'thread'
    ? { defaultKind: 'channel' as const, defaultLabel: tr('dialogs.channelDefaults'), channelId: p.channelId ?? undefined, initial }
    : { defaultLabel: thread?.participants?.length ? tr('threadView.everyoneWhoInteracted', { length: thread.participants.length }) : tr('threadView.everyoneWhoInteracted2'), defaultPeople: thread?.participants, initial };
  return (
    <Dialog open={open} onClose={onClose} title={tr('scheduled.editTitle')} className="dialog-newthread scheduled-edit">
      <Composer
        draftKey={'edit-s' + p.id}
        initialContent={p.content}
        placeholder={tr('dialogs.shareYourThoughts')}
        submitLabel={tr('scheduled.save')}
        notify={notify}
        canSubmitEmpty={kept.length > 0 || !!p.poll || p.kind === 'thread'}
        blocked={gone || (p.kind === 'thread' && !title.trim())}
        payloadRef={payload}
        onCancel={onClose}
        header={gone ? (
          <p className="composer-error" role="alert">
            {tr('scheduled.gone')} <button type="button" className="link-btn" onClick={copyText}>{tr('scheduled.copyText')}</button>
          </p>
        ) : (
          <div className="scheduled-edit-when">
            <button ref={pill} type="button" className="btn btn-quiet scheduled-pill" aria-haspopup="menu" aria-expanded={timeOpen}
              aria-label={tr('scheduled.sends', { time: laterSpoken(sendAt) })} onClick={() => setTimeOpen(true)}>
              <Icon name="clock" /> {tr('scheduled.sends', { time: laterLabel(sendAt) })} <Icon name="chevronDown" />
            </button>
          </div>
        )}
        lead={
          <>
            {p.kind === 'thread' && (
              <div className="new-thread-title">
                <label className="field">
                  <span className="visually-hidden">{tr('dialogs.threadTitle')}</span>
                  <input className="input input-title" value={title} onChange={(e) => setTitle(e.target.value)} placeholder={tr('dialogs.threadTitle')} maxLength={300} required />
                </label>
              </div>
            )}
            {kept.length > 0 && (
              <ul className="uploads">
                {kept.map((a, i) => (
                  <li key={(a.url ?? '') + i} className="upload">
                    <Icon name="file" />
                    <span className="upload-name">{a.fileName}</span>
                    <button type="button" className="icon-btn" onClick={() => setKept((k) => k.filter((x) => x !== a))} aria-label={tr('ui.composer.removeAttachment')} title={tr('ui.composer.removeAttachment')}>
                      <Icon name="close" />
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {p.poll && (
              <p className="poll-chip">
                <Icon name="poll" />
                <span className="poll-chip-text">{tr('polls.chip', { question: p.poll.question })}</span>
              </p>
            )}
          </>
        }
        onSubmit={async (input) => {
          const audience: NotifyAudience | null = input.notifyAudience ?? null;
          await updateScheduled(p.id, {
            content: input.content,
            attachments: [...kept, ...(input.attachments ?? [])],
            ...(p.kind === 'thread' ? { title: title.trim() } : {}),
            ...(p.kind === 'message' ? {} : { recipients: input.recipients ?? null, groups: input.groups ?? null, notifyAudience: audience }),
            sendAt,
          });
          onClose();
        }}
      />
      {/* Beside the composer, not in its header: Custom time is a form of its own, and nested in the
          composer's form its Schedule button would submit the page. */}
      <SendLaterMenu open={timeOpen && !gone} sheet={isPhoneWidth()} anchor={pill} current={sendAt} onClose={() => setTimeOpen(false)} onPick={setSendAt} recipients={[]} />
    </Dialog>
  );
}
