import { describe, expect, it } from 'vitest';
import { isNavigationKey } from './inputMode.ts';

describe('input mode', () => {
  it('treats Tab, arrows, Enter and Space as keyboard navigation', () => {
    for (const k of ['Tab', 'ArrowDown', 'Enter', ' ']) expect(isNavigationKey(k)).toBe(true);
  });
  it('ignores typing and shortcuts keys', () => {
    for (const k of ['c', 'j', '?', 'Escape', 'Shift']) expect(isNavigationKey(k)).toBe(false);
  });
});
