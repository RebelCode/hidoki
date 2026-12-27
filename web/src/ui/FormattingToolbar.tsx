import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { FormatKey } from '../lib/composerFormat.ts';
import { Dialog } from './Dialog.tsx';
import { MarkdownHelp } from './MarkdownHelp.tsx';
import { Popover } from './Popover.tsx';
import { t as tr } from '../i18n/index.ts';

const G: Record<string, string> = {
  ul: 'M9 6h11M9 12h11M9 18h11M4.5 6h.01M4.5 12h.01M4.5 18h.01',
  ol: 'M10 6h11M10 12h11M10 18h11M3.5 4.5 5 4v4M3.5 11h2.5l-2.5 3H6M3.5 16.5H6v1.5H4.5M6 18v1.5H3.5',
  quote: 'M7 17h3l2-4V7H6v6h3M15 17h3l2-4V7h-6v6h3',
  link: 'M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3A4 4 0 0 0 11 18.7l1-1',
  get image() { return tr('ui.formattingToolbar.m45h16v14h4zm416l55'); },
  bolt: 'M13 3 5 13h6l-1 8 8-10h-6z',
  full: 'M14.5 4.5h5v5M19.5 4.5l-6 6M9.5 19.5h-5v-5M4.5 19.5l6-6',
  exit: 'M13.5 5.5v5h5M13.5 10.5l6-6M10.5 18.5v-5h-5M10.5 13.5l-6 6',
  more: 'M5 12h.01M12 12h.01M19 12h.01',
};

export function Glyph({ name }: { name: keyof typeof G }) {
  return (
    <svg className="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={G[name]} />
    </svg>
  );
}

interface Tool {
  key: FormatKey | 'image';
  label: string;
  tip: string;
  body: ReactNode;
}

const TOOLS: (Tool | 'sep')[] = [
  { key: 'bold', get label() { return tr('ui.formattingToolbar.bold'); }, get tip() { return tr('ui.formattingToolbar.boldB'); }, body: <b>B</b> },
  { key: 'italic', get label() { return tr('ui.formattingToolbar.italic'); }, get tip() { return tr('ui.formattingToolbar.italicI'); }, body: <i>I</i> },
  { key: 'strike', get label() { return tr('ui.formattingToolbar.strikethrough'); }, get tip() { return tr('ui.formattingToolbar.strikethroughX'); }, body: <s>S</s> },
  { key: 'code', get label() { return tr('ui.formattingToolbar.code'); }, get tip() { return tr('ui.formattingToolbar.codeE'); }, body: <span className="tb-mono">{'</>'}</span> },
  'sep',
  { key: 'h1', get label() { return tr('ui.formattingToolbar.heading1'); }, get tip() { return tr('ui.formattingToolbar.heading11'); }, body: <span className="tb-h">H1</span> },
  { key: 'h2', get label() { return tr('ui.formattingToolbar.heading2'); }, get tip() { return tr('ui.formattingToolbar.heading22'); }, body: <span className="tb-h">H2</span> },
  'sep',
  { key: 'ul', get label() { return tr('ui.formattingToolbar.bulletedList'); }, get tip() { return tr('ui.formattingToolbar.bulletedList8'); }, body: <Glyph name="ul" /> },
  { key: 'ol', get label() { return tr('ui.formattingToolbar.numberedList'); }, get tip() { return tr('ui.formattingToolbar.numberedList7'); }, body: <Glyph name="ol" /> },
  { key: 'quote', get label() { return tr('ui.formattingToolbar.quote'); }, get tip() { return tr('ui.formattingToolbar.quote9'); }, body: <Glyph name="quote" /> },
  'sep',
  { key: 'link', get label() { return tr('ui.formattingToolbar.link'); }, get tip() { return tr('ui.formattingToolbar.addLinkK'); }, body: <Glyph name="link" /> },
  { key: 'image', get label() { return tr('ui.formattingToolbar.insertPictureInline'); }, get tip() { return tr('ui.formattingToolbar.insertPictureInline'); }, body: <Glyph name="image" /> },
];

