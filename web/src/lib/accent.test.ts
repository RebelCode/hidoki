import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ACCENTS, accentOf, applyAccent } from './accent.ts';

const css = readFileSync(new URL('../styles.css', import.meta.url), 'utf8');

type Oklch = [number, number, number];

// OKLCH to linear sRGB (Björn Ottosson's matrices), clamped to the sRGB cube.
function linear([L, C, h]: Oklch): number[] {
  const a = C * Math.cos((h * Math.PI) / 180);
  const b = C * Math.sin((h * Math.PI) / 180);
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ].map((v) => Math.min(Math.max(v, 0), 1));
}
const luminance = (c: Oklch) => { const [r, g, b] = linear(c); return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!; };
const contrast = (x: Oklch, y: Oklch) => { const [a, b] = [luminance(x), luminance(y)].sort((p, q) => q - p); return (a! + 0.05) / (b! + 0.05); };

const oklch = (text: string): Oklch => {
  const m = /oklch\(([\d.]+) ([\d.]+|0) ([\d.]+|none)/.exec(text);
  if (!m) throw new Error('not an oklch colour: ' + text);
  return [Number(m[1]), Number(m[2]), m[3] === 'none' ? 0 : Number(m[3])];
};
// A token's light and dark values from a rule body.
function token(body: string, name: string): [Oklch, Oklch] {
  const m = new RegExp(`${name}: light-dark\\((oklch\\([^)]*\\)), (oklch\\([^)]*\\))\\)`).exec(body);
  if (!m) throw new Error('missing ' + name);
  return [oklch(m[1]!), oklch(m[2]!)];
}
const rootBody = /:root \{([\s\S]*?)\n\}/.exec(css)![1]!;
const rule = (key: string) => new RegExp(`\\[data-accent="${key}"\\] \\{([^}]*)\\}`).exec(css)?.[1];

describe('accent keys', () => {
  it('reads unknown or missing keys as blue', () => {
    expect(accentOf('green')).toBe('green');
    expect(accentOf('ultraviolet')).toBe('blue');
    expect(accentOf(undefined)).toBe('blue');
    expect(accentOf(null)).toBe('blue');
  });

  it('sets data-accent for the open workspace and takes it off when none is open', () => {
    const root = { dataset: {} as DOMStringMap } as HTMLElement;
    applyAccent('teal', root);
    expect(root.dataset.accent).toBe('teal');
    applyAccent('ultraviolet', root);
    expect(root.dataset.accent).toBe('blue');
    applyAccent(undefined, root);
    expect(root.dataset.accent).toBe('blue');
    applyAccent(null, root);
    expect(root.dataset.accent).toBeUndefined();
  });
});

describe('accent palette in styles.css', () => {
  const [bgLight, bgDark] = token(rootBody, '--bg');
  const [surfaceLight, surfaceDark] = token(rootBody, '--surface');
  const [fgOnAccentLight, fgOnAccentDark] = token(rootBody, '--accent-fg');
  const [fgOnPrimaryLight, fgOnPrimaryDark] = token(rootBody, '--primary-fg');

  it.each(ACCENTS)('%s has a rule and passes 4.5:1 in light and dark mode', (key) => {
    const body = rule(key);
    expect(body, key).toBeDefined();
    const [accentLight, accentDark] = token(body!, '--accent');
    const [tintLight, tintDark] = token(body!, '--tint');
    const [primaryLight, primaryDark] = token(body!, '--primary');
    const [hoverLight, hoverDark] = token(body!, '--primary-hover');
    const checks: [string, number][] = [
      ['light accent on page', contrast(accentLight, bgLight)],
      ['light accent on surface', contrast(accentLight, surfaceLight)],
      ['light tint on surface', contrast(tintLight, surfaceLight)],
      ['light text on accent', contrast(fgOnAccentLight, accentLight)],
      ['light text on primary', contrast(fgOnPrimaryLight, primaryLight)],
      ['light text on primary hover', contrast(fgOnPrimaryLight, hoverLight)],
      ['dark accent on page', contrast(accentDark, bgDark)],
      ['dark accent on surface', contrast(accentDark, surfaceDark)],
      ['dark tint on surface', contrast(tintDark, surfaceDark)],
      ['dark text on accent', contrast(fgOnAccentDark, accentDark)],
      ['dark text on primary', contrast(fgOnPrimaryDark, primaryDark)],
      ['dark text on primary hover', contrast(fgOnPrimaryDark, hoverDark)],
    ];
    for (const [what, ratio] of checks) expect(ratio, `${key}: ${what}`).toBeGreaterThanOrEqual(4.5);
  });

  it('blue repeats the :root accent so it is the default', () => {
    expect(token(rule('blue')!, '--accent')).toEqual(token(rootBody, '--accent'));
    expect(token(rule('blue')!, '--primary')).toEqual(token(rootBody, '--primary'));
  });

  it('graphite unread marks stand apart from muted text', () => {
    const [mutedLight, mutedDark] = token(rootBody, '--fg-muted');
    const [accentLight, accentDark] = token(rule('graphite')!, '--accent');
    expect(contrast(accentLight, mutedLight)).toBeGreaterThan(2);
    expect(contrast(accentDark, mutedDark)).toBeGreaterThan(1.5);
  });

  it('every key other than blue has a fallback for engines without color-mix()', () => {
    const fallback = css.slice(css.indexOf('@supports not (color: color-mix('));
    for (const key of ACCENTS.filter((k) => k !== 'blue')) expect(fallback).toContain(`[data-accent="${key}"]`);
  });
});
