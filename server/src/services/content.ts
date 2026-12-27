export function httpUrl(u: unknown): string | null {
  if (typeof u !== 'string') return null;
  try {
    return ['http:', 'https:'].includes(new URL(u).protocol) ? u : null;
  } catch {
    return null;
  }
}

// The text without any of these characters at its end. /[…]+$/ tries again from every one of them.
export function trimTrailing(text: string, chars: string): string {
  let end = text.length;
  while (end > 0 && chars.includes(text[end - 1]!)) end--;
  return text.slice(0, end);
}

export const isHttpUrl = (u: unknown): u is string => httpUrl(u) !== null;

// Markdown's backslash escapes and the entities it decodes stand for plain characters (an escaped summary
// stores "v2\.1 \(Friday\) &amp; more"). They're swapped for placeholders before the syntax is stripped, so an
// escaped character never starts a link, tag or emphasis, and put back as the characters at the end. Code
// keeps its backslashes and entities, as markdown renders them.
const ESCAPED = /(```[\s\S]*?```|`[^`\n]*`)|\\([!-/:-@[-`{-~])|&(#\d{1,7}|#x[0-9a-f]{1,6}|amp|lt|gt|quot|apos|nbsp);/gi;
const NAMED_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\xa0' };
const HELD = /\0([0-9a-f]{1,6})\0/g;

function entityChar(name: string): string | null {
  if (name[0] !== '#') return NAMED_ENTITIES[name.toLowerCase()] ?? null;
  const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : Number(name.slice(1));
  return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : null;
}

function holdEscapes(markdown: string): string {
  return markdown.replace(/\0/g, '').replace(ESCAPED, (whole, code: string | undefined, punct: string | undefined, entity: string | undefined) => {
    if (code) return code;
    const ch = punct ?? entityChar(entity!);
    return ch === null ? whole : `\0${ch.codePointAt(0)!.toString(16)}\0`;
  });
}

const releaseEscapes = (text: string) => text.replace(HELD, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)));

// Markdown with its escapes and entities resolved and nothing else changed.
export function unescapeMarkdown(markdown: string): string {
  return releaseEscapes(holdEscapes(markdown));
}

// Reading markdown's syntax. A regex like /\[([^\]]*)\]/ looks for its end again from every "[", so a post
// of 100,000 of them held up the server for seconds. These read a text once, front to back.

// Where a character or pattern next appears at or after a position. Positions must not go backwards:
// the last answer is kept, so asking again before it's passed costs nothing.
export function nextIn(text: string, what: string | RegExp): (from: number) => number {
  let at = -2;
  return (from) => {
    if (at === -1 || at >= from) return at;
    if (typeof what === 'string') return (at = text.indexOf(what, from));
    what.lastIndex = from;
    return (at = what.exec(text)?.index ?? -1);
  };
}

// Replaces `[text](target)` (or, with `![`, an image). targetEnd is given the place where the target
// starts and returns the place after its closing bracket, or -1 when it isn't one.
export function replaceLinks(text: string, open: '[' | '![', targetEnd: (at: number) => number, replace: (name: string, target: string, whole: string) => string): string {
  let out = '';
  let kept = 0;
  for (let i = text.indexOf(open); i !== -1;) {
    const close = text.indexOf(']', i + open.length);
    if (close === -1) break;
    const end = text[close + 1] === '(' ? targetEnd(close + 2) : -1;
    if (end !== -1) {
      out += text.slice(kept, i) + replace(text.slice(i + open.length, close), text.slice(close + 2, end), text.slice(i, end));
      kept = end;
    }
    // Every opener before this "]" ends at it too, so when this one isn't a link none of them is.
    i = text.indexOf(open, end === -1 ? close + 1 : end);
  }
  return out + text.slice(kept);
}

// A targetEnd for targets a sticky pattern matches, closing bracket included.
export function targetLike(text: string, pattern: RegExp): (at: number) => number {
  return (at) => {
    pattern.lastIndex = at;
    return pattern.test(text) ? pattern.lastIndex : -1;
  };
}

// A targetEnd for any target: up to the next closing bracket.
function anyTarget(text: string): (at: number) => number {
  const next = nextIn(text, ')');
  return (at) => {
    const close = next(at);
    return close === -1 ? -1 : close + 1;
  };
}

