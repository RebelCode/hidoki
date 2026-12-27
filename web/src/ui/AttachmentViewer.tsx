import { useEffect, useRef, useState } from 'react';
import type { Attachment } from '../api/types.ts';
import { imageSrc, isTwistFile } from '../lib/files.ts';
import { openLink } from '../lib/native.ts';
import { useBackClose } from '../lib/backStack.ts';
import { formatBytes } from '../lib/time.ts';
import { ConfirmDialog } from './ConfirmDialog.tsx';
import { Icon } from './Icon.tsx';
import { Menu, type MenuEntry } from './Menu.tsx';
import { t } from '../i18n/index.ts';

export type PreviewKind = 'image' | 'video' | 'audio' | 'pdf' | 'none';

export function previewKind(a: Pick<Attachment, 'mime' | 'url'>): PreviewKind {
  if (isTwistFile(a.url)) return 'none';
  if (a.mime.startsWith('image/')) return 'image';
  if (a.mime.startsWith('video/')) return 'video';
  if (a.mime.startsWith('audio/')) return 'audio';
  if (a.mime === 'application/pdf') return 'pdf';
  return 'none';
}

export function attachmentKindLabel(a: Pick<Attachment, 'mime' | 'fileName'>): string {
  const ext = /\.([A-Za-z0-9]{1,8})$/.exec(a.fileName)?.[1];
  return (ext ?? a.mime.split('/')[1] ?? t('ui.attachmentViewer.file')).toUpperCase();
}

export function stepIndex(index: number, count: number, step: 1 | -1): number {
  return count < 1 ? 0 : (index + step + count) % count;
}

export function openInNewWindow(url: string): void {
  openLink(url, 'noopener,noreferrer,popup,width=1100,height=800');
}

function Chevron({ dir }: { dir: 'left' | 'right' }) {
  return (
    <svg className="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={dir === 'left' ? 'M15 5l-7 7 7 7' : 'M9 5l7 7-7 7'} />
    </svg>
  );
}

function Fit({ expanded }: { expanded: boolean }) {
  return (
    <svg className="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={expanded ? 'M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5' : 'M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5'} />
    </svg>
  );
}

