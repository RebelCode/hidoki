import { useId, useState } from 'react';
import type { LinkPreview } from '../api/types.ts';
import { imageSrc } from '../lib/files.ts';
import { t } from '../i18n/index.ts';
import { useStore } from '../store/store.ts';
import { Icon } from './Icon.tsx';

// An admin can turn previews off for the workspace. The server then stops sending them, and cards
// already on screen go at once.
export function useLinkPreviewsOn(): boolean {
  return useStore((s) => s.workspaces.find((w) => w.id === s.wsId)?.linkPreviews !== false);
}

// The site a card names: the page's own name, else its host without www.
export function linkSite(p: Pick<LinkPreview, 'url' | 'siteName'>): string {
  if (p.siteName?.trim()) return p.siteName.trim();
  try {
    return new URL(p.url).hostname.replace(/^www\./, '');
  } catch {
    return p.url;
  }
}

// The muted line under the title: "<site> · <description>", or just the site.
export function linkMeta(p: Pick<LinkPreview, 'url' | 'siteName' | 'description'>): string {
  return [linkSite(p), p.description?.trim()].filter(Boolean).join(' · ');
}

// What a screen reader announces for the card link.
export function linkLabel(p: Pick<LinkPreview, 'url' | 'siteName' | 'title'>): string {
  return t('ui.linkPreview.label', { title: p.title, site: linkSite(p) });
}

// The thumbnail goes through the server's image proxy, like every other remote image. One the
// proxy can't fetch (plain http) isn't shown, so the reader's browser never contacts the site.
export function linkThumb(p: Pick<LinkPreview, 'imageUrl'>, origin = (globalThis as { location?: { origin: string } }).location?.origin ?? 'http://localhost'): string | null {
  if (!p.imageUrl) return null;
  const src = imageSrc(p.imageUrl, origin);
  if (src.startsWith('/api/v1/media/proxy?')) return src;
  try {
    return new URL(src, origin).origin === origin ? src : null;
  } catch {
    return null;
  }
}

// A card for a post's first link, in the attachment card's look. It opens the link in a new tab;
// in the Android app the shell sends it to the system browser like any other external link.
export function LinkPreviewCard({ preview, onRemove }: { preview: LinkPreview; onRemove?: () => void }) {
  const [thumbFailed, setThumbFailed] = useState(false);
  const descId = useId();
  const thumb = thumbFailed ? null : linkThumb(preview);
  return (
    <div className="link-card-wrap">
      <a
        href={preview.url}
        target="_blank"
        rel="noopener noreferrer"
        className="attachment-card link-card"
        aria-label={linkLabel(preview)}
        aria-describedby={preview.description ? descId : undefined}
      >
        <Icon name="globe" />
        <span className="attachment-card-text link-card-text" dir="auto">
          <span className="attachment-name link-card-title">{preview.title}</span>
          <span className="attachment-meta link-card-meta">{linkMeta(preview)}</span>
          {preview.description && <span id={descId} className="visually-hidden">{preview.description}</span>}
        </span>
        {thumb && <img className="link-card-thumb" src={thumb} alt="" loading="lazy" decoding="async" onError={() => setThumbFailed(true)} />}
      </a>
      {onRemove && (
        <button type="button" className="icon-btn link-card-remove" aria-label={t('ui.linkPreview.remove')} title={t('ui.linkPreview.remove')} onClick={onRemove}>
          <Icon name="close" />
        </button>
      )}
    </div>
  );
}
