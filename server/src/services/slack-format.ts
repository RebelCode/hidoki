import { snippet, trimTrailing } from './content.ts';
import { parseMentions } from './mentions.ts';

// What Slack's incoming webhooks take (text, attachments and blocks, written in its mrkdwn), as Markdown.
// The tools that post it paste in comments and names from outside the team unescaped, so everything that
// isn't one of Slack's own marks is escaped: it shows as it was typed, and mentions nobody.

type Json = Record<string, unknown>;
type Chunk = { md: string; heading?: 'header' | 'title'; linked?: boolean; divider?: boolean };
// body leaves out the heading the title was taken from.
export type SlackPost = { title: string; content: string; body: string };

const TITLE_LENGTH = 100;
// :rocket: and the like, which would be read out as a word in a title.
const SHORTCODE = /(^|[\s*_]):[a-z+-][\w+-]*:(?=\s|$)/gi;

const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');
// PHP writes a list with a gap in its keys as an object.
const objects = (v: unknown): Json[] => (Array.isArray(v) ? v : isObject(v) ? Object.values(v) : []).filter(isObject);
const textLines = (text: string) => text.replace(/\r\n?/g, '\n').split('\n').map((l) => l.trim());
const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();

const ENTITIES: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>' };
const decode = (text: string) => text.replace(/&(?:amp|lt|gt);/g, (e) => ENTITIES[e]!);
// An address in the text is escaped too: read as a link, it would take the escape that comes after it.
const escape = (text: string) => text.replace(/[\\`[\]<>]|&(?=#?\w+;)|:(?=\/\/)/g, '\\$&');
// What Markdown reads only at the start of a line: headings, lists, rules and tables.
export const escapeStart = (line: string) => line.replace(/^(?:[#+=|-]|:(?=-))/, '\\$&').replace(/^(\d{1,9})([.)])(?=\s|$)/, '$1\\$2');

// An address that can stand between a link's brackets, or null when it isn't one a post may link to.
function address(raw: string, schemes = /^(?:https?:\/\/|mailto:)/i): string | null {
  const url = decode(raw).trim();
  if (!schemes.test(url) || !URL.canParse(url)) return null;
  return new URL(url).href
    .replace(/[\s<>()\\`]/g, (c) => `%${c.charCodeAt(0).toString(16).padStart(2, '0')}`)
    .replace(/&(?=#?\w+;)/g, '\\&');
}

export function link(url: string, label: string): string {
  const href = address(url);
  return href ? `[${label || shown(url)}](${href})` : label;
}

function shown(url: string): string {
  const text = plain(url).replace('\\://', '://');
  return text.includes('\\') ? plain(url) : text;
}

function image(url: unknown, alt: string): string {
  const src = address(str(url), /^https?:\/\//i);
  return src ? `![${name(alt)}](${src})` : '';
}

// What's between < and >: a link, or a person, channel, group or date, which comes out as its name.
// Anything else was typed.
function angled(inner: string): { url?: string; label: string } | null {
  const bar = inner.indexOf('|');
  const target = (bar < 0 ? inner : inner.slice(0, bar)).trim();
  const label = bar < 0 ? '' : inner.slice(bar + 1).trim();
  if (address(target)) return { url: target, label };
  if (/^[@#!]\w+$/.test(target)) return { label: (target[0] === '#' ? '#' : '@') + (label.replace(/^[@#]/, '') || target.slice(1)) };
  if (target.startsWith('!subteam^')) return { label: `@${label.replace(/^@/, '') || 'group'}` };
  return label && /^(?:!date\^|[a-z][a-z\d+.-]*:)/i.test(target) ? { label } : null;
}

const MARKS = new Map([['*', '**'], ['_', '_'], ['~', '~~']]);
const WORD = /[\p{L}\p{N}]/u;

// Two parts can make up something neither has: "!" in front of a link, an image, and "https:" in front of
// "//", an address, which would take the escape or the backtick that comes after it.
export const joinInline = (parts: string[]) =>
  parts.filter(Boolean).map((text, i, all) => {
    const said = text.startsWith('/') && /[:/]$/.test(all[i - 1] ?? '') ? `\\${text}` : text;
    return said.endsWith('!') && all[i + 1]?.startsWith('[') ? `${said.slice(0, -1)}\\!` : said;
  }).join('');

type Unit = { text: string; done?: boolean };

// Slack's marks count only around whole words, on one line. One that doesn't is escaped.
function joinUnits(units: Unit[], marks: boolean): string {
  const out: string[] = [];
  const open = new Map<string, number>();
  units.forEach(({ text, done }, i) => {
    if (done || !MARKS.has(text)) {
      out.push(done ? text : escape(decode(text)));
      return;
    }
    const before = i === 0 ? ' ' : units[i - 1]!.done ? '.' : units[i - 1]!.text.at(-1)!;
    const after = i === units.length - 1 ? ' ' : units[i + 1]!.done ? '.' : units[i + 1]!.text[0]!;
    out.push(text === '_' && /\w/.test(before) && /\w/.test(after) ? '_' : `\\${text}`);
    if (!marks) return;
    const from = open.get(text);
    if (from !== undefined && i > from + 1 && !/\s/.test(before) && !WORD.test(after)) {
      out[from] = out[i] = MARKS.get(text)!;
      for (const [mark, at] of open) if (at >= from) open.delete(mark);
    } else if (from === undefined && !/\s/.test(after) && !WORD.test(before)) open.set(text, i);
  });
  return joinInline(out);
}

const URL_TEXT = /https?:\/\/(?:(?!&[lg]t;)[^\s<>`])+/.source;
const TOKENS = { mrkdwn: `${/`([^`\n]+)`|<([^<>\n]*)>/.source}|${URL_TEXT}`, plain: URL_TEXT };

// One line: as mrkdwn, or as plain text, where only addresses mean anything.
function inline(line: string, as: 'mrkdwn' | 'plain', links = true): string {
  const units: Unit[] = [];
  const typed = (text: string) => {
    for (const t of text.split(/([*_~])/)) if (t) units.push({ text: t });
  };
  const token = new RegExp(TOKENS[as], 'gi');
  let kept = 0;
  for (let m = token.exec(line); m; m = token.exec(line)) {
    const [whole, code, inner] = m;
    let end = token.lastIndex;
    let text: string | null = null;
    if (code !== undefined) text = `\`${codeText(code)}\``;
    else if (inner !== undefined) {
      const a = angled(inner);
      if (a?.url === undefined) text = a && plain(a.label);
      else {
        const label = inline(a.label, 'mrkdwn', false);
        text = links ? link(a.url, label) : label || plain(a.url);
      }
      if (text === null) token.lastIndex = m.index + 1;
    } else if (links) {
      const url = trimTrailing(whole, `.,;:!?'"*_~${whole.includes('(') ? '' : ')]}'}`);
      if (address(url)) {
        text = link(url, '');
        token.lastIndex = end = m.index + url.length;
      }
    }
    if (text === null) continue;
    typed(line.slice(kept, m.index));
    units.push({ text, done: true });
    kept = end;
  }
  typed(line.slice(kept));
  return joinUnits(units, as === 'mrkdwn');
}

// Text with no marks and no links, for a label or a name.
export function plain(text: string): string {
  return joinUnits(text.split(/([*_~])/).filter(Boolean).map((t) => ({ text: t })), false);
}

const codeText = (code: string) => decode(code.replace(/<([^<>\n]*)>/g, (whole, inner: string) => {
  const a = angled(inner);
  return a ? a.label || a.url! : whole;
}));

export function fence(code: string): string {
  const ticks = '`'.repeat((code.match(/`+/g) ?? []).reduce((most, run) => Math.max(most, run.length + 1), 3));
  return `${ticks}\n${code}\n${ticks}`;
}

const plainText = (text: string) => textLines(text).map((l) => escapeStart(inline(l, 'plain'))).join('\n').trim();

// Lines of text, lists and quotes. A blank line goes between two kinds, or Markdown would run them together.
function paragraphs(text: string): string {
  const out: string[] = [];
  let last = '';
  let quoteRest = false;
  for (const line of textLines(text)) {
    const mark: string = quoteRest ? '' : /^(?:(?:>|&gt;){3}|>|&gt;)/.exec(line)?.[0] ?? '';
    const quoted = quoteRest || mark !== '';
    quoteRest ||= mark.length > 4 || mark === '>>>';
    const said = line.slice(mark.length).trim();
    const bullet = /^[•◦▪*-]\s+(?=\S)/.exec(said)?.[0] ?? '';
    const kind = said && (quoted ? 'quote ' : '') + (bullet ? 'list' : 'text');
    if (out.length && kind && kind !== last) out.push(quoted && last.startsWith('quote') ? '>' : '');
    last = kind || (quoted ? 'quote' : 'blank');
    if (kind) out.push((quoted ? '> ' : '') + (bullet ? '- ' : '') + escapeStart(inline(said.slice(bullet.length), 'mrkdwn')));
  }
  return out.join('\n');
}

function mrkdwn(text: string): string {
  const parts = text.replace(/\r\n?/g, '\n').split('```');
  // One that is never closed is text.
  if (parts.length % 2 === 0) {
    const rest = parts.pop()!;
    parts[parts.length - 1] += `\`\`\`${rest}`;
  }
  return parts.map((part, i) => {
    if (i % 2 === 0) return paragraphs(part);
    const code = codeText(part).replace(/^\n|\n$/g, '');
    return code.trim() && fence(code);
  }).filter(Boolean).join('\n\n');
}

const textObject = (v: unknown) => (isObject(v) ? (v.type === 'plain_text' ? plainText : mrkdwn)(str(v.text)) : '');
const name = (v: unknown) => plain(oneLine(str(v)));
const bold = (text: string) => `**${name(text)}**`;

// Short values on lines of their own, longer ones as paragraphs.
function stack(values: string[]): string {
  const said = values.filter(Boolean);
  return said.join(said.some((v) => /\n|^(?:- |> |```)/.test(v)) ? '\n\n' : '\n');
}

function buttons(elements: unknown): string {
  return objects(elements)
    .map((b) => (b.type === 'button' && address(str(b.url)) ? link(str(b.url), name(isObject(b.text) ? b.text.text : b.text)) : ''))
    .filter(Boolean).join(' · ');
}

function styled(text: string, style: unknown): string {
  const said = text.trim();
  if (!said || !isObject(style)) return plain(text);
  let md = style.code && !said.includes('`') ? `\`${said}\`` : plain(said);
  if (style.strike) md = `~~${md}~~`;
  if (style.italic) md = `_${md}_`;
  if (style.bold) md = `**${md}**`;
  const at = text.indexOf(said);
  return text.slice(0, at) + md + text.slice(at + said.length);
}

function richText(elements: unknown): string {
  return joinInline(objects(elements).map((el) => {
    switch (el.type) {
      case 'text': return str(el.text).split(/\r\n?|\n/).map((l) => styled(l, el.style)).join('\n');
      case 'link': return link(str(el.url), name(el.text)) || name(el.text);
      case 'user': return name(`@${str(el.user_id)}`);
      case 'usergroup': return '@group';
      case 'broadcast': return name(`@${str(el.range)}`);
      case 'channel': return name(`#${str(el.channel_id)}`);
      case 'emoji': return name(`:${str(el.name)}:`);
      case 'date': return name(el.fallback);
      default: return '';
    }
  }));
}

function richBlock(el: Json): string {
  const lines = (elements: unknown) => richText(elements).split('\n').map((l) => escapeStart(l.trim()));
  switch (el.type) {
    case 'rich_text_section': return lines(el.elements).join('\n').trim();
    case 'rich_text_quote': return lines(el.elements).map((l) => `> ${l}`.trim()).join('\n');
    case 'rich_text_preformatted': return fence(objects(el.elements).map((e) => str(e.text) || str(e.url)).join('').replace(/\r\n?/g, '\n'));
    case 'rich_text_list': return objects(el.elements)
      .map((item) => lines(item.elements).filter(Boolean).join(' ')).filter(Boolean)
      .map((item, i) => (el.style === 'ordered' ? `${i + 1}. ${item}` : `- ${item}`)).join('\n');
    default: return '';
  }
}

function blockChunk(b: Json): Chunk {
  switch (b.type) {
    case 'header': {
      const text = isObject(b.text) ? str(b.text.text) : '';
      return { md: text.trim() && bold(text), heading: 'header' };
    }
    case 'section': {
      const extra = isObject(b.accessory) ? b.accessory : {};
      return { md: [
        textObject(b.text),
        stack(objects(b.fields).map(textObject)),
        extra.type === 'image' ? image(extra.image_url, str(extra.alt_text)) : buttons([extra]),
      ].filter(Boolean).join('\n\n') };
    }
    case 'context': return { md: stack(objects(b.elements).map(textObject)) };
    case 'image': return { md: image(b.image_url, str(isObject(b.title) ? b.title.text : '') || str(b.alt_text)) };
    case 'actions': return { md: buttons(b.elements) };
    case 'rich_text': return { md: objects(b.elements).map(richBlock).filter(Boolean).join('\n\n') };
    case 'divider': return { md: '---', divider: true };
    default: return { md: '' };
  }
}

function field(f: Json): string {
  const title = oneLine(str(f.title));
  const value = mrkdwn(str(f.value));
  if (!title || !value) return title ? bold(title) : value;
  const label = bold(/[:?!.]$/.test(title) ? title : `${title}:`);
  return `${label}${/\n|^(?:- |> |```)/.test(value) ? '\n' : ' '}${value}`;
}

function attachmentChunks(a: Json): Chunk[] {
  const blocks = objects(a.blocks).map(blockChunk);
  if (blocks.some(readable)) return blocks;
  const title = oneLine(str(a.title));
  const linked = !!title && address(str(a.title_link)) !== null;
  const author = name(a.author_name);
  const chunks: Chunk[] = [
    { md: mrkdwn(str(a.pretext)) },
    { md: escapeStart(link(str(a.author_link), author) || author) },
    { md: title && (linked ? `**${link(str(a.title_link), plain(title))}**` : bold(title)), heading: 'title', linked },
    { md: mrkdwn(str(a.text)) },
    { md: stack(objects(a.fields).map(field)) },
    { md: image(a.image_url, title) },
    { md: buttons(a.actions) },
    { md: plainText(str(a.footer)) },
  ];
  return chunks.some(readable) ? chunks : [{ md: plainText(str(a.fallback)) }];
}

const readable = (c: Chunk) => c.md !== '' && !c.divider;

function written(chunks: Chunk[]): string {
  const said = chunks.filter((c) => c.md);
  return withoutMentions(said.filter((c, i) => !c.divider || (i > 0 && !said[i - 1]!.divider && said.slice(i).some(readable)))
    .map((c) => c.md).join('\n\n'));
}

// The escapes see to this. If one is ever missed, the post still mentions nobody.
export function withoutMentions(md: string): string {
  const { userIds, groupIds } = parseMentions(md);
  return userIds.length || groupIds.length ? md.replace(/mention:\/\//gi, 'mention\\://') : md;
}

const titleFrom = (md: string) => snippet(md.replace(SHORTCODE, '$1'), TITLE_LENGTH);

function firstLine(content: string): string {
  for (const line of content.split('\n')) {
    const text = line.startsWith('```') ? '' : titleFrom(line);
    if (text) return text;
  }
  return '';
}

// Null when nothing in it can be read. As in Slack, text stands in for blocks when it has both.
export function slackPost(message: Json): SlackPost | null {
  const blocks = objects(message.blocks).map(blockChunk);
  const text = str(message.text);
  const chunks = [
    ...(blocks.some(readable) ? blocks : [{ md: message.mrkdwn === false ? plainText(text) : mrkdwn(text) }]),
    ...objects(message.attachments).flatMap(attachmentChunks),
  ];
  const content = written(chunks);
  if (!content) return null;
  const said = chunks.filter(readable);
  const heading = said.find((c) => c.heading === 'header') ?? said.find((c) => c.heading === 'title');
  if (!heading) return { title: firstLine(content), content, body: content };
  const title = titleFrom(heading.md);
  const repeated = !heading.linked && said.length > 1 && !title.endsWith('…');
  return { title, content, body: repeated ? written(chunks.filter((c) => c !== heading)) : content };
}

const FORM = /^(?:application\/x-www-form-urlencoded|multipart\/form-data)\b/i;

// The Slack message in a request's body: a JSON object that has text, attachments or blocks and no
// content (content makes it Hidoki's own format), or the JSON in a form's payload field. Undefined when
// it's neither, and null when the payload field can't be read.
export async function slackMessage(raw: string, contentType = ''): Promise<Json | null | undefined> {
  const body = parse(raw);
  if (isObject(body)) return !('content' in body) && ['text', 'attachments', 'blocks'].some((k) => k in body) ? body : undefined;
  if (body !== undefined || !FORM.test(contentType)) return undefined;
  const form = await new Response(raw, { headers: { 'content-type': contentType } }).formData().catch(() => null);
  const payload = form?.get('payload');
  if (typeof payload !== 'string') return undefined;
  const message = parse(payload);
  return isObject(message) ? message : null;
}

function parse(json: string): unknown {
  try {
    return JSON.parse(json);
  } catch {
    return undefined;
  }
}
