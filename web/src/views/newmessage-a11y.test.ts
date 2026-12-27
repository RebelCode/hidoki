import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const css = readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
const dialog = readFileSync(new URL('./NewMessageDialog.tsx', import.meta.url), 'utf8');

describe('New Message dialog styling and a11y wiring', () => {
  it('only restyles unchecked recipient checkboxes, so the checked state survives', () => {
    expect(css).toMatch(/\.dialog-newmsg \.newmsg-check:not\(:checked\)\s*\{[^}]*background: transparent/);
    expect(css).not.toMatch(/\.dialog-newmsg \.newmsg-check\s*\{[^}]*background/);
  });
  it('keeps a focus outline on inputs in forced-colors mode', () => {
    expect(css).toMatch(/@media \(forced-colors: active\)\s*\{\s*\.input:focus-visible\s*\{[^}]*outline: 2px solid/);
  });
  it('ignores search keys during IME composition and uses combobox/listbox roles', () => {
    expect(dialog).toContain('e.nativeEvent.isComposing');
    expect(dialog).toContain('role="combobox"');
    expect(dialog).toContain('role="listbox"');
    expect(dialog).toContain('role="option"');
  });
});
