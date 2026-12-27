import { useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { imageSrc, isTwistFile } from '../lib/files.ts';
import type { Attachment, FollowUp, Id, LinkPreview, Mask, Part, ReactionTarget, Reactions } from '../api/types.ts';
import { atReactionLimit } from '../lib/emoji.ts';
import { openLink } from '../lib/native.ts';
import { formatBytes, fullDate } from '../lib/time.ts';
import { readOnlyMessage } from '../lib/billing.ts';
import { toggleReaction } from '../store/actions.ts';
import { useReadOnly } from '../store/billing.ts';
import { useStore } from '../store/store.ts';
import { AttachmentViewer, attachmentKindLabel, openInNewWindow } from './AttachmentViewer.tsx';
import { AuthorBadge, authorBadge, viaLabel } from './AiBadge.tsx';
import { Avatar } from './Avatar.tsx';
import { ConfirmDialog } from './ConfirmDialog.tsx';
import { EmojiPicker } from './EmojiPicker.tsx';
import { FollowUpChips } from './FollowUpChip.tsx';
import { Icon } from './Icon.tsx';
import { LinkPreviewCard, useLinkPreviewsOn } from './LinkPreviewCard.tsx';
import { Markdown } from './Markdown.tsx';
import { Parts } from './Parts.tsx';
import { ActionSheet } from './ActionSheet.tsx';
import { Menu, type MenuEntry } from './Menu.tsx';
import { Popover } from './Popover.tsx';
import { PostTime } from './Time.tsx';
import { PHONE_TOUCH, useLongPress, useMediaQuery } from './useLongPress.ts';
import { joinList, t } from '../i18n/index.ts';

const plainClick = (e: MouseEvent) => e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey;

function FileCard({ a, onOpen }: { a: Attachment; onOpen: () => void }) {
  const twist = isTwistFile(a.url);
  const meta = twist ? (a.mime.startsWith('image/') ? t('ui.post.imageFromTwist') : t('ui.post.fileFromTwist')) : [a.size > 0 ? formatBytes(a.size) : '', attachmentKindLabel(a)].filter(Boolean).join(' · ');
  return (
    <a
      href={a.url}
      target="_blank"
      rel="noopener noreferrer"
      className="attachment-card"
      download={twist ? undefined : a.fileName}
      onClick={(e) => {
        if (!plainClick(e)) return;
        e.preventDefault();
        onOpen();
      }}
    >
      <Icon name="file" />
      <span className="attachment-card-text">
        <span className="attachment-name">{a.fileName}</span>
        <span className="attachment-meta">{meta}</span>
      </span>
    </a>
  );
}

function AttachmentImage({ a, onOpen }: { a: Attachment; onOpen: () => void }) {
  const [failed, setFailed] = useState(() => isTwistFile(a.url));
  if (failed) return <FileCard a={a} onOpen={onOpen} />;
  const open = (e: MouseEvent) => {
    if (!plainClick(e)) return;
    e.preventDefault();
    onOpen();
  };
  return (
    <figure className="attachment">
      <a href={a.url} target="_blank" rel="noopener noreferrer" className="attachment-title" onClick={open}>{a.fileName}</a>
      <a href={a.url} target="_blank" rel="noopener noreferrer" className="attachment-image" aria-label={a.fileName} onClick={open}>
        <img src={imageSrc(a.url)} alt={a.fileName} loading="lazy" decoding="async" width={a.width} height={a.height} onError={() => setFailed(true)} style={a.width && a.height ? { aspectRatio: a.width + ' / ' + a.height } : undefined} />
      </a>
    </figure>
  );
}

export function Attachments({ items, onDelete }: { items: Attachment[]; onDelete?: (a: Attachment) => void | Promise<void> }) {
  const [open, setOpen] = useState<number | null>(null);
  const [del, setDel] = useState<Attachment | null>(null);
  if (!items.length) return null;
  return (
    <div className="attachments">
      {items.map((a, i) => (
        <div key={a.url} className="attachment-wrap">
          {a.mime.startsWith('image/') ? <AttachmentImage a={a} onOpen={() => setOpen(i)} /> : <FileCard a={a} onOpen={() => setOpen(i)} />}
          <div className="attachment-tools">
            <Menu
              label={t('ui.post.moreOptions')}
              items={[
                { label: t('ui.post.preview'), icon: 'search', onSelect: () => setOpen(i) },
                { label: t('ui.post.openOriginal'), icon: 'file', onSelect: () => openLink(a.url) },
                { label: t('ui.post.viewInAnotherWindow'), icon: 'copy', onSelect: () => openInNewWindow(a.url) },
                ...(onDelete ? [{ separator: true as const }, { label: t('ui.post.delete'), icon: 'trash' as const, destructive: true, onSelect: () => setDel(a) }] : []),
              ]}
            />
          </div>
        </div>
      ))}
      {open !== null && <AttachmentViewer items={items} start={open} onClose={() => setOpen(null)} onDelete={onDelete} />}
      {onDelete && (
        <ConfirmDialog open={!!del} onClose={() => setDel(null)} title={t('ui.post.deleteThisAttachment')} description={t('ui.post.thisActionCannotBe')} confirmLabel={t('ui.post.delete2')} destructive onConfirm={async () => { if (del) await onDelete(del); }} />
      )}
    </div>
  );
}

export function ReactionBar({ target, id, reactions }: { target: ReactionTarget; id: Id; reactions: Reactions }) {
  const meId = useStore((s) => s.me?.id);
  const readOnly = useReadOnly();
  const users = useStore((s) => s.users);
  const entries = Object.entries(reactions).filter(([, u]) => u.length);
  if (!entries.length) return null;
  return (
    <div className="reactions">
      {entries.map(([emoji, ids]) => {
        const mine = meId !== undefined && ids.includes(meId);
        const who = joinList(ids.map((u) => (u === meId ? t('ui.post.you') : users[u]?.shortName ?? t('ui.post.someone'))));
        return (
          <button key={emoji} type="button" className={'reaction' + (mine ? ' is-mine' : '')} aria-pressed={mine} title={readOnly ? readOnlyMessage() : who} disabled={readOnly} onClick={() => toggleReaction(target, id, emoji)}>
            <span className="reaction-emoji">{emoji}</span>
            <span className="reaction-count">{ids.length}</span>
          </button>
        );
      })}
    </div>
  );
}

export function QuoteIcon() {
  return (
    <svg className="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M10 8H6a1 1 0 0 0-1 1v4a1 1 0 0 0 1 1h3v1a3 3 0 0 1-3 3M19 8h-4a1 1 0 0 0-1 1v4a1 1 0 0 0 1 1h3v1a3 3 0 0 1-3 3" />
    </svg>
  );
}

export function AddReaction({ target, id, round, reactions }: { target: ReactionTarget; id: Id; round?: boolean; reactions?: Reactions }) {
  const readOnly = useReadOnly();
  const [open, setOpen] = useState(false);
  const [place, setPlace] = useState('popover-end');
  return (
    <div className="anchor">
      <button type="button" data-popover-trigger className={round ? 'react-add' : 'icon-btn'} aria-label={t('ui.post.addAReaction')} title={readOnly ? readOnlyMessage() : t('ui.post.addAReaction')} disabled={readOnly} onClick={(ev) => {
          const r = ev.currentTarget.getBoundingClientRect();
          const box = ev.currentTarget.closest('.pane-scroll')?.getBoundingClientRect() ?? { left: 0, top: 0, bottom: innerHeight };
          const dock = document.querySelector('.composer-dock')?.getBoundingClientRect().top ?? box.bottom;
          const bottom = Math.min(box.bottom, dock);
          const room = 22 * parseFloat(getComputedStyle(document.documentElement).fontSize);
          setPlace((r.right - box.left < room ? '' : 'popover-end') + (bottom - r.bottom < room && r.top - box.top > room ? ' popover-up' : ''));
          setOpen((o) => !o);
        }} aria-expanded={open}>
        <Icon name="smilePlus" />
      </button>
      <Popover open={open} onClose={() => setOpen(false)} className={'emoji-popover ' + place} label={t('ui.post.addAReaction')}>
        <EmojiPicker
          seedRecent
          canPick={reactions ? (emoji) => !atReactionLimit(reactions, emoji) : undefined}
          onPick={(emoji) => {
            void toggleReaction(target, id, emoji);
            setOpen(false);
          }}
        />
      </Popover>
    </div>
  );
}

export interface PostProps {
  id: Id;
  anchorId?: string;
  target: ReactionTarget;
  creator: Id;
  mask?: Mask | null;
  postedAt: number;
  lastEditedAt?: number | null;
  content: string;
  parts?: Part[];
  version?: number;
  attachments: Attachment[];
  linkPreview?: LinkPreview | null;
  // Given to the author and admins: removes the link preview for everyone.
  onRemoveLinkPreview?: () => void;
  reactions: Reactions;
  pending?: boolean;
  failed?: boolean;
  // By someone you blocked: the server sends no content.
  blocked?: boolean;
  highlight?: boolean;
  actions?: ReactNode;
  menu?: ReactNode;
  // The ⋯ menu's entries again, for the bottom sheet a long-press opens on phones. Pass the same array as the menu.
  sheetEntries?: MenuEntry[];
  sheetLabel?: string;
  editor?: ReactNode;
  label?: string;
  // The closing comment is the thread's summary: shown set apart so it's easy to find.
  summary?: boolean;
  // Written by an assistant on the author's behalf, and the app it came through.
  ai?: boolean;
  via?: string | null;
  notified?: Id[];
  // Follow-ups on this post, as it was loaded; the chips follow the store from there.
  followUps?: FollowUp[];
  onRetry?: () => void;
  onDiscard?: () => void;
  onDeleteAttachment?: (a: Attachment) => void | Promise<void>;
}

export function Post(p: PostProps) {
  const author = useStore((s) => s.users[p.creator]);
  const users = useStore((s) => s.users);
  const name = p.mask?.name ?? author?.name ?? t('ui.post.formerMember');
  const hasReactions = Object.values(p.reactions).some((u) => u.length);
  const notified = (p.notified ?? []).filter((u) => u !== p.creator);
  const notifiedNames = joinList(notified.map((u) => users[u]?.shortName ?? t('ui.post.someone')));
  const phoneTouch = useMediaQuery(PHONE_TOUCH);
  const [sheet, setSheet] = useState(false);
  const self = useRef<HTMLElement>(null);
  // Long-press is off while the action row would be hidden anyway: sending, failed, blocked or being edited.
  const pressable = phoneTouch && !!p.sheetEntries && !p.pending && !p.failed && !p.blocked && !p.editor;
  const press = useLongPress({ enabled: pressable, onLong: () => setSheet(true) });
  const previewsOn = useLinkPreviewsOn();
  return (
    <article ref={self} id={p.anchorId} tabIndex={pressable ? -1 : undefined} className={'post' + (p.pending ? ' is-pending' : '') + (p.failed ? ' is-failed' : '') + (p.highlight ? ' is-highlight' : '') + (p.summary ? ' is-summary' : '')} {...press}>
      <div className="post-avatar"><Avatar user={author} mask={p.mask} size="l" /></div>
      <div className="post-body">
        <header className="post-head">
          <span className="post-author" data-profile-user={p.mask ? undefined : p.creator} role={p.mask ? undefined : 'button'} tabIndex={p.mask ? undefined : 0}>{name}</span>
          <AuthorBadge kind={authorBadge({ author, mask: p.mask, ai: p.ai })} />
          {!p.mask && viaLabel(p.via, name) && <span className="post-via">{viaLabel(p.via, name)}</span>}
          <PostTime at={p.postedAt} />
          {p.lastEditedAt ? <span className="post-edited" title={t('ui.post.edited2', { fullDate: fullDate(p.lastEditedAt) })}>{t('ui.post.edited')}</span> : null}
          {p.pending && !p.failed && <span className="post-edited">{t('ui.post.sending')}</span>}
        </header>
        {p.failed && (
          <p className="post-failed" role="alert">
            <button type="button" className="link-btn" onClick={p.onRetry}>{t('ui.post.couldnTPostClick')}</button>
            {p.onDiscard && <button type="button" className="icon-btn" aria-label={t('ui.post.discard')} title={t('ui.post.discard')} onClick={p.onDiscard}><Icon name="trash" /></button>}
          </p>
        )}
        {p.blocked ? <p className="post-blocked muted">{t('safety.blockedPost')}</p> : p.editor ?? (
          <>
            {p.label && <p className="post-label">{p.label}</p>}
            {p.parts
              ? <Parts parts={p.parts} content={p.content} target={{ type: p.target, id: p.id, version: p.version, authorName: name, authorId: p.creator }} />
              : p.content && <Markdown content={p.content} plain={p.summary} />}
            {previewsOn && p.linkPreview && <LinkPreviewCard preview={p.linkPreview} onRemove={p.onRemoveLinkPreview} />}
            <Attachments items={p.attachments} onDelete={p.onDeleteAttachment} />
          </>
        )}
        {!p.editor && !p.blocked && <FollowUpChips target={p.target} id={p.id} initial={p.followUps} />}
        {!p.editor && !p.blocked && hasReactions && (
          <div className="post-foot">
            <ReactionBar target={p.target} id={p.id} reactions={p.reactions} />
            <AddReaction target={p.target} id={p.id} reactions={p.reactions} round />
          </div>
        )}
      </div>
      {!p.pending && !p.editor && !p.blocked && (
        <div className="post-actions">
          <AddReaction target={p.target} id={p.id} reactions={p.reactions} />
          {notified.length > 0 && (
            <span className="post-notified" title={t('ui.post.notified', { names: notifiedNames })} aria-label={t('ui.post.peopleTagged', { count: notified.length })}>
              <Icon name="bell" /> {notified.length}
            </span>
          )}
          {p.actions}
          {p.menu}
        </div>
      )}
      {sheet && p.sheetEntries && (
        <ActionSheet
          open
          label={p.sheetLabel ?? ''}
          entries={p.sheetEntries}
          reactions={{ target: p.target, id: p.id, reactions: p.reactions }}
          footer={notified.length > 0 ? t('ui.post.notified', { names: notifiedNames }) : undefined}
          returnFocus={self}
          onClose={() => setSheet(false)}
        />
      )}
    </article>
  );
}
