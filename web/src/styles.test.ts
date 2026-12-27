import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const css = readFileSync(new URL('./styles.css', import.meta.url), 'utf8');

describe('type weight', () => {
  it('uses only the weights Twist uses, outside the signed-out screens', () => {
    const lines = css.split('\n');
    const start = lines.findIndex((l) => l.includes('Signed-out screens'));
    const end = lines.findIndex((l) => l.startsWith('.auth-horizon::after'));
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const odd = lines
      .map((l, i) => ({ l, i }))
      .filter(({ i }) => i < start || i > end + 10)
      .filter(({ l }) => /font-weight:\s*(550|650)\b/.test(l));
    expect(odd).toEqual([]);
  });
});

describe('display type', () => {
  it('uses Mona Sans at 680 only for page, thread and pane titles, outside the signed-out screens', () => {
    const lines = css.split('\n');
    const start = lines.findIndex((l) => l.includes('Signed-out screens'));
    const end = lines.findIndex((l) => l.startsWith('.auth-horizon::after'));
    const heavy = lines.filter((l, i) => (i < start || i > end + 10) && /font-weight:\s*680\b/.test(l));
    expect(heavy).toHaveLength(1);
    expect(heavy[0]).toMatch(/^\.page-title, \.thread-title, \.pane-title\b.*font-family: var\(--display\); font-stretch: 112%; font-weight: 680; letter-spacing: -0\.03em;/);
  });

  it('no longer loads the retired retro fonts', () => {
    expect(css).not.toMatch(/Space Grotesk|Mr Dafoe/);
    expect(css).toMatch(/font-family: "Mona Sans Variable";/);
  });
});

describe('hover tools', () => {
  it('spaces comment and message tools 8px apart', () => {
    expect(css).toMatch(/\.post-actions, \.msg-actions \{ gap: var\(--space-2\); \}/);
  });
  it('lights up the button under the pointer', () => {
    expect(css).toMatch(/:is\(\.post-actions, \.msg-actions\) \.icon-btn:hover \{ background: var\(--surface-2\)/);
  });
});

describe('main action and workspace accent', () => {
  it('keeps the sun for blue and uses a flat accent fill for any other accent', () => {
    expect(css).toMatch(/--action-bg: var\(--sun-button\);/);
    expect(css).toMatch(/:root\[data-accent\]:not\(\[data-accent="blue"\]\) \{ --action-bg: var\(--accent\); --action-fg: var\(--accent-fg\); \}/);
    expect(css).not.toMatch(/:root\[data-accent\] \{ --action-bg/);
  });
});

describe('side menu rows', () => {
  const rem = (s: string | undefined) => (s === undefined ? NaN : parseFloat(s) * (s.endsWith('px') ? 1 / 16 : 1));
  const inset = rem(css.match(/^\.side-item-menu \{[^}]*inset-inline-end: ([\d.]+rem)/m)?.[1]);
  const button = rem(css.match(/^@media \(pointer: fine\) \{ \.side-item-menu \.icon-btn \{ inline-size: ([\d.]+rem)/m)?.[1]);
  const gap = rem(css.match(/^\.side-link \{[^}]*?\n  gap: ([\d.]+rem)/m)?.[1]);
  const pad = rem(css.match(/--space-3: ([\d.]+rem)/)?.[1]);
  const mouse = css.match(/@media \(hover: hover\) and \(pointer: fine\) \{\n  \.side-item \{ --side-btn: ([\d.]+rem); \}\n  \.side-item:hover > \.side-link:not\(:has\(\.side-count\)\) \{ padding-inline-end: calc\(var\(--side-btn\) \+ ([\d.]+rem)\); \}/);

  it('ends a channel name at least 0.25rem before the menu button that appears over it', () => {
    expect(rem(mouse?.[1])).toBe(button);
    expect(button + rem(mouse?.[2]) - (inset + button)).toBeGreaterThanOrEqual(0.25);
    // Selected, focused and menu-open rows make the same room as a hovered one.
    expect(css).toContain(`.side-item:is(:focus-within, :has(.menu), :has(.side-link.is-active)) > .side-link:not(:has(.side-count)) { padding-inline-end: calc(var(--side-btn) + ${mouse?.[2]}); }`);
  });

  it('keeps a count wide enough for the button that covers it', () => {
    const less = rem(css.match(/\.side-item \.side-count \{ min-inline-size: calc\(var\(--side-btn\) - ([\d.]+rem\))/)?.[1]);
    expect(pad + gap + (button - less) - (inset + button)).toBeGreaterThanOrEqual(0.25);
  });
});
