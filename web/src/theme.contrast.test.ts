import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const css = readFileSync(new URL('./styles.css', import.meta.url), 'utf8');
const rootBlock = css.slice(css.indexOf(':root {'), css.indexOf('\n}\n', css.indexOf(':root {')));

type Oklch = [number, number, number, number];

// oklch(L C H / a) to linear sRGB, through OKLab (Björn Ottosson's matrices).
function toLinear([l, c, h]: Oklch): [number, number, number] {
  const hr = (h * Math.PI) / 180;
  const a = c * Math.cos(hr);
  const b = c * Math.sin(hr);
  const l_ = (l + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m_ = (l - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s_ = (l - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const clip = (v: number) => Math.min(1, Math.max(0, v));
  return [
    clip(4.0767416621 * l_ - 3.3077115913 * m_ + 0.2309699292 * s_),
    clip(-1.2684380046 * l_ + 2.6097574011 * m_ - 0.3413193965 * s_),
    clip(-0.0041960863 * l_ - 0.7034186147 * m_ + 1.707614701 * s_),
  ];
}

function parse(text: string): Oklch {
  const m = /oklch\(\s*([\d.]+)\s+([\d.]+)\s+([\d.]+|none)\s*(?:\/\s*([\d.]+))?\s*\)/.exec(text);
  if (!m) throw new Error('not an oklch colour: ' + text);
  return [Number(m[1]), Number(m[2]), m[3] === 'none' ? 0 : Number(m[3]), m[4] === undefined ? 1 : Number(m[4])];
}

// The dark half of a token's light-dark() pair in :root.
function dark(name: string): Oklch {
  const m = new RegExp(`\\s${name}:\\s*light-dark\\((oklch\\([^)]*\\)),\\s*(oklch\\([^)]*\\))\\)`).exec(rootBlock);
  if (!m) throw new Error('no light-dark pair for ' + name);
  return parse(m[2]!);
}

function rootValue(name: string): Oklch {
  const m = new RegExp(`\\s${name}:\\s*(oklch\\([^)]*\\));`).exec(rootBlock);
  if (!m) throw new Error('no value for ' + name);
  return parse(m[1]!);
}

// A see-through text colour is composited over its background first.
function luminance(fg: Oklch, bg?: Oklch): number {
  let rgb = toLinear(fg);
  if (fg[3] < 1 && bg) {
    const under = toLinear(bg);
    rgb = rgb.map((v, i) => v * fg[3] + under[i]! * (1 - fg[3])) as [number, number, number];
  }
  return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
}

function contrast(fg: Oklch, bg: Oklch): number {
  const a = luminance(fg, bg);
  const b = luminance(bg);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

describe('dark theme contrast', () => {
  const grounds = ['--bg', '--bg-side', '--bg-raised', '--surface'];
  for (const text of ['--fg', '--fg-body', '--fg-muted']) {
    for (const ground of grounds) {
      it(`${text} on ${ground} is at least 4.5:1`, () => {
        expect(contrast(dark(text), dark(ground))).toBeGreaterThanOrEqual(4.5);
      });
    }
  }

  it('reads as a faint violet night tint, not grey', () => {
    for (const ground of ['--bg-app', ...grounds]) {
      const [, c, h] = dark(ground);
      expect(c).toBeGreaterThanOrEqual(0.01);
      expect(c).toBeLessThanOrEqual(0.03);
      expect(h).toBe(292);
    }
  });

  it('uses the site cyan for links and focus', () => {
    expect(dark('--accent')).toEqual([0.84, 0.1, 225, 1]);
    for (const ground of grounds) expect(contrast(dark('--accent'), dark(ground))).toBeGreaterThanOrEqual(4.5);
  });
});

describe('the sun button', () => {
  const ends = [...css.matchAll(/--sun-button:\s*linear-gradient\(100deg,\s*(oklch\([^)]*\)),\s*(oklch\([^)]*\))\)/g)];

  it('is the site gradient', () => {
    expect(ends.length).toBeGreaterThan(0);
  });

  it('keeps its dark text at 4.5:1 on both ends of the gradient', () => {
    const text = rootValue('--night-deep');
    for (const [, from, to] of ends) {
      expect(contrast(text, parse(from!))).toBeGreaterThanOrEqual(4.5);
      expect(contrast(text, parse(to!))).toBeGreaterThanOrEqual(4.5);
    }
  });
});
