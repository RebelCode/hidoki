import { describe, expect, it } from 'vitest';
import { channelRefLink, findTrigger, replaceTrigger, threadRefLink } from './mentions.ts';

describe('findTrigger', () => {
  it('opens the quick actions on a slash at the start or after a space', () => {
    expect(findTrigger('/', 1)).toEqual({ kind: 'slash', query: '', start: 0, end: 1 });
    expect(findTrigger('see /thr', 8)).toEqual({ kind: 'slash', query: 'thr', start: 4, end: 8 });
  });
  it('ignores slashes inside urls and paths', () => {
    expect(findTrigger('https://example.com/a', 21)).toBeNull();
    expect(findTrigger('a/b', 3)).toBeNull();
  });
  it('opens the reference picker on a hash', () => {
    expect(findTrigger('#', 1)).toEqual({ kind: 'channel', query: '', start: 0, end: 1 });
    expect(findTrigger('in #road', 8)).toEqual({ kind: 'channel', query: 'road', start: 3, end: 8 });
  });
  it('lets a reference query contain spaces so thread titles can be searched', () => {
    expect(findTrigger('#q3 road', 8)).toEqual({ kind: 'channel', query: 'q3 road', start: 0, end: 8 });
  });
  it('ignores a hash glued to a word, such as an anchor', () => {
    expect(findTrigger('page#top', 8)).toBeNull();
  });
});

describe('references', () => {
  it('replaces the trigger text', () => {
    expect(replaceTrigger('see #ro now', { query: 'ro', start: 4, end: 7 }, 'X ')).toEqual({ text: 'see X  now', caret: 6 });
  });
  it('builds links the server recognises as references', () => {
    expect(channelRefLink({ id: 3, workspaceId: 1, name: 'Product' })).toBe('[#Product](/w/1/ch/3)');
    expect(threadRefLink({ id: 9, workspaceId: 1, channelId: 3, title: 'Q3 [draft]' })).toBe('[Q3 draft](/w/1/ch/3/t/9)');
  });
});
