import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { clampSide, PAGE_MIN, SIDE_MAX, SIDE_MIN, sideKey, sideLimits } from './sidebarWidth.ts';

const KEY = 'hidoki-sidebar-width';
const css = readFileSync(new URL('../styles.css', import.meta.url), 'utf8');

describe('side menu width limits', () => {
  it('match the ones the stylesheet holds the column to', () => {
    expect(css).toContain(`--side-w: clamp(${SIDE_MIN}rem, var(--side-set, var(--side-default)), min(${SIDE_MAX}rem, 100vw - ${PAGE_MIN}rem));`);
    expect(css).toContain(`--side-default: ${sideLimits(90).fallback}rem;`);
    expect(css).toMatch(new RegExp(`@media \\(max-width: 75rem\\) \\{\\s*:root \\{ --side-default: ${sideLimits(75).fallback}rem; \\}`));
  });

  it('leave the page at least 48rem from the smallest desktop window up, with the default always allowed', () => {
    for (let vw = 64; vw <= 200; vw += 0.5) {
      const l = sideLimits(vw);
      expect(vw - l.max).toBeGreaterThanOrEqual(48);
      expect(clampSide(l.fallback, l)).toBe(l.fallback);
      expect(l.max).toBeGreaterThan(l.min);
    }
  });

  it('bring a wide choice down as the window shrinks', () => {
    expect(clampSide(28, sideLimits(90))).toBe(28);
    expect(clampSide(28, sideLimits(64))).toBe(16);
  });
});

describe('keys on the handle', () => {
  const l = sideLimits(90);
  it('move the edge the way the arrow points, in both reading directions', () => {
    expect(sideKey('ArrowRight', 17, l, false)).toBe(17.5);
    expect(sideKey('ArrowLeft', 17, l, false)).toBe(16.5);
    expect(sideKey('ArrowRight', 17, l, true)).toBe(16.5);
    expect(sideKey('ArrowLeft', 17, l, true)).toBe(17.5);
  });

  it('land on whole steps after a drag', () => {
    expect(sideKey('ArrowRight', 16.813, l, false)).toBe(17);
    expect(sideKey('ArrowLeft', 17.188, l, false)).toBe(17);
  });

  it('go to the narrowest and widest, and stop there', () => {
    expect(sideKey('Home', 17, l, false)).toBe(14);
    expect(sideKey('End', 17, l, false)).toBe(28);
    expect(sideKey('ArrowLeft', 14, l, false)).toBe(14);
    expect(sideKey('ArrowRight', 28, l, false)).toBe(28);
  });

  it('leave other keys alone', () => {
    for (const key of ['ArrowUp', 'ArrowDown', 'Enter', 'Tab', 'j']) expect(sideKey(key, 17, l, false)).toBeNull();
  });
});

describe('the kept width', () => {
  const store = new Map<string, string>();
  const vars = new Map<string, string>();
  let blocked = false;
  let onStorage: (e: { key: string | null }) => void = () => undefined;
  const open = () => { if (blocked) throw new Error('storage is blocked'); };

  // A fresh page load with what's in storage now.
  const load = async () => {
    vars.clear();
    vi.resetModules();
    return import('./sidebarWidth.ts');
  };

  beforeEach(() => {
    store.clear();
    blocked = false;
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => (open(), store.get(k) ?? null),
      setItem: (k: string, v: string) => (open(), void store.set(k, v)),
      removeItem: (k: string) => (open(), void store.delete(k)),
    });
    vi.stubGlobal('document', { documentElement: { style: { setProperty: (k: string, v: string) => void vars.set(k, v), removeProperty: (k: string) => void vars.delete(k) } } });
    vi.stubGlobal('window', { addEventListener: (type: string, fn: typeof onStorage) => { if (type === 'storage') onStorage = fn; }, removeEventListener: () => undefined, dispatchEvent: () => true });
    return () => vi.unstubAllGlobals();
  });

  it('is on the page as soon as the module loads, which main.tsx does before it renders', async () => {
    store.set(KEY, '21.5');
    const m = await load();
    expect(vars.get('--side-set')).toBe('21.5rem');
    expect(m.sidebarWidth()).toBe(21.5);
    const main = readFileSync(new URL('../main.tsx', import.meta.url), 'utf8');
    const at = main.indexOf("import './lib/sidebarWidth.ts';");
    expect(at).toBeGreaterThan(-1);
    expect(at).toBeLessThan(main.indexOf('createRoot('));
    expect(at).toBeLessThan(main.indexOf("from './App.tsx'"));
  });

  it('survives a reload, and a reset removes it', async () => {
    const m = await load();
    expect(vars.has('--side-set')).toBe(false);
    m.setSidebarWidth(20.12345);
    expect(store.get(KEY)).toBe('20.123');
    expect((await load()).sidebarWidth()).toBe(20.123);
    m.setSidebarWidth(null);
    expect(store.has(KEY)).toBe(false);
    expect(vars.has('--side-set')).toBe(false);
  });

  it('ignores a value that is not a width', async () => {
    for (const bad of ['wide', '', '-4', '0', 'Infinity', 'NaN']) {
      store.set(KEY, bad);
      expect((await load()).sidebarWidth(), bad).toBeNull();
      expect(vars.has('--side-set'), bad).toBe(false);
    }
  });

  it('follows a change made in another tab', async () => {
    const m = await load();
    store.set(KEY, '19');
    onStorage({ key: KEY });
    expect(vars.get('--side-set')).toBe('19rem');
    expect(m.sidebarWidth()).toBe(19);
    store.clear();
    onStorage({ key: null });
    expect(m.sidebarWidth()).toBeNull();
  });

  it('lasts until reload when storage is blocked', async () => {
    blocked = true;
    const m = await load();
    m.setSidebarWidth(18);
    expect(m.sidebarWidth()).toBe(18);
    expect(vars.get('--side-set')).toBe('18rem');
  });
});
