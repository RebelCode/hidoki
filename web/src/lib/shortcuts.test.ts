import { describe, expect, it } from 'vitest';
import { canonicalKeys, chordFromEvent, findClash } from './shortcuts.ts';

const ev = (key: string, mods: Partial<{ metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean }> = {}) =>
  ({ key, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...mods });

describe('chordFromEvent', () => {
  it('records letters lower case, with Mod as Cmd on a Mac and Ctrl elsewhere', () => {
    expect(chordFromEvent(ev('G'), true)).toBe('g');
    expect(chordFromEvent(ev('k', { metaKey: true }), true)).toBe('Mod+k');
    expect(chordFromEvent(ev('k', { ctrlKey: true }), false)).toBe('Mod+k');
    expect(chordFromEvent(ev('E', { shiftKey: true }), true)).toBe('Shift+e');
  });
  it('keeps Shift out of a symbol it already made', () => {
    expect(chordFromEvent(ev('?', { shiftKey: true }), true)).toBe('?');
  });
  it('ignores modifiers alone, Alt with a character, space and dead keys', () => {
    for (const e of [ev('Shift', { shiftKey: true }), ev('Meta', { metaKey: true }), ev('©', { altKey: true }), ev(' '), ev('Dead')]) {
      expect(chordFromEvent(e, true)).toBeNull();
    }
    expect(chordFromEvent(ev('ArrowUp', { altKey: true }), true)).toBe('Alt+ArrowUp');
  });
});

describe('findClash', () => {
  const own = [{ id: 1, keys: 'g r', label: 'Releases', kind: 'place' as const, target: { place: 'channel' as const, id: 4 } }];
  it('names the built-in a binding clashes with, by the same keys or a shared start', () => {
    expect(findClash('g i', [], { mac: true })?.label).toBe('Go to inbox');
    expect(findClash('g', [], { mac: true })?.label).toMatch(/^Go to /);
    expect(findClash('Shift+E', [], { mac: true })?.label).toBe('Mark thread not done');
    expect(findClash('Mod+k', [], { mac: true })?.label).toBe('Command palette');
  });
  it('names another of your shortcuts, but not the one being edited', () => {
    expect(findClash('g r', own, { mac: true })?.label).toBe('Releases');
    expect(findClash('g r', own, { mac: true, exceptId: 1 })).toBeNull();
  });
  it('leaves editor-only keys and free keys alone', () => {
    expect(findClash('Mod+b', [], { mac: true })).toBeNull();
    expect(findClash('q w', own, { mac: true })).toBeNull();
  });
  it('compares keys in one spelling', () => {
    expect(canonicalKeys('Shift+E  g')).toBe('Shift+e g');
    expect(canonicalKeys('Mod+Shift+K')).toBe('Mod+Shift+k');
  });
});

describe("the server's copy of the built-in keys", () => {
  it('matches every global hotkey on both platforms, so a routine can never take one', async () => {
    const { BUILT_IN_KEYS } = await import('../../../server/src/butler/hotkeys.ts');
    const { ALL_HOTKEYS, keysOf } = await import('./hotkeys.ts');
    const { canonicalKeys } = await import('./shortcuts.ts');
    const web = new Set(ALL_HOTKEYS.filter((d) => !d.local).flatMap((d) => [...keysOf(d, true), ...keysOf(d, false)]).map(canonicalKeys));
    expect(web.size).toBeGreaterThan(20);
    expect([...BUILT_IN_KEYS].sort()).toEqual([...web].sort());
  });
});
