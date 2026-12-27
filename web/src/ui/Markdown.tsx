import { useEffect, useMemo, useRef, type MouseEvent } from 'react';
import { useNavigate } from 'react-router';
import { activeAway, awayLine } from '../lib/away.ts';
import { fileNameFromUrl } from '../lib/files.ts';
import { renderMarkdown } from '../lib/markdown.ts';
import { api } from '../api/client.ts';
import type { Channel, Id, Thread } from '../api/types.ts';
import { symbolEmoji, symbolIcon } from '../lib/channelSymbols.ts';
import { badgeText, userBadge } from './AiBadge.tsx';
import { channelColor, iconPath } from './Icon.tsx';
import { getState, useStore } from '../store/store.ts';
import { t } from '../i18n/index.ts';
import { t as tr } from '../i18n/index.ts';

const SVG = 'http://www.w3.org/2000/svg';


// A channel reference card shows the channel's icon or emoji in place of its # (CSS draws the #).
function paintChannelSymbol(box: HTMLElement, ch: Channel | undefined) {
  const icon = symbolIcon(ch?.symbol);
  const emoji = icon ? null : symbolEmoji(ch?.symbol);
  box.replaceChildren();
  box.style.color = '';
  delete box.dataset.symbol;
  if (!ch || (!icon && !emoji)) return;
  box.dataset.symbol = icon ? 'icon' : 'emoji';
  if (emoji) {
    box.textContent = emoji;
    return;
  }
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  for (const [k, v] of Object.entries({ class: 'icon', viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.8', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' })) svg.setAttribute(k, v);
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', iconPath(icon!) ?? '');
  svg.append(path);
  box.append(svg);
  box.style.color = channelColor(ch);
}

export const referenceText = {
  members: (n: number) => t('members.count', { count: n }),
  followers: (n: number) => t('followers.count', { count: n }),
  threadBy: (name: string) => t('ui.markdown.threadBy', { name }),
};

const threadCache = new Map<Id, Promise<Thread>>();
function cachedThread(id: Id): Promise<Thread> {
  let p = threadCache.get(id);
  if (!p) {
    p = api.thread(id);
    p.catch(() => threadCache.delete(id));
    threadCache.set(id, p);
  }
  return p;
}

function replaceBroken(img: HTMLImageElement) {
  const src = img.dataset.src || (img.getAttribute('src') ?? '');
  const chip = document.createElement(/^(https?:|\/(?!\/))/i.test(src) ? 'a' : 'span');
  chip.className = 'file-chip';
  if (chip instanceof HTMLAnchorElement) {
    chip.href = src;
    chip.target = '_blank';
    chip.rel = 'noopener noreferrer';
  }
  const icon = document.createElementNS(SVG, 'svg');
  icon.setAttribute('class', 'icon');
  icon.setAttribute('viewBox', '0 0 24 24');
  icon.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(SVG, 'path');
  path.setAttribute('d', tr('ui.markdown.m63h8l44v14h6zm143v4h4'));
  path.setAttribute('fill', 'none');
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '1.8');
  icon.append(path);
  const text = document.createElement('span');
  text.className = 'file-chip-text';
  const kind = document.createElement('span');
  kind.className = 'file-chip-kind';
  kind.textContent = tr('ui.markdown.image');
  const name = document.createElement('span');
  name.className = 'file-chip-name';
  name.textContent = img.getAttribute('alt') || fileNameFromUrl(src);
  text.append(kind, name);
  chip.append(icon, text);
  img.replaceWith(chip);
}

export function Markdown({ content, plain = false }: { content: string; plain?: boolean }) {
  const meId = useStore((s) => s.me?.id);
  const html = useMemo(() => renderMarkdown(content, meId, plain), [content, meId, plain]);
  const ref = useRef<HTMLDivElement>(null);
  const navigate = useNavigate();
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const { users, channels, threads } = getState();
    const nowSec = Date.now() / 1000;
    el.querySelectorAll<HTMLElement>('.mention[data-kind="user"][data-id]').forEach((m) => {
      const u = users[Number(m.dataset.id)];
      m.setAttribute('role', 'button');
      m.tabIndex = 0;
      const away = activeAway(u?.away, nowSec);
      m.classList.toggle('is-away', !!away);
      const badge = userBadge(u);
      m.classList.toggle('is-ai', badge === 'ai');
      if (badge) m.dataset.badge = badgeText(badge);
      else delete m.dataset.badge;
      if (away) m.title = awayLine(away, u?.timezone);
      else m.removeAttribute('title');
    });
    let live = true;
    el.querySelectorAll<HTMLElement>('a.ref-card[data-ref]').forEach((card) => {
      const meta = card.querySelector<HTMLElement>('.ref-card-meta');
      if (!meta) return;
      if (card.dataset.ref === 'channel') {
        const ch = channels[Number(card.dataset.ch)];
        const n = ch?.memberIds?.length;
        meta.textContent = n === undefined ? '' : referenceText.members(n);
        const box = card.querySelector<HTMLElement>('.ref-card-icon');
        if (box) paintChannelSymbol(box, ch);
        return;
      }
      const id = Number(card.dataset.t);
      const fill = (t: Thread) => {
        if (!live) return;
        const by = getState().users[t.creator]?.name;
        meta.textContent = [by ? referenceText.threadBy(by) : '', referenceText.followers(t.participants?.length ?? 0)].filter(Boolean).join(' · ');
      };
      const have = threads[id];
      if (have) fill(have);
      else void cachedThread(id).then(fill, () => undefined);
    });
    return () => {
      live = false;
    };
  }, [html]);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.querySelectorAll('img').forEach((img) => {
      if (img.complete && img.naturalWidth === 0 && img.getAttribute('src')) replaceBroken(img);
    });
    const onError = (e: Event) => {
      if (e.target instanceof HTMLImageElement && el.contains(e.target)) replaceBroken(e.target);
    };
    el.addEventListener('error', onError, true);
    return () => el.removeEventListener('error', onError, true);
  }, [html]);
  const onClick = (e: MouseEvent<HTMLDivElement>) => {
    const a = (e.target as HTMLElement).closest('a');
    const href = a?.getAttribute('href');
    if (!a || !href || e.metaKey || e.ctrlKey || e.shiftKey) return;
    if (href.startsWith('/') && !href.startsWith('//') && !href.startsWith('/api/')) {
      e.preventDefault();
      navigate(href);
    }
  };
  return <div ref={ref} className="md" onClick={onClick} dangerouslySetInnerHTML={{ __html: html }} />;
}
