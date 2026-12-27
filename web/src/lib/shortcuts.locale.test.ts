import { afterEach, describe, expect, it, vi } from 'vitest';
import { setLocale } from '../i18n/index.ts';
import { canonicalKeys, chordFromEvent } from './shortcuts.ts';

// A catalog that translates the words a key label uses, as a translator may. Stored and compared
// chords are key names, so none of this may reach them.
vi.mock('../i18n/locales/de.ts', () => ({
  default: {
    'lib.shortcuts.mod': 'Strg',
    'lib.shortcuts.alt': 'Wahl',
    'lib.shortcuts.shift': 'Umschalt',
    'lib.shortcuts.control': 'Steuerung',
    'lib.shortcuts.meta': 'Befehl',
    'lib.shortcuts.dead': 'Tot',
  },
}));

const ev = (key: string, mods: Partial<{ metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean }> = {}) =>
  ({ key, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...mods });

afterEach(async () => {
  await setLocale('en');
});

describe('chords in another language', () => {
  it('records and compares key names, not translated words', async () => {
    await setLocale('de');
    expect(canonicalKeys('Mod+Shift+K')).toBe('Mod+Shift+k');
    expect(canonicalKeys('Alt+ArrowUp')).toBe('Alt+ArrowUp');
    expect(chordFromEvent(ev('k', { metaKey: true, shiftKey: true }), true)).toBe('Mod+Shift+k');
    expect(chordFromEvent(ev('ArrowUp', { altKey: true }), true)).toBe('Alt+ArrowUp');
    for (const key of ['Shift', 'Control', 'Alt', 'Meta', 'Dead']) expect(chordFromEvent(ev(key), true), key).toBeNull();
  });
});
