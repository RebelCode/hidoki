import MarkdownIt from 'markdown-it';

// What a post mentions and links to, read the way the web app shows it: the same parser with the same
// settings (web/src/lib/markdown.ts). So an escaped bracket, code or an image's description is text here too.
const md = new MarkdownIt({ html: false, linkify: true, breaks: true });
const SAFE_LINK = /^(https?:|mailto:|mention:\/\/|\/(?!\/)|#)/i;
const SAFE_IMAGE = /^(https?:|\/(?!\/)|blob:|data:image\/(png|gif|jpeg|webp);)/i;
md.validateLink = (url) => SAFE_LINK.test(url.trim()) || SAFE_IMAGE.test(url.trim());

function shownLinks(markdown: string): string[] {
  return md.parse(markdown, {}).flatMap((block) => block.children ?? [])
    .filter((token) => token.type === 'link_open').map((token) => String(token.attrGet('href') ?? ''));
}

// The end of a mention as it's written, "](mention://user/7)", here and in the text Twist's API takes and gives.
export const OUR_MENTIONS = /\]\((mention:\/\/(?:user|group)\/\d+)\)/g;
export const TWIST_MENTIONS = /\]\((twist-(?:group-)?mention:\/\/\d+)\)/g;

// Each possible mention is parsed as a link to its own number, which tells the ones that show from the
// ones that don't. The address can't be guessed, so nothing written in a post can pass for one.
const NUMBERED = `mention://${crypto.randomUUID()}/`;

type Found = { at: number; end: number; target: string };

function findMentions(markdown: string, form: RegExp): Found[] {
  const found: Found[] = [];
  let numbered = '';
  let end = 0;
  for (const m of markdown.matchAll(form)) {
    numbered += `${markdown.slice(end, m.index)}](${NUMBERED}${found.length})`;
    end = m.index + m[0].length;
    found.push({ at: m.index, end, target: m[1]! });
  }
  if (!found.length) return found;
  const shown = new Set(shownLinks(numbered + markdown.slice(end)));
  return found.filter((_, i) => shown.has(NUMBERED + i));
}

// Where the name that ends at `close` starts: after the bracket that opens it, past any escaped or paired ones.
function nameStart(text: string, close: number, from: number): number {
  let depth = 0;
  for (let i = close - 1; i >= from; i--) {
    if (text[i] !== '[' && text[i] !== ']') continue;
    let slashes = i;
    while (slashes > from && text[slashes - 1] === '\\') slashes--;
    if ((i - slashes) % 2 === 0) {
      if (text[i] === '[' && depth === 0) return i + 1;
      depth += text[i] === ']' ? 1 : -1;
    }
    i = slashes;
  }
  return text.lastIndexOf('[', close - 1) + 1;
}

// Rewrites every mention that shows as one. The name comes as it's written, escapes included.
export function replaceMentions(markdown: string, form: RegExp, replace: (name: string, target: string) => string): string {
  let out = '';
  let kept = 0;
  for (const m of findMentions(markdown, form)) {
    const start = nameStart(markdown, m.at, kept);
    out += markdown.slice(kept, start - 1) + replace(markdown.slice(start, m.at), m.target);
    kept = m.end;
  }
  return out + markdown.slice(kept);
}

// The people and groups a post mentions: [name](mention://user/7).
export function parseMentions(markdown: string): { userIds: number[]; groupIds: number[] } {
  const users = new Set<number>();
  const groups = new Set<number>();
  for (const { target } of findMentions(markdown, OUR_MENTIONS)) {
    const id = Number(target.slice(target.lastIndexOf('/') + 1));
    if (Number.isSafeInteger(id) && id > 0) (target.startsWith('mention://user/') ? users : groups).add(id);
  }
  return { userIds: [...users], groupIds: [...groups] };
}

const THREAD_PATH = /\/w\/(\d+)\/ch\/\d+\/t\/(\d+)(?:\/|$)/;

// The workspace's threads a post links to: a link to this server's address for one, or to its path.
export function referencedThreadIds(markdown: string, workspaceId: number, publicUrl: string): number[] {
  if (!markdown.includes('/w/')) return [];
  const { origin } = new URL(publicUrl);
  const ids = new Set<number>();
  for (const href of shownLinks(markdown)) {
    if (!href.includes('/w/') || !URL.canParse(href, publicUrl)) continue;
    const url = new URL(href, publicUrl);
    const m = url.origin === origin ? THREAD_PATH.exec(url.pathname) : null;
    if (m && Number(m[1]) === workspaceId) ids.add(Number(m[2]));
  }
  return [...ids];
}
