import { describe, expect, it } from 'vitest';
import { atReactionLimit, DEFAULT_RECENT, filterEmojiGroups, frequentEmoji, loadEmojiUse, REACTION_LIMIT, recentEmoji, recordEmojiUse, type EmojiStorage } from './emoji.ts';

function memory(): EmojiStorage & { data: Record<string, string> } {
  const data: Record<string, string> = {};
  return { data, getItem: (k) => data[k] ?? null, setItem: (k, v) => void (data[k] = v) };
}

describe('emoji use', () => {
  it('starts empty and survives garbage in storage', () => {
    const s = memory();
    expect(loadEmojiUse(s)).toEqual({ recent: [], counts: {} });
    s.data['hidoki-emoji-use'] = '{nope';
    expect(loadEmojiUse(s)).toEqual({ recent: [], counts: {} });
  });

  it('records most recent first without duplicates and counts uses', () => {
    const s = memory();
    recordEmojiUse('👍', s);
    recordEmojiUse('🎉', s);
    const use = recordEmojiUse('👍', s);
    expect(use.recent).toEqual(['👍', '🎉']);
    expect(use.counts).toEqual({ '👍': 2, '🎉': 1 });
    expect(loadEmojiUse(s)).toEqual(use);
  });

  it('caps the recents list', () => {
    const s = memory();
    for (let i = 0; i < 30; i++) recordEmojiUse(String.fromCodePoint(0x1f600 + i), s);
    expect(loadEmojiUse(s).recent).toHaveLength(16);
  });

  it('frequent lists repeat picks by count and skips the recents shown above', () => {
    const use = { recent: ['🎉'], counts: { '👍': 5, '🎉': 4, '🚀': 2, '👀': 1 } };
    expect(frequentEmoji(use, use.recent)).toEqual(['👍', '🚀']);
  });
});

describe('reaction limit and search', () => {
  it('blocks a new emoji at the limit but still allows toggling an existing one', () => {
    const full = Object.fromEntries(Array.from({ length: REACTION_LIMIT }, (_, i) => [String.fromCodePoint(0x1f600 + i), [1]]));
    expect(atReactionLimit(full, '🦄')).toBe(true);
    expect(atReactionLimit(full, String.fromCodePoint(0x1f600))).toBe(false);
    expect(atReactionLimit({ '👍': [1] }, '🦄')).toBe(false);
  });

  it('filters grouped emoji by keyword prefix and drops empty groups', () => {
    const groups = [{ key: 'a', items: [['🚀', 'rocket space'], ['🍕', 'pizza food']] as [string, string][] }, { key: 'b', items: [['🌍', 'earth globe']] as [string, string][] }];
    expect(filterEmojiGroups(groups, 'roc')).toEqual([{ key: 'a', items: [['🚀', 'rocket space']] }]);
    expect(filterEmojiGroups(groups, 'zzz')).toEqual([]);
    expect(filterEmojiGroups(groups, '  ')).toBe(groups);
  });

  it('recent row opens on the defaults for someone who has never reacted', () => {
    expect(recentEmoji({ recent: [], counts: {} })).toEqual(DEFAULT_RECENT);
    expect(DEFAULT_RECENT).toHaveLength(16);
  });

  it('recent row puts real picks first, keeps each emoji once and stays capped', () => {
    const row = recentEmoji({ recent: ['🦄', '🚀'], counts: {} });
    expect(row.slice(0, 2)).toEqual(['🦄', '🚀']);
    expect(row.filter((e) => e === '🚀')).toHaveLength(1);
    expect(row).toHaveLength(16);
  });
});
