import MarkdownIt from 'markdown-it';
import { fileNameFromUrl, imageSrc, isTwistFile } from './files.ts';
import { t as tr } from '../i18n/index.ts';

const FILE_ICON = '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 3h8l4 4v14H6zM14 3v4h4"/></svg>';

export function fileChipHtml(href: string, name: string, kind: string): string {
  const e = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
  return `<a class="file-chip" href="${e(href)}" target="_blank" rel="noopener noreferrer">${FILE_ICON}<span class="file-chip-text"><span class="file-chip-kind">${e(kind)}</span><span class="file-chip-name">${e(name)}</span></span></a>`;
}

const md = new MarkdownIt({ html: false, linkify: true, breaks: true, typographer: false });

const SAFE_LINK = /^(https?:|mailto:|mention:\/\/|\/(?!\/)|#)/i;
const SAFE_IMAGE = /^(https?:|\/(?!\/)|blob:|data:image\/(png|gif|jpeg|webp);)/i;

md.validateLink = (url: string) => SAFE_LINK.test(url.trim()) || SAFE_IMAGE.test(url.trim());

const defaultLinkOpen = md.renderer.rules.link_open ?? ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));
const defaultLinkClose = md.renderer.rules.link_close ?? ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));

const INTERNAL_REF = /^\/w\/(\d+)\/ch\/(\d+)(?:\/t\/(\d+))?$/;

export interface RefTarget {
  kind: 'channel' | 'thread';
  ws: number;
  channelId: number;
  threadId?: number;
}

export function parseRef(href: string): RefTarget | null {
  const m = INTERNAL_REF.exec(href);
  if (!m) return null;
  return m[3] ? { kind: 'thread', ws: Number(m[1]), channelId: Number(m[2]), threadId: Number(m[3]) } : { kind: 'channel', ws: Number(m[1]), channelId: Number(m[2]) };
}

md.core.ruler.push('ref_cards', (state) => {
  const t = state.tokens;
  for (let i = 1; i < t.length - 1; i++) {
    if (t[i].type !== 'inline' || t[i - 1].type !== 'paragraph_open' || t[i + 1].type !== 'paragraph_close') continue;
    const kids = t[i].children ?? [];
    if (kids.length < 3 || kids[0].type !== 'link_open' || kids[kids.length - 1].type !== 'link_close') continue;
    if (!kids.slice(1, -1).every((k) => k.type === 'text' || k.type === 'code_inline')) continue;
    const ref = parseRef(String(kids[0].attrGet('href') ?? ''));
    if (ref) kids[0].meta = { ref };
  }
});

md.renderer.rules.link_open = (tokens, idx, options, env, self) => {
  const token = tokens[idx];
  const href = String(token.attrGet('href') ?? '');
  const ref = (token.meta as { ref?: RefTarget } | null)?.ref;
  if (ref) {
    (env as { refDepth?: number }).refDepth = 1;
    const data = `data-ref="${ref.kind}" data-ch="${ref.channelId}"` + (ref.threadId ? ` data-t="${ref.threadId}"` : '');
    return `<a class="ref-card" href="${md.utils.escapeHtml(href)}" ${data}><span class="ref-card-icon" aria-hidden="true"></span><span class="ref-card-body"><span class="ref-card-title">`;
  }
  const m = /^mention:\/\/(user|group)\/(\d+)$/.exec(href);
  if (m) {
    (env as { mentionDepth?: number }).mentionDepth = 1;
    const self = m[1] === 'user' && (env as { selfId?: number }).selfId === Number(m[2]);
    return `<span class="mention${self ? ' is-self' : ''}" data-kind="${m[1]}" data-id="${m[2]}">@`;
  }
  if (/^https?:/i.test(href)) {
    token.attrSet('target', '_blank');
    token.attrSet('rel', 'noopener noreferrer');
  }
  return defaultLinkOpen(tokens, idx, options, env, self);
};

md.renderer.rules.link_close = (tokens, idx, options, env, self) => {
  const e = env as { mentionDepth?: number; refDepth?: number };
  if (e.mentionDepth) {
    e.mentionDepth = 0;
    return '</span>';
  }
  if (e.refDepth) {
    e.refDepth = 0;
    return '</span><span class="ref-card-meta"></span></span></a>';
  }
  return defaultLinkClose(tokens, idx, options, env, self);
};

md.renderer.rules.image = (tokens, idx) => {
  const token = tokens[idx];
  const raw = String(token.attrGet('src') ?? '');
  if (isTwistFile(raw)) return fileChipHtml(raw, token.content || fileNameFromUrl(raw), tr('lib.markdown.imageFromTwist'));
  const proxied = imageSrc(raw);
  const src = md.utils.escapeHtml(proxied);
  const alt = md.utils.escapeHtml(token.content);
  // The original stays on the element, so a broken image falls back to a link to it.
  const original = proxied === raw ? '' : ` data-src="${md.utils.escapeHtml(raw)}"`;
  return `<img src="${src}"${original} alt="${alt}" loading="lazy" decoding="async">`;
};

const defaultFence = md.renderer.rules.fence!;
md.renderer.rules.fence = (tokens, idx, options, env, self) =>
  '<div class="code-block">' + defaultFence(tokens, idx, options, env, self) + '</div>';

export function quoteBlock(text: string): string {
  const body = text.replace(/\r\n?/g, '\n').trim();
  return body ? body.split('\n').map((l) => '> ' + l).join('\n') + '\n\n' : '';
}

// plain: no bare-URL autolinking (a summary the model wrote can't turn a domain or address into a link).
export function renderMarkdown(content: string, selfId?: number, plain = false): string {
  if (!plain) return md.render(content ?? '', { selfId });
  md.disable('linkify');
  try {
    return md.render(content ?? '', { selfId });
  } finally {
    md.enable('linkify');
  }
}
