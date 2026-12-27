import { decodeEntities } from '../services/link-preview.ts';

// The RSS feeds of a plugin's support forum and reviews on WordPress.org. Both list topics, newest
// first by the date they were posted; a reply never shows up as an item of its own.

export type FeedKind = 'topics' | 'reviews';
export type FeedItem = { topic: string; url: string; title: string; author: string; html: string; stars: number | null; publishedAt: number };
export type Feed = { plugin: string; items: FeedItem[] };

const ITEM_HTML_MAX = 100_000;
const TOPIC_URL = /^https:\/\/wordpress\.org\/support\/topic\/([\w%.~-]{1,500})\/?$/;
const TAG_NAME = /^\/?[\w:.-]+/;
// The forum puts these ahead of what the author wrote.
const REPLIES = /^\s*<p>\s*Replies: [\d,]+\s*<\/p>/;
const RATING = /^\s*<p>\s*Rating: ([1-5]) stars?\s*<\/p>/;
const TITLE_STARS = / \(([1-5]) stars?\)$/;
// And this after it, once a topic was edited.
const EDIT_LOG = '<ul id="bbp-topic-revision-log-';

type Fields = Map<string, string>;

// The channel's own fields and each item's, in one pass. Null unless it's a whole RSS document.
function readRss(xml: string): { channel: Fields; items: Fields[] } | null {
  const channel: Fields = new Map();
  const items: Fields[] = [];
  let item: Fields | null = null;
  let field = '';
  let text: string[] = [];
  let inRss = false;
  for (let at = xml.indexOf('<'); at !== -1;) {
    if (xml.startsWith('<![CDATA[', at)) {
      const end = xml.indexOf(']]>', at);
      if (end === -1) return null;
      if (field) text.push(xml.slice(at + 9, end));
      at = end + 3;
    } else if (xml.startsWith('<!--', at)) {
      const end = xml.indexOf('-->', at + 4);
      if (end === -1) return null;
      at = end + 3;
    } else {
      const end = xml.indexOf('>', at);
      if (end === -1) return null;
      const tag = TAG_NAME.exec(xml.slice(at + 1, Math.min(end, at + 100)))?.[0] ?? '';
      const empty = xml[end - 1] === '/';
      at = end + 1;
      if (field) {
        if (tag === `/${field}`) {
          const fields: Fields = item ?? channel;
          if (!fields.has(field)) fields.set(field, text.join(''));
          field = '';
          text = [];
        }
      } else if (tag === '/rss') return inRss ? { channel, items } : null;
      else if (tag === 'rss') inRss = true;
      else if (tag === '/item') item = null;
      else if (tag === 'item' && !empty) items.push((item = new Map()));
      else if (tag && tag !== 'channel' && tag[0] !== '/' && !empty) field = tag;
    }
    const next = xml.indexOf('<', at);
    if (field && next > at) text.push(decodeEntities(xml.slice(at, next)));
    at = next;
  }
  return null;
}

function readItem(fields: Fields, kind: FeedKind, plugin: string): FeedItem | null {
  const url = (fields.get('link') || fields.get('guid') || '').trim();
  const topic = TOPIC_URL.exec(url)?.[1];
  const publishedAt = Math.floor(Date.parse(fields.get('pubDate') ?? '') / 1000);
  if (!topic || !Number.isFinite(publishedAt)) return null;
  let title = (fields.get('title') ?? '').trim();
  if (title.startsWith(`[${plugin}] `)) title = title.slice(plugin.length + 3);
  let html = (fields.get('description') ?? '').slice(0, ITEM_HTML_MAX).replace(REPLIES, '');
  const edits = html.lastIndexOf(EDIT_LOG);
  if (edits !== -1) html = html.slice(0, edits);
  let stars: number | null = null;
  if (kind === 'reviews') {
    const rating = RATING.exec(html);
    if (rating) html = html.slice(rating[0].length);
    const said = rating ?? TITLE_STARS.exec(title);
    if (said) stars = Number(said[1]);
    title = title.replace(TITLE_STARS, '');
  }
  return { topic, url: `https://wordpress.org/support/topic/${topic}/`, title, author: (fields.get('dc:creator') ?? '').trim(), html, stars, publishedAt };
}

// Null when it isn't one of these feeds, or holds items of a shape this doesn't know.
export function parseFeed(xml: string, kind: FeedKind): Feed | null {
  const rss = readRss(xml);
  const title = rss?.channel.get('title') ?? '';
  const open = title.indexOf('[');
  const close = title.lastIndexOf(']');
  if (!rss || open === -1 || close <= open) return null;
  const plugin = title.slice(open + 1, close).trim();
  const items = rss.items.map((fields) => readItem(fields, kind, plugin)).filter((i) => i !== null);
  return items.length || !rss.items.length ? { plugin, items } : null;
}
