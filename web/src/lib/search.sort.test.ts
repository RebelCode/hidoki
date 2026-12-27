import { describe, expect, it } from 'vitest';
import { hasFilters, SEARCH_SORT_LABEL, searchStateFromParams, searchStateToParams, toApiParams } from './search.ts';

describe('search sort', () => {
  it('keeps best match out of the URL and newest first in it', () => {
    expect(searchStateFromParams(new URLSearchParams('q=kiwi')).sort).toBeUndefined();
    const newest = searchStateFromParams(new URLSearchParams('q=kiwi&sort=newest'));
    expect(newest.sort).toBe('newest');
    expect(searchStateToParams(newest)).toEqual({ q: 'kiwi', sort: 'newest' });
    expect(searchStateFromParams(new URLSearchParams('q=kiwi&sort=oldest')).sort).toBeUndefined();
  });

  it('sends the sort to the API and does not count it as a filter', () => {
    expect(toApiParams({ q: 'kiwi', sort: 'newest' }).sort).toBe('newest');
    expect(toApiParams({ q: 'kiwi' }).sort).toBeUndefined();
    expect(hasFilters({ q: 'kiwi', sort: 'newest' })).toBe(false);
    expect(SEARCH_SORT_LABEL.best).toBe('Best match');
    expect(SEARCH_SORT_LABEL.newest).toBe('Newest first');
  });
});
