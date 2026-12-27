import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { CHANNEL_ICONS as SERVER_ICONS } from '../../../server/src/services/channel-symbols.ts';
import { iconPath } from '../ui/Icon.tsx';
import { CHANNEL_ICONS, hasSymbol, ICON_LABEL, symbolEmoji, symbolIcon, symbolText } from './channelSymbols.ts';

describe('channel symbols', () => {
  it('matches the server allowlist, in the same order', () => {
    expect([...CHANNEL_ICONS]).toEqual([...SERVER_ICONS]);
  });

  it('matches the enum in the committed OpenAPI document', () => {
    const doc = JSON.parse(readFileSync(new URL('../../../docs/api/openapi.json', import.meta.url), 'utf8'));
    const text = JSON.stringify(doc);
    const enums = [...text.matchAll(/"enum":\["bell"[^\]]*\]/g)].map((m) => JSON.parse(m[0].slice(7)));
    expect(enums.length).toBeGreaterThan(0);
    for (const e of enums) expect(e).toEqual([...CHANNEL_ICONS]);
  });

  it('has a web glyph and a name for every icon', () => {
    for (const name of CHANNEL_ICONS) {
      expect(iconPath(name), name).toBeTruthy();
      expect(ICON_LABEL[name], name).toBeTruthy();
    }
  });

  it('draws the # for names it does not know', () => {
    expect(symbolIcon({ kind: 'icon', name: 'rocket' })).toBeNull();
    expect(hasSymbol({ symbol: { kind: 'icon', name: 'rocket' } })).toBe(false);
    expect(symbolIcon({ kind: 'icon', name: 'bug' })).toBe('bug');
    expect(symbolEmoji({ kind: 'emoji', emoji: '🚀' })).toBe('🚀');
    expect(hasSymbol({ symbol: null })).toBe(false);
  });

  it('labels the trigger with the current choice', () => {
    expect(symbolText.trigger({ kind: 'icon', name: 'bell' })).toBe('Channel icon and colour, current: Bell');
    expect(symbolText.trigger({ kind: 'emoji', emoji: '🚀' })).toBe('Channel icon and colour, current: 🚀');
    expect(symbolText.trigger(null)).toBe('Channel icon and colour, current: number sign');
  });
});