export function FormattingToolbar({ onFormat, onImage, onQuickActions }: { onFormat: (k: FormatKey) => void; onImage: () => void; onQuickActions: () => void }) {
  const [help, setHelp] = useState(false);
  return (
    <div className="format-row">
    <div className="format-bar" role="toolbar" aria-label={tr('ui.formattingToolbar.formatting')}>
      {TOOLS.map((t, i) =>
        t === 'sep' ? (
          <span key={'s' + i} className="format-sep" aria-hidden="true" />
        ) : (
          <button key={t.key} type="button" className="format-btn" title={t.tip} aria-label={t.label} onMouseDown={(e) => e.preventDefault()} onClick={() => (t.key === 'image' ? onImage() : onFormat(t.key))}>
            {t.body}
          </button>
        ),
      )}
      <span className="format-sep" aria-hidden="true" />
      <button type="button" className="format-btn" title={tr('ui.formattingToolbar.quickActions')} aria-label={tr('ui.formattingToolbar.quickActions')} onMouseDown={(e) => e.preventDefault()} onClick={onQuickActions}>
        <Glyph name="bolt" />
      </button>
    </div>
      <div className="anchor format-more">
        <button type="button" data-popover-trigger className="format-btn" title={tr('ui.formattingToolbar.moreFormattingOptions')} aria-label={tr('ui.formattingToolbar.moreFormattingOptions')} aria-expanded={help} onClick={() => setHelp((o) => !o)}>
          <Glyph name="more" />
        </button>
        <Popover open={help} onClose={() => setHelp(false)} className="help-popover popover-up popover-end" label={tr('ui.formattingToolbar.markdownHelp')}>
          <MarkdownHelp />
        </Popover>
      </div>
    </div>
  );
}

export function LinkDialog({ open, initial, onClose, onApply, onRemove }: {
  open: boolean;
  initial: { label: string; url: string; existing: boolean };
  onClose: () => void;
  onApply: (label: string, url: string) => void;
  onRemove: () => void;
}) {
  const [label, setLabel] = useState(initial.label);
  const [url, setUrl] = useState(initial.url);
  const urlRef = useRef<HTMLInputElement>(null);
  const labelRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!open) return;
    setLabel(initial.label);
    setUrl(initial.url);
    const id = requestAnimationFrame(() => (initial.label ? urlRef : labelRef).current?.focus());
    return () => cancelAnimationFrame(id);
  }, [open, initial.label, initial.url]);
  const clean = url.trim();
  const bad = clean !== '' && !/^(https?:\/\/|mailto:|\/(?!\/)|#)/i.test(clean);
  return (
    <Dialog open={open} onClose={onClose} title={tr('ui.formattingToolbar.addLink')} className="dialog-confirm">
      <form
        className="stack link-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (!clean || bad) {
            urlRef.current?.focus();
            return;
          }
          onApply(label, clean);
        }}
      >
        <label className="field">
          <span className="field-label">{tr('ui.formattingToolbar.text')}</span>
          <input ref={labelRef} className="input" value={label} onChange={(e) => setLabel(e.target.value)} />
        </label>
        <label className="field">
          <span className="field-label">{tr('ui.formattingToolbar.webAddressUrl')}</span>
          <input ref={urlRef} className="input" type="text" inputMode="url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder={tr('ui.formattingToolbar.pasteOrTypeA')} aria-invalid={bad} />
          {bad && <span className="field-error">{tr('ui.formattingToolbar.startTheAddressWith')}</span>}
        </label>
        <div className="confirm-actions link-actions">
          {initial.existing && <button type="button" className="btn btn-ghost" onClick={onRemove}>{tr('ui.formattingToolbar.removeLink')}</button>}
          <button type="button" className="btn" onClick={onClose}>{tr('ui.formattingToolbar.cancel')}</button>
          <button type="submit" className="btn btn-primary" disabled={!clean || bad}>{initial.existing ? tr('ui.formattingToolbar.apply') : tr('ui.formattingToolbar.add')}</button>
        </div>
      </form>
    </Dialog>
  );
}
