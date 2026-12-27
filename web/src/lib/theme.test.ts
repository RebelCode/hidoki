import { beforeEach, describe, expect, it, vi } from 'vitest';

// A small fake page: storage, the root element, theme-color tags, a canvas that "paints" the
// colour the probe resolves to, and a system dark setting the tests can flip.
const store = new Map<string, string>();
const root = { dataset: {} as Record<string, string | undefined>, appendChild: () => undefined };
const metas = [{ content: '#ffffff' }, { content: '#161616' }];
const PAINT: Record<string, [number, number, number, number]> = {
  light: [255, 255, 255, 255],
  dark: [21, 23, 28, 255],
  none: [0, 0, 0, 0],
};
let prefersDark = false;
let painted: keyof typeof PAINT = 'light';
const mediaListeners: (() => void)[] = [];
const windowListeners = new Map<string, ((e: unknown) => void)[]>();

Object.assign(globalThis, {
  document: {
    documentElement: root,
    createElement: (tag: string) =>
      tag === 'canvas'
        ? { getContext: () => ({ fillStyle: '', fillRect: () => undefined, getImageData: () => ({ data: PAINT[painted] }) }) }
        : { style: {}, remove: () => undefined },
    querySelectorAll: () => metas,
  },
  getComputedStyle: () => ({ backgroundColor: 'oklch(0.5 0 0)' }),
  localStorage: {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  },
  window: {
    matchMedia: () => ({ matches: prefersDark, addEventListener: (_: string, fn: () => void) => mediaListeners.push(fn) }),
    addEventListener: (type: string, fn: (e: unknown) => void) => windowListeners.set(type, [...(windowListeners.get(type) ?? []), fn]),
    removeEventListener: () => undefined,
    dispatchEvent: () => true,
  },
});

vi.mock('./native.ts', () => ({ nativeSetTheme: vi.fn() }));
const { nativeSetTheme } = await import('./native.ts');
const theme = await import('./theme.ts');

// The OS switches between light and dark, as it does at sunset.
function systemChanges(dark: boolean) {
  prefersDark = dark;
  painted = root.dataset.theme === 'light' ? 'light' : root.dataset.theme === 'dark' || dark ? 'dark' : 'light';
  for (const fn of mediaListeners) fn();
}

beforeEach(() => {
  store.clear();
  delete root.dataset.theme;
  prefersDark = false;
  painted = 'light';
  metas[0]!.content = '#ffffff';
  metas[1]!.content = '#161616';
  vi.mocked(nativeSetTheme).mockClear();
});

describe('appearance', () => {
  it('defaults to System, which follows the OS', () => {
    expect(theme.themeChoice()).toBe('system');
    expect(theme.isDark()).toBe(false);
    prefersDark = true;
    expect(theme.isDark()).toBe(true);
  });

  it('stores Light and Dark, and System removes the key', () => {
    painted = 'dark';
    theme.setTheme('dark');
    expect(store.get('hidoki-theme')).toBe('dark');
    expect(root.dataset.theme).toBe('dark');
    expect(theme.isDark()).toBe(true);
    theme.setTheme('light');
    expect(store.get('hidoki-theme')).toBe('light');
    expect(root.dataset.theme).toBe('light');
    theme.setTheme('system');
    expect(store.has('hidoki-theme')).toBe(false);
    expect(root.dataset.theme).toBeUndefined();
    expect(theme.themeChoice()).toBe('system');
  });

  it('loads a dark choice stored by the old Dark mode switch', () => {
    store.set('hidoki-theme', 'dark');
    theme.applyTheme();
    expect(theme.themeChoice()).toBe('dark');
    expect(root.dataset.theme).toBe('dark');
  });

  it('treats an unknown stored value as System', () => {
    store.set('hidoki-theme', 'banana');
    expect(theme.themeChoice()).toBe('system');
    theme.applyTheme();
    expect(root.dataset.theme).toBeUndefined();
  });

  it('sets theme-color from the painted background on every change', () => {
    painted = 'dark';
    theme.setTheme('dark');
    expect(metas.map((m) => m.content)).toEqual(['#15171c', '#15171c']);
    painted = 'light';
    theme.setTheme('light');
    expect(metas.map((m) => m.content)).toEqual(['#ffffff', '#ffffff']);
  });

  it('leaves theme-color alone while the stylesheet has not loaded', () => {
    painted = 'none';
    theme.setTheme('dark');
    expect(metas.map((m) => m.content)).toEqual(['#ffffff', '#161616']);
  });

  it('updates theme-color live when the OS changes while on System', () => {
    theme.setTheme('system');
    systemChanges(true);
    expect(metas.map((m) => m.content)).toEqual(['#15171c', '#15171c']);
    systemChanges(false);
    expect(metas.map((m) => m.content)).toEqual(['#ffffff', '#ffffff']);
  });

  it('ignores OS changes while on Light or Dark', () => {
    theme.setTheme('light');
    systemChanges(true);
    expect(metas.map((m) => m.content)).toEqual(['#ffffff', '#ffffff']);
    expect(theme.isDark()).toBe(false);
    painted = 'dark';
    theme.setTheme('dark');
    systemChanges(false);
    expect(metas.map((m) => m.content)).toEqual(['#15171c', '#15171c']);
    expect(theme.isDark()).toBe(true);
  });

  it('tells the native shell the choice', () => {
    theme.setTheme('dark');
    theme.setTheme('system');
    expect(vi.mocked(nativeSetTheme).mock.calls).toEqual([['dark'], ['system']]);
  });

  it('follows a change made in another tab', () => {
    store.set('hidoki-theme', 'dark');
    for (const fn of windowListeners.get('storage') ?? []) fn({ key: 'hidoki-theme' });
    expect(root.dataset.theme).toBe('dark');
    expect(nativeSetTheme).toHaveBeenCalledWith('dark');
  });
});
