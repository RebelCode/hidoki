import { trimTrailing } from '../services/content.ts';
import { decodeEntities } from '../services/link-preview.ts';
import { escapeStart, fence, joinInline, link, plain } from '../services/slack-format.ts';

// A WordPress.org topic's text, which anyone at all may have written, as Markdown for a post. It keeps
// paragraphs, lists, quotes, code and links. Everything else is escaped or dropped, so what they wrote
// can't mention or call anyone, load a picture, point at a thread here or hide where a link goes.

const TEXT_MAX = 2000;
// A new line takes room as well, so a thousand empty lines don't make a post a screen long.
const LINE_COST = 30;
const URL_MAX = 500;
const MAX_QUOTES = 3;
const SKIPPED = new Set(['script', 'style', 'template', 'iframe', 'object', 'svg', 'math', 'noscript', 'textarea', 'title', 'video', 'audio', 'select', 'button']);
const BLOCKS = new Set(['p', 'div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'blockquote', 'figure', 'figcaption', 'table', 'tr', 'hr', 'section', 'article', 'dl', 'dt', 'dd']);
// Control characters, and the ones that can't be seen or that change the order text is shown in. The
// flags of England, Scotland and Wales are a black flag and a short code in tag characters, which can
// hide any text elsewhere. So can variation selectors, which stay one at a time where they pick how an
// emoji or a Chinese character looks.
const UNSEEN = /(\u{1f3f4}[\u{e0030}-\u{e0039}\u{e0061}-\u{e007a}]{3,5}\u{e007f})|[\p{Cs}\0-\x08\x0b-\x1f\x7f-\x9f\xad\u{34f}\u{61c}\u{115f}\u{1160}\u{180e}\u{200b}\u{200e}\u{200f}\u{2028}-\u{202e}\u{2060}-\u{206f}\u{3164}\u{feff}\u{ffa0}\u{e0000}-\u{e007f}]|(?<!\p{Emoji})[\u{fe0e}\u{fe0f}]|(?<!\p{Script=Han})[\u{fe00}-\u{fe0d}\u{e0100}-\u{e01ef}]/gu;
const HREF = /\shref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i;

const visible = (text: string) => text.replace(/\r\n?/g, '\n').replace(UNSEEN, '$1');
// Slack's text has &, < and > written as entities, which plain and link read. This text is already read.
const unread = (text: string) => text.replaceAll('&', '&amp;');
// The slash is escaped in what could be the path of a thread here, or it would become a link to it.
export const typed = (text: string) => plain(unread(text)).replace(/\/(?=w\/\d)/g, '\\/');

export function oneLine(text: string, max: number): string {
  const line = visible(text).replace(/\s+/g, ' ').trim();
  return line.length > max ? `${cut(line, max - 1)}…` : line;
}

// Ends at a space when there's one close by, and never inside a character.
function cut(text: string, max: number): string {
  const kept = text.slice(0, max);
  const space = kept.lastIndexOf(' ');
  return visible(space > max - 40 ? kept.slice(0, space) : kept).trimEnd();
}

type Unit = { text: string; done?: boolean };
type List = { next: number | null };
// list is the one the block is an item of.
type Block = { text: string; quotes: number; list: List | null };

export function htmlToMarkdown(html: string, publicUrl: string, max = TEXT_MAX): string {
  const ownHost = new URL(publicUrl).host;
  const blocks: Block[] = [];
  let lines: string[] = [];
  let units: Unit[] = [];
  let quotes = 0;
  const lists: List[] = [];
  let marker = '';
  let anchor: { href: string | null; from: number } | null = null;
  let code: string[] | null = null;
  let left = max;
  let full = false;

  const say = (text: string, done = false) => void units.push({ text, done });
  const endLine = () => {
    // Text that follows text is read as one, or an address could be put together from its pieces.
    const joined: Unit[] = [];
    for (const u of units) {
      const last = joined.at(-1);
      if (last && !last.done && !u.done) last.text += u.text;
      else joined.push(u);
    }
    units = [];
    const line = joinInline(joined.map((u, i) => {
      if (u.done) return u.text;
      const text = u.text.replace(/\s+/g, ' ');
      return typed(i === 0 ? text.trimStart() : text);
    })).trim();
    if (line) lines.push(joined[0]!.done ? line : escapeStart(line));
  };
  const push = (text: string) => {
    blocks.push({ text: marker + text, quotes: Math.min(quotes, MAX_QUOTES), list: marker ? lists.at(-1) ?? null : null });
    marker = '';
  };
  const endBlock = () => {
    endAnchor();
    endLine();
    if (lines.length) push(lines.join('\n'));
    lines = [];
  };
  // What a link says, then its whole address, so it's plain where it goes.
  function endAnchor() {
    const a = anchor;
    anchor = null;
    if (!a?.href || full) return;
    const said = units.slice(a.from).map((u) => u.text).join('').trim();
    const address = link(unread(a.href), '');
    if (!said || bare(said) === bare(a.href)) {
      units.length = a.from;
      say(address, true);
    } else {
      say(' (');
      say(address, true);
      say(')');
    }
  }
  function endCode() {
    const text = code!.join('').replace(/^\n+/, '').trimEnd();
    code = null;
    marker = '';
    if (text) push(fence(text));
  }
  // The part of the text there's still room for.
  const take = (text: string): string => {
    if (text.length <= left) {
      left -= text.length;
      return text;
    }
    full = true;
    return `${cut(text, left)}…`;
  };
  const newLine = () => {
    left -= LINE_COST;
    if (left > 0) return;
    full = true;
    say('…');
  };
  // Where the next of each closing mark is, so one that never comes is looked for once.
  const found = new Map<string, number>();
  const next = (mark: string, from: number): number => {
    let at = found.get(mark);
    if (at === undefined || (at !== -1 && at < from)) {
      const re = new RegExp(mark, 'gi');
      re.lastIndex = from;
      at = re.exec(html)?.index ?? -1;
      found.set(mark, at);
    }
    return at;
  };

  for (let at = 0; at < html.length && !full;) {
    const lt = next('<[a-z/!]', at);
    const text = visible(decodeEntities(html.slice(at, lt === -1 ? html.length : lt)));
    if (code) code.push(take(text));
    else if (text) say(text.trim() ? take(text) : ' ');
    if (lt === -1) break;
    const comment = html.startsWith('<!--', lt);
    const gt = next(comment ? '-->' : '>', lt);
    if (gt === -1) break;
    at = gt + (comment ? 3 : 1);
    const tag = /^(\/?)([a-z][a-z0-9]*)/i.exec(html.slice(lt + 1, Math.min(gt, lt + 20)));
    if (!tag || full) continue;
    const closing = tag[1] === '/';
    const name = tag[2]!.toLowerCase();
    if (SKIPPED.has(name)) {
      const close = closing ? -1 : next(`</${name}`, at);
      if (close !== -1) at = close;
    } else if (name === 'pre') {
      if (closing && code) endCode();
      else if (!closing && !code) {
        endBlock();
        code = [];
      }
    } else if (code) {
      if (name === 'br') code.push('\n');
    } else if (name === 'br') {
      endAnchor();
      endLine();
      newLine();
    } else if (name === 'code') {
      const close = closing ? -1 : next('</code', at);
      const inner = close === -1 ? '' : visible(decodeEntities(html.slice(at, close).replace(/<[^<>]*>/g, ' '))).replace(/\s+/g, ' ').trim();
      // Only what reads the same outside code, so nothing depends on the backticks. The rest is text.
      if (!inner || typed(inner) !== inner) continue;
      say(`\`${take(inner)}\``, true);
      at = close;
    } else if (name === 'a') {
      endAnchor();
      if (!closing) anchor = { href: linkOf(html.slice(lt, gt), ownHost), from: units.length };
    } else if (BLOCKS.has(name)) {
      endBlock();
      if (!closing && blocks.length) newLine();
      if (name === 'ul' || name === 'ol') {
        if (closing) lists.pop();
        else lists.push({ next: name === 'ol' ? 1 : null });
      } else if (name === 'li') {
        const list = lists.at(-1);
        marker = closing ? '' : list?.next != null ? `${list.next++}. ` : '- ';
      } else if (name === 'blockquote') quotes = Math.max(0, quotes + (closing ? -1 : 1));
    }
  }
  if (code) endCode();
  endBlock();

  return blocks.map((b, i) => {
    const before = blocks[i - 1];
    const gap = !before ? '' : before.list && before.list === b.list && before.quotes === b.quotes ? '\n' : '\n\n';
    return gap + b.text.split('\n').map((l) => '> '.repeat(b.quotes) + l).join('\n');
  }).join('');
}

const bare = (address: string) => trimTrailing(address.toLowerCase().replace(/^https?:\/\//, ''), '/');

// The address a link goes to, as a browser would show it, or null for one that isn't worth showing or
// that a post here shouldn't have.
function linkOf(tag: string, ownHost: string): string | null {
  const m = HREF.exec(tag);
  const raw = visible(decodeEntities(m?.[1] ?? m?.[2] ?? m?.[3] ?? '')).trim();
  if (!/^https?:\/\//i.test(raw) || !URL.canParse(raw)) return null;
  const url = new URL(raw);
  if (url.username || url.password || url.host === ownHost || url.href.length > URL_MAX) return null;
  // Someone named in the forum, linked to their profile.
  if (url.host === 'wordpress.org' && url.pathname.startsWith('/support/users/')) return null;
  return url.href.replace(/[()[\]<>\\`]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

export const quote = (markdown: string) => markdown.split('\n').map((l) => (l ? `> ${l}` : '>')).join('\n');