export function AttachmentViewer({ items, start, onClose, onDelete }: { items: Attachment[]; start: number; onClose: () => void; onDelete?: (a: Attachment) => void | Promise<void> }) {
  const [index, setIndex] = useState(Math.min(start, Math.max(0, items.length - 1)));
  const [expanded, setExpanded] = useState(false);
  const [asking, setAsking] = useState(false);
  const ref = useRef<HTMLDialogElement>(null);
  const a = items[index];
  useBackClose(true, onClose);

  useEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
  }, []);

  useEffect(() => {
    if (!items.length) onClose();
    else if (index >= items.length) setIndex(items.length - 1);
  }, [items.length, index, onClose]);

  if (!a) return null;
  const kind = previewKind(a);
  const many = items.length > 1;
  const go = (step: 1 | -1) => {
    setIndex((i) => stepIndex(i, items.length, step));
    setExpanded(false);
  };
  const meta = isTwistFile(a.url) ? (a.mime.startsWith('image/') ? t('ui.attachmentViewer.imageFromTwist') : t('ui.attachmentViewer.fileFromTwist')) : [a.size > 0 ? formatBytes(a.size) : '', attachmentKindLabel(a)].filter(Boolean).join(' · ');

  const options: MenuEntry[] = [
    { label: t('ui.attachmentViewer.openOriginal'), icon: 'file', onSelect: () => openLink(a.url) },
    { label: t('ui.attachmentViewer.viewInAnotherWindow'), icon: 'copy', onSelect: () => openInNewWindow(a.url) },
    { label: t('ui.attachmentViewer.download'), icon: 'download', onSelect: () => {
      const link = document.createElement('a');
      link.href = a.url;
      link.download = a.fileName;
      link.rel = 'noopener';
      link.click();
    } },
    ...(onDelete ? [{ separator: true as const }, { label: t('ui.attachmentViewer.delete'), icon: 'trash' as const, destructive: true, onSelect: () => setAsking(true) }] : []),
  ];

  return (
    <dialog
      ref={ref}
      className="viewer"
      aria-label={a.fileName}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onKeyDown={(e) => {
        if (asking) return;
        if (e.key === 'ArrowLeft' && many) go(-1);
        else if (e.key === 'ArrowRight' && many) go(1);
      }}
      onClick={(e) => {
        if (e.target === ref.current) onClose();
      }}
    >
      <header className="viewer-bar">
        <div className="viewer-title">
          <span className="viewer-name truncate">{a.fileName}</span>
          <span className="viewer-meta truncate">{[many ? t('ui.attachmentViewer.position', { index: index + 1, total: items.length }) : '', meta].filter(Boolean).join(' · ')}</span>
        </div>
        <div className="viewer-tools">
          <a className="btn btn-s viewer-open" href={a.url} target="_blank" rel="noopener noreferrer">{t('ui.attachmentViewer.openOriginal')}</a>
          <button type="button" className="icon-btn" title={t('ui.attachmentViewer.viewInAnotherWindow')} aria-label={t('ui.attachmentViewer.viewInAnotherWindow')} onClick={() => openInNewWindow(a.url)}><Icon name="copy" /></button>
          {kind === 'image' && (
            <button type="button" className="icon-btn" title={expanded ? t('ui.attachmentViewer.collapse') : t('ui.attachmentViewer.expand')} aria-label={expanded ? t('ui.attachmentViewer.collapse') : t('ui.attachmentViewer.expand')} aria-pressed={expanded} onClick={() => setExpanded((x) => !x)}><Fit expanded={expanded} /></button>
          )}
          <Menu label={t('ui.attachmentViewer.moreOptions')} items={options} />
          <button type="button" className="icon-btn" title={t('ui.attachmentViewer.close')} aria-label={t('ui.attachmentViewer.close')} onClick={onClose} autoFocus><Icon name="close" /></button>
        </div>
      </header>
      <div className={'viewer-stage' + (expanded ? ' is-expanded' : '')}>
        {many && <button type="button" className="viewer-step viewer-prev" aria-label={t('ui.attachmentViewer.previousAttachment')} title={t('ui.attachmentViewer.previousAttachment2')} onClick={() => go(-1)}><Chevron dir="left" /></button>}
        <div className="viewer-body" key={a.url}>
          {kind === 'image' && <img src={imageSrc(a.url)} alt={a.fileName} />}
          {kind === 'video' && <video src={a.url} controls autoPlay={false} />}
          {kind === 'audio' && <audio src={a.url} controls />}
          {kind === 'pdf' && <iframe src={a.url} title={a.fileName} />}
          {kind === 'none' && (
            <div className="viewer-card">
              <Icon name="file" />
              <span className="viewer-card-name">{a.fileName}</span>
              <span className="viewer-card-meta">{meta}</span>
              {!isTwistFile(a.url) && <a className="btn btn-primary" href={a.url} download={a.fileName}>{t('ui.attachmentViewer.download')}</a>}
            </div>
          )}
        </div>
        {many && <button type="button" className="viewer-step viewer-next" aria-label={t('ui.attachmentViewer.nextAttachment')} title={t('ui.attachmentViewer.nextAttachment2')} onClick={() => go(1)}><Chevron dir="right" /></button>}
      </div>
      {onDelete && (
        <ConfirmDialog
          open={asking}
          onClose={() => setAsking(false)}
          title={t('ui.attachmentViewer.deleteThisAttachment')}
          description={t('ui.attachmentViewer.thisActionCannotBe')}
          confirmLabel={t('ui.attachmentViewer.delete2')}
          destructive
          onConfirm={async () => {
            await onDelete(a);
          }}
        />
      )}
    </dialog>
  );
}
