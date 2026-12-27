import { describe, expect, it } from 'vitest';
import type { SearchResult } from '../api/types.ts';
import { decodeEntities, hasFilters, oneRowPerThread, SEARCH_TYPE_LABEL, isSearchable, markTerms, parseSnippet, searchStateFromParams, searchStateToParams, toApiParams } from './search.ts';

describe('parseSnippet', () => {
  it('splits highlighted terms and decodes entities', () => {
    expect(parseSnippet('…a &lt;b&gt; <mark>deploy</mark> &amp; <mark>ship</mark>')).toEqual([
      { text: '…a <b> ', mark: false },
      { text: 'deploy', mark: true },
      { text: ' & ', mark: false },
      { text: 'ship', mark: true },
    ]);
  });

  it('never yields markup from escaped input', () => {
    const parts = parseSnippet('&lt;img src=x onerror=alert(1)&gt; <mark>x</mark>');
    expect(parts[0].text).toBe('<img src=x onerror=alert(1)> ');
    expect(parts.every((p) => typeof p.text === 'string')).toBe(true);
  });

  it('handles a snippet without marks', () => {
    expect(parseSnippet('plain')).toEqual([{ text: 'plain', mark: false }]);
    expect(parseSnippet('')).toEqual([]);
  });

  it('decodes numeric entities', () => {
    expect(decodeEntities('it&#39;s &#x27;ok&#x27; &bogus;')).toBe("it's 'ok' &bogus;");
  });
});

describe('markTerms', () => {
  it('marks every query word in a title, case-insensitively', () => {
    expect(markTerms('Plans page review', 'plan')).toEqual([{ text: 'Plan', mark: true }, { text: 's page review', mark: false }]);
    expect(markTerms('Roadmap', 'zzz')).toEqual([{ text: 'Roadmap', mark: false }]);
    expect(markTerms('a (b) c', '(b')).toEqual([{ text: 'a (', mark: false }, { text: 'b', mark: true }, { text: ') c', mark: false }]);
  });
});

describe('oneRowPerThread', () => {
  const hit = (kind: SearchResult['kind'], id: number, extra: Partial<SearchResult>): SearchResult => ({ kind, id, title: '', snippet: '', postedAt: 100 - id, creator: 1, ...extra });

  it('keeps the newest hit of each thread and every message', () => {
    const rows = oneRowPerThread([
      hit('comment', 1, { threadId: 7, channelId: 2 }),
      hit('message', 2, { conversationId: 3 }),
      hit('thread', 7, { threadId: 7, channelId: 2 }),
      hit('message', 4, { conversationId: 3 }),
      hit('comment', 5, { threadId: 8, channelId: 2 }),
    ]);
    expect(rows.map((r) => r.kind + r.id)).toEqual(['comment1', 'message2', 'message4', 'comment5']);
  });
});

describe('search URL state', () => {
  it('round-trips through query params', () => {
    const s = { q: 'release notes', channelId: 7, authorId: 3, after: '2026-01-01', before: '2026-02-01' };
    const p = new URLSearchParams(searchStateToParams(s));
    expect(searchStateFromParams(p)).toEqual({ ...s, conversationId: undefined });
  });

  it('ignores malformed values', () => {
    const s = searchStateFromParams(new URLSearchParams('q=x&channel=abc&after=yesterday'));
    expect(s).toEqual({ q: 'x', channelId: undefined, conversationId: undefined, authorId: undefined, after: undefined, before: undefined });
    expect(hasFilters(s)).toBe(false);
  });

  it('makes the date range inclusive of both days', () => {
    const p = toApiParams({ q: ' x ', after: '2026-03-10', before: '2026-03-10' });
    expect(p.q).toBe('x');
    expect(p.before! - p.after!).toBe(86401);
    expect(new Date((p.after! + 1) * 1000).getDate()).toBe(10);
  });

  it('only searches when the query has a word character', () => {
    expect(isSearchable('  ')).toBe(false);
    expect(isSearchable('--')).toBe(false);
    expect(isSearchable('é')).toBe(true);
  });
});

describe('search type, thread title and To filters', () => {
  it('round-trips through query params', () => {
    const s = { q: 'plan', type: 'threads' as const, title: 'roadmap', toId: 4 };
    const params = searchStateToParams(s);
    expect(params).toEqual({ q: 'plan', type: 'threads', title: 'roadmap', to: '4' });
    expect(searchStateFromParams(new URLSearchParams(params))).toMatchObject(s);
  });

  it('ignores an unknown type and a non-numeric To', () => {
    const s = searchStateFromParams(new URLSearchParams('q=x&type=everything&to=me'));
    expect(s.type).toBeUndefined();
    expect(s.toId).toBeUndefined();
  });

  it('sends threads as thread and comment results and messages as message results', () => {
    expect(toApiParams({ q: 'x', type: 'threads' }).kinds).toBe('thread,comment');
    expect(toApiParams({ q: 'x', type: 'messages' }).kinds).toBe('message');
    expect(toApiParams({ q: 'x' }).kinds).toBeUndefined();
  });

  it('passes trimmed title keywords and the To person to the server', () => {
    expect(toApiParams({ q: 'x', title: '  launch plan ', toId: 9 })).toMatchObject({ title: 'launch plan', toId: 9 });
  });

  it('counts them as filters so Clear filters shows up', () => {
    expect(hasFilters({ q: 'x', type: 'messages' })).toBe(true);
    expect(hasFilters({ q: 'x', title: 'a' })).toBe(true);
    expect(hasFilters({ q: 'x', toId: 2 })).toBe(true);
    expect(hasFilters({ q: 'x' })).toBe(false);
  });

  it('labels the type choices the way Twist does', () => {
    expect(SEARCH_TYPE_LABEL).toEqual({ all: 'All threads and messages', threads: 'Threads only', messages: 'Messages only' });
  });
});
