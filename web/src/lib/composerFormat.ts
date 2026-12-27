export interface Sel {
  text: string;
  start: number;
  end: number;
}

export type LineFormat = 'h1' | 'h2' | 'ul' | 'ol' | 'quote';

const lineStart = (text: string, i: number) => text.lastIndexOf('\n', i - 1) + 1;
const lineEnd = (text: string, i: number) => {
  const n = text.indexOf('\n', i);
  return n === -1 ? text.length : n;
};

export function replaceRange(sel: Sel, from: number, to: number, insert: string, selStart = from + insert.length, selEnd = selStart): Sel {
  return { text: sel.text.slice(0, from) + insert + sel.text.slice(to), start: selStart, end: selEnd };
}

export function wrapSelection(sel: Sel, mark: string, placeholder: string): Sel {
  const { text, start, end } = sel;
  const m = mark.length;
  const single = mark.length === 1;
  const outer = text.slice(start - m, start) === mark && text.slice(end, end + m) === mark;
  const stricter = !single || (text[start - 2] !== mark && text[end + 1] !== mark);
  if (outer && stricter && start !== end) return replaceRange(sel, start - m, end + m, text.slice(start, end), start - m, end - m);
  const inner = end - start >= 2 * m + 1 && text.slice(start, start + m) === mark && text.slice(end - m, end) === mark && (!single || text[start + 1] !== mark);
  if (inner) return replaceRange(sel, start, end, text.slice(start + m, end - m), start, end - 2 * m);
  if (start === end) return replaceRange(sel, start, end, mark + placeholder + mark, start + m, start + m + placeholder.length);
  const body = text.slice(start, end);
  return replaceRange(sel, start, end, mark + body + mark, start + m, end + m);
}

export function toggleCode(sel: Sel, placeholder = 'code'): Sel {
  const body = sel.text.slice(sel.start, sel.end);
  if (!body.includes('\n')) return wrapSelection(sel, '`', placeholder);
  return codeBlock(sel);
}

export function codeBlock(sel: Sel, placeholder = 'code'): Sel {
  const { text, start, end } = sel;
  const body = text.slice(start, end);
  const fenced = /^```\n[\s\S]*\n```$/.test(body);
  if (fenced) {
    const inner = body.slice(4, -4);
    return replaceRange(sel, start, end, inner, start, start + inner.length);
  }
  const before = start === 0 || text[start - 1] === '\n' ? '' : '\n';
  const after = end === text.length || text[end] === '\n' ? '' : '\n';
  const inner = body || placeholder;
  const ins = before + '```\n' + inner + '\n```' + after;
  const s = start + before.length + 4;
  return replaceRange(sel, start, end, ins, s, s + inner.length);
}

const PREFIX: Record<LineFormat, RegExp> = {
  h1: /^# /,
  h2: /^## /,
  ul: /^[-*+] /,
  ol: /^\d+\. /,
  quote: /^> ?/,
};
const ANY_HEADING = /^#{1,6} /;

export function toggleLines(sel: Sel, kind: LineFormat): Sel {
  const { text, start, end } = sel;
  const from = lineStart(text, start);
  const to = lineEnd(text, end > start && text[end - 1] === '\n' ? end - 1 : end);
  const lines = text.slice(from, to).split('\n');
  const nonEmpty = lines.filter((l) => l.trim() !== '' || lines.length === 1);
  const allOn = nonEmpty.length > 0 && nonEmpty.every((l) => PREFIX[kind].test(l));
  let n = 0;
  const out = lines.map((l) => {
    if (allOn) return l.replace(PREFIX[kind], '');
    if (l.trim() === '' && lines.length > 1) return l;
    n++;
    const bare = kind === 'h1' || kind === 'h2' ? l.replace(ANY_HEADING, '') : kind === 'ul' ? l.replace(PREFIX.ul, '') : kind === 'ol' ? l.replace(PREFIX.ol, '') : l.replace(PREFIX.quote, '');
    const p = kind === 'h1' ? '# ' : kind === 'h2' ? '## ' : kind === 'ul' ? '- ' : kind === 'ol' ? n + '. ' : '> ';
    return p + bare;
  });
  const joined = out.join('\n');
  const next = replaceRange(sel, from, to, joined, from, from + joined.length);
  if (start === end) {
    const caret = Math.min(Math.max(start + (joined.length - (to - from)), from), from + joined.length);
    return { ...next, start: caret, end: caret };
  }
  return next;
}

