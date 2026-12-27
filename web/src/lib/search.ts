import type { Id, SearchParams, SearchResult } from '../api/types.ts';
import { t } from '../i18n/index.ts';

export interface SnippetPart {
  text: string;
  mark: boolean;
}

const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, ent: string) => {
    if (ent[0] === '#') {
      const code = ent[1] === 'x' || ent[1] === 'X' ? parseInt(ent.slice(2), 16) : parseInt(ent.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return NAMED[ent.toLowerCase()] ?? whole;
  });
}

export function parseSnippet(html: string): SnippetPart[] {
  const parts: SnippetPart[] = [];
  const re = /<mark>([\s\S]*?)<\/mark>/g;
  let last = 0;
  for (let m = re.exec(html); m; m = re.exec(html)) {
    if (m.index > last) parts.push({ text: decodeEntities(html.slice(last, m.index)), mark: false });
    parts.push({ text: decodeEntities(m[1]), mark: true });
    last = m.index + m[0].length;
  }
  if (last < html.length) parts.push({ text: decodeEntities(html.slice(last)), mark: false });
  return parts.filter((p) => p.text);
}

// Marks each word of the query inside a result title, case-insensitively.
export function markTerms(text: string, query: string): SnippetPart[] {
  const words = [...new Set(query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])].sort((a, b) => b.length - a.length);
  if (!words.length) return text ? [{ text, mark: false }] : [];
  const re = new RegExp(words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'giu');
  const parts: SnippetPart[] = [];
  let last = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (!m[0]) break;
    if (m.index > last) parts.push({ text: text.slice(last, m.index), mark: false });
    parts.push({ text: m[0], mark: true });
    last = m.index + m[0].length;
  }
  if (last < text.length) parts.push({ text: text.slice(last), mark: false });
  return parts;
}

// Twist lists a thread once, with its newest matching post; messages stay one row each.
export function oneRowPerThread(results: SearchResult[]): SearchResult[] {
  const seen = new Set<Id>();
  return results.filter((r) => {
    if (r.kind === 'message' || !r.threadId) return true;
    if (seen.has(r.threadId)) return false;
    seen.add(r.threadId);
    return true;
  });
}

export type SearchType = 'threads' | 'messages';

export const SEARCH_TYPE_LABEL: Record<SearchType | 'all', string> = {
  get all() { return t('lib.search.allThreadsAndMessages'); },
  get threads() { return t('lib.search.threadsOnly'); },
  get messages() { return t('lib.search.messagesOnly'); },
};

const KINDS_FOR: Record<SearchType, string> = { threads: 'thread,comment', messages: 'message' };

// Best match is the default and stays out of the URL.
export type SearchSort = 'best' | 'newest';

export const SEARCH_SORT_LABEL: Record<SearchSort, string> = {
  get best() { return t('lib.search.bestMatch'); },
  get newest() { return t('lib.search.newestFirst'); },
};

export interface SearchState {
  q: string;
  type?: SearchType;
  sort?: 'newest';
  title?: string;
  toId?: Id;
  channelId?: Id;
  conversationId?: Id;
  authorId?: Id;
  after?: string;
  before?: string;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const id = (v: string | null) => (v && /^\d+$/.test(v) ? Number(v) : undefined);
const date = (v: string | null) => (v && DATE.test(v) ? v : undefined);

export function searchStateFromParams(p: URLSearchParams): SearchState {
  return {
    q: p.get('q') ?? '',
    type: p.get('type') === 'threads' || p.get('type') === 'messages' ? (p.get('type') as SearchType) : undefined,
    sort: p.get('sort') === 'newest' ? 'newest' : undefined,
    title: p.get('title')?.trim() || undefined,
    toId: id(p.get('to')),
    channelId: id(p.get('channel')),
    conversationId: id(p.get('conversation')),
    authorId: id(p.get('author')),
    after: date(p.get('after')),
    before: date(p.get('before')),
  };
}

export function searchStateToParams(s: SearchState): Record<string, string> {
  const out: Record<string, string> = {};
  if (s.q) out.q = s.q;
  if (s.type) out.type = s.type;
  if (s.sort) out.sort = s.sort;
  if (s.title) out.title = s.title;
  if (s.toId) out.to = String(s.toId);
  if (s.channelId) out.channel = String(s.channelId);
  if (s.conversationId) out.conversation = String(s.conversationId);
  if (s.authorId) out.author = String(s.authorId);
  if (s.after) out.after = s.after;
  if (s.before) out.before = s.before;
  return out;
}

export function hasFilters(s: SearchState): boolean {
  return !!(s.channelId || s.conversationId || s.authorId || s.after || s.before || s.type || s.title || s.toId);
}

function localMidnight(day: string): number {
  const [y, m, d] = day.split('-').map(Number);
  return Math.floor(new Date(y, m - 1, d).getTime() / 1000);
}

export function toApiParams(s: SearchState): SearchParams {
  return {
    q: s.q.trim(),
    channelId: s.channelId,
    conversationId: s.conversationId,
    authorId: s.authorId,
    kinds: s.type ? KINDS_FOR[s.type] : undefined,
    sort: s.sort,
    title: s.title?.trim() || undefined,
    toId: s.toId,
    after: s.after ? localMidnight(s.after) - 1 : undefined,
    before: s.before ? localMidnight(s.before) + 86400 : undefined,
  };
}

export function isSearchable(q: string): boolean {
  return /[\p{L}\p{N}_]/u.test(q);
}