const mentionTarget = (text: string) => targetLike(text, /mention:\/\/(?:user|group)\/\d+\)/y);

// ```lang\ncode``` becomes its code.
function replaceFences(text: string): string {
  let out = '';
  let kept = 0;
  for (let i = text.indexOf('```'); i !== -1; i = text.indexOf('```', kept)) {
    const line = text.indexOf('\n', i + 3);
    const close = line === -1 ? -1 : text.indexOf('```', line + 1);
    if (close === -1) break;
    out += text.slice(kept, i) + text.slice(line + 1, close);
    kept = close + 3;
  }
  return out + text.slice(kept);
}

export function stripTags(text: string): string {
  const open = /<\/?[a-z]/gi;
  let out = '';
  let kept = 0;
  for (let m = open.exec(text); m; m = open.exec(text)) {
    const close = text.indexOf('>', open.lastIndex);
    if (close === -1) break;
    out += text.slice(kept, m.index);
    open.lastIndex = kept = close + 1;
  }
  return out + text.slice(kept);
}

// *text* and _text_ on one line, with no letter or digit just outside the marks and no space just
// inside them, become their text.
function stripEmphasis(text: string): string {
  const closer = nextIn(text, /(?<=\S)[*_](?=\W|$)/g);
  const lineEnd = nextIn(text, /[\n\r\u2028\u2029]/g);
  let out = '';
  let kept = 0;
  for (let i = 0; i < text.length - 2; i++) {
    if (text[i] !== '*' && text[i] !== '_') continue;
    if (i > 0 && (i === kept || /\w/.test(text[i - 1]!))) continue;
    if (/\s/.test(text[i + 1]!)) continue;
    const line = lineEnd(i + 2);
    let close = closer(i + 3);
    if (close === -1 || (line !== -1 && line < close)) {
      // Nothing further on: one character between the marks, or not emphasis.
      close = i + 2;
      if (!/^[*_](?:\W|$)/.test(text.slice(close, close + 2))) continue;
    }
    out += text.slice(kept, i) + text.slice(i + 1, close);
    kept = close + 1;
    i = close;
  }
  return out + text.slice(kept);
}

export function plainText(markdown: string): string {
  let text = replaceFences(holdEscapes(markdown));
  text = replaceLinks(text, '[', mentionTarget(text), (name) => `@${name}`);
  text = replaceLinks(text, '![', anyTarget(text), (name) => name);
  text = replaceLinks(text, '[', anyTarget(text), (name) => name);
  text = stripTags(text)
    .replace(/^\s{0,3}(#{1,6}|>+|[-*+]|\d+[.)])\s+/gm, '')
    .replace(/(\*\*|__|~~|`)(.+?)\1/g, '$2');
  return releaseEscapes(stripEmphasis(text)).replace(/\s+/g, ' ').trim();
}

// Markdown without the lines that hold only these links, however they're separated. A line that says
// something else as well stays whole, and so does a text with nothing else in it.
export function withoutLinkLines(markdown: string, links: readonly { label: string; url: string }[]): string {
  if (!links.length) return markdown;
  const known = new Set(links.map((l) => `${l.label}\n${l.url}`));
  const kept = markdown.split('\n').filter((line) => {
    let found = false;
    const rest = replaceLinks(line, '[', anyTarget(line), (name, target, whole) => {
      if (!known.has(`${unescapeMarkdown(name)}\n${target.slice(0, -1)}`)) return whole;
      found = true;
      return '';
    });
    return !found || /[^\s·|,-]/.test(rest);
  }).join('\n');
  return kept.trim() ? kept : markdown;
}

export function attachmentSummary(attachmentsJson: string | null | undefined): { fileName: string; mime: string }[] {
  let items: unknown;
  try {
    items = JSON.parse(attachmentsJson || '[]');
  } catch {
    return [];
  }
  if (!Array.isArray(items)) return [];
  return items.map((a: { fileName?: unknown; mime?: unknown }) => ({
    fileName: typeof a?.fileName === 'string' ? a.fileName : '',
    mime: typeof a?.mime === 'string' ? a.mime : 'application/octet-stream',
  }));
}

export function snippet(markdown: string, max = 140): string {
  const text = plainText(markdown);
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

const HTML_ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => HTML_ESCAPES[ch]!);
}