export function insertLink(sel: Sel, label: string, url: string): Sel {
  const text = label.trim() || url;
  const md = '[' + text.replace(/[[\]]/g, '') + '](' + url.trim().replace(/\)/g, '%29').replace(/\s/g, '%20') + ')';
  return replaceRange(sel, sel.start, sel.end, md);
}

export function insertImage(sel: Sel, name: string, url: string): Sel {
  const lead = sel.start > 0 && sel.text[sel.start - 1] !== '\n' ? '\n' : '';
  const md = lead + '![' + name.replace(/[[\]]/g, '') + '](' + url + ')\n';
  return replaceRange(sel, sel.start, sel.end, md);
}

export interface InlineImage {
  alt: string;
  url: string;
  from: number;
  to: number;
}

const IMAGE_LINE = /^!\[([^\]\n]*)\]\(((?:https?:\/\/|\/)[^)\s]+)\)$/;

// Images that sit on a line of their own, the way insertImage writes them.
export function inlineImages(text: string): InlineImage[] {
  const out: InlineImage[] = [];
  let from = 0;
  for (const line of text.split('\n')) {
    const m = IMAGE_LINE.exec(line);
    if (m) out.push({ alt: m[1], url: m[2], from, to: from + line.length });
    from += line.length + 1;
  }
  return out;
}

export function removeInlineImage(sel: Sel, image: InlineImage): Sel {
  const end = sel.text[image.to] === '\n' ? image.to + 1 : image.to;
  const text = sel.text.slice(0, image.from) + sel.text.slice(end);
  const shift = (n: number) => (n <= image.from ? n : n >= end ? n - (end - image.from) : image.from);
  return { text, start: shift(sel.start), end: shift(sel.end) };
}

export interface LinkAt {
  label: string;
  url: string;
  from: number;
  to: number;
}

export function linkAt(text: string, start: number, end: number): LinkAt | null {
  // Images match too and are skipped: Safari before 16.4 has no lookbehind to leave them out with.
  const re = /!?\[([^\]]*)\]\(([^)\s]*)\)/g;
  for (const m of text.matchAll(re)) {
    if (m[0].startsWith('!')) continue;
    const from = m.index!;
    const to = from + m[0].length;
    if (start >= from && end <= to) return { label: m[1], url: m[2], from, to };
  }
  return null;
}

export function removeLink(sel: Sel, link: LinkAt): Sel {
  return replaceRange(sel, link.from, link.to, link.label);
}

export function quoteBlock(text: string): string {
  return text.trim().split('\n').map((l) => '> ' + l).join('\n') + '\n\n';
}

export type FormatKey = 'bold' | 'italic' | 'strike' | 'code' | 'codeBlock' | 'h1' | 'h2' | 'ul' | 'ol' | 'quote' | 'link';

export function applyFormat(sel: Sel, key: Exclude<FormatKey, 'link'>): Sel {
  switch (key) {
    case 'bold': return wrapSelection(sel, '**', 'bold');
    case 'italic': return wrapSelection(sel, '*', 'italic');
    case 'strike': return wrapSelection(sel, '~~', 'strikethrough');
    case 'code': return toggleCode(sel);
    case 'codeBlock': return codeBlock(sel);
    default: return toggleLines(sel, key);
  }
}

type KeyEv = Parameters<typeof shortcutFor>[0];

export type ClipboardKey = 'copyMarkdown' | 'pastePlain';

/** Mod+Shift+C copies the selection (or the whole draft) as Markdown; Mod+Shift+V pastes it as plain text. */
export function clipboardKeyFor(e: KeyEv): ClipboardKey | null {
  if (!(e.metaKey || e.ctrlKey) || !e.shiftKey || e.altKey) return null;
  const k = e.key.toLowerCase();
  return k === 'c' ? 'copyMarkdown' : k === 'v' ? 'pastePlain' : null;
}

export const markdownToCopy = (sel: Sel): string => (sel.start === sel.end ? sel.text : sel.text.slice(sel.start, sel.end));

export function shortcutFor(e: { key: string; code?: string; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean }): FormatKey | null {
  if (!(e.metaKey || e.ctrlKey) || e.altKey) return null;
  const k = e.key.toLowerCase();
  if (!e.shiftKey) {
    if (k === 'b') return 'bold';
    if (k === 'i') return 'italic';
    if (k === 'k') return 'link';
    if (k === 'e') return 'code';
    return null;
  }
  if (k === 'x') return 'strike';
  if (k === 'e') return 'codeBlock';
  if (e.code === 'Digit1' || k === '1' || k === '!') return 'h1';
  if (e.code === 'Digit2' || k === '2' || k === '@') return 'h2';
  if (e.code === 'Digit7' || k === '7' || k === '&') return 'ol';
  if (e.code === 'Digit8' || k === '8' || k === '*') return 'ul';
  if (e.code === 'Digit9' || k === '9' || k === '(') return 'quote';
  return null;
}

const FENCE = /^\s*(```|~~~)/;
const RULE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;

// The textarea shows a bullet item's marker as a real bullet, as Twist's editor does. The swap keeps the length, so caret offsets are
// the same in both forms; the draft, the preview and what gets posted stay plain Markdown with "- " items. Code fences are left alone.
function mapListMarkers(text: string, from: RegExp, to: string): string {
  let fenced = false;
  return text.split('\n').map((line) => {
    if (FENCE.test(line)) {
      fenced = !fenced;
      return line;
    }
    return fenced || RULE.test(line) ? line : line.replace(from, '$1' + to + ' ');
  }).join('\n');
}

export const toDisplay = (markdown: string): string => mapListMarkers(markdown, /^(\s*)[-*+] /, '•');
export const fromDisplay = (shown: string): string => mapListMarkers(shown, /^(\s*)• /, '-');

type Field = { value: string; selectionStart: number; selectionEnd: number; setSelectionRange(start: number, end: number): void };

// After an edit, swaps a just-typed "- " for its bullet in the field itself, keeping the caret where it was, and returns the Markdown.
// Left to React, the controlled value would differ from the field and React would set it, which puts the caret at the very end.
export function syncDisplay(field: Field): string {
  const markdown = fromDisplay(field.value);
  const shown = toDisplay(markdown);
  if (shown !== field.value) {
    const { selectionStart, selectionEnd } = field;
    field.value = shown;
    field.setSelectionRange(selectionStart, selectionEnd);
  }
  return markdown;
}

function inFence(text: string, pos: number): boolean {
  let fenced = false;
  for (const line of text.slice(0, lineStart(text, pos)).split('\n')) if (FENCE.test(line)) fenced = !fenced;
  return fenced;
}

const LIST_ITEM = /^(\s*)([-*+]|(\d+)([.)])) /;

// Twist's Enter: a list item continues the list, an empty item ends it, and anywhere else it starts a new paragraph (a blank line in
// Markdown, so the gap shows while typing and the post renders separate paragraphs). Null leaves the textarea's own newline.
export function enterBreak(sel: Sel): Sel | null {
  const { text, start, end } = sel;
  if (start !== end || inFence(text, start)) return null;
  const from = lineStart(text, start);
  const line = text.slice(from, lineEnd(text, start));
  const m = LIST_ITEM.exec(line);
  if (m && start - from >= m[0].length) {
    if (line.slice(m[0].length).trim() === '') return replaceRange(sel, from, from + line.length, '\n');
    const marker = m[3] !== undefined ? String(Number(m[3]) + 1) + m[4] : m[2];
    return replaceRange(sel, start, start, '\n' + m[1] + marker + ' ');
  }
  if (m || text.slice(from, start).trim() === '' || /^\s*>/.test(line)) return null;
  return replaceRange(sel, start, start, '\n\n');
}

// Only absolute http(s) addresses are previewed: a relative or protocol-relative one would resolve against this app's own origin.
export function isRemoteImage(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}
