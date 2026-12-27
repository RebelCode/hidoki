import { nativeSetTheme } from './native.ts';
import { notifyPrefs, readPref, usePref, writePref } from './prefs.ts';

// Appearance is per browser and never synced. System stores nothing, so it follows the OS;
// Light and Dark store 'light' / 'dark' under the same key as the old Dark mode switch.
const KEY = 'hidoki-theme';
const DARK_QUERY = '(prefers-color-scheme: dark)';

export type ThemeChoice = 'system' | 'light' | 'dark';
export const THEME_CHOICES: readonly ThemeChoice[] = ['system', 'light', 'dark'];

// Anything other than 'light' or 'dark' (nothing stored, or an unknown value) means System.
export function themeChoice(): ThemeChoice {
  const v = readPref(KEY);
  return v === 'dark' || v === 'light' ? v : 'system';
}

function systemDark(): boolean {
  try {
    return window.matchMedia(DARK_QUERY).matches;
  } catch {
    return false;
  }
}

// The theme the page shows right now, whatever the choice.
export function isDark(): boolean {
  const choice = themeChoice();
  return choice === 'system' ? systemDark() : choice === 'dark';
}

// Turns any CSS colour the browser resolved (oklch included) into #rrggbb, which every browser
// accepts in theme-color. Null when there is no canvas, or the colour is see-through (the
// stylesheet hasn't loaded yet).
function toHex(color: string): string | null {
  const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  ctx.fillStyle = color;
  ctx.fillRect(0, 0, 1, 1);
  const [r = 0, g = 0, b = 0, a = 0] = ctx.getImageData(0, 0, 1, 1).data;
  if (a === 0) return null;
  return '#' + [r, g, b].map((n) => n.toString(16).padStart(2, '0')).join('');
}

// The page background as it is painted now. --bg holds light-dark(), so it is read off an element
// that uses it rather than from the custom property itself.
function pageBackground(): string | null {
  const probe = document.createElement('div');
  probe.style.cssText = 'position:absolute;inline-size:0;block-size:0;background-color:var(--bg)';
  document.documentElement.appendChild(probe);
  try {
    const color = getComputedStyle(probe).backgroundColor;
    return color ? toHex(color) : null;
  } finally {
    probe.remove();
  }
}

// Browser chrome (and Android's bars in a plain browser) matches the chosen theme, not only the OS.
export function updateThemeColor(color: string | null = null): void {
  try {
    const value = color ?? pageBackground();
    if (!value) return;
    for (const meta of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')) meta.content = value;
  } catch {
    /* no layout yet, or no canvas: the static tags in index.html stay */
  }
}

export function applyTheme(choice: ThemeChoice = themeChoice()): void {
  const root = document.documentElement;
  if (choice === 'system') delete root.dataset.theme;
  else root.dataset.theme = choice;
  updateThemeColor();
  nativeSetTheme(choice);
}

export function setTheme(choice: ThemeChoice): void {
  // Write first so applyTheme and every usePref reader see the new value.
  writePref(KEY, choice === 'system' ? null : choice);
  applyTheme(choice);
}

// Every control (workspace menu, settings, command palette) reads the same value, so changing
// one updates the others, in this tab and in other tabs through the storage event.
export function useThemeChoice(): ThemeChoice {
  return usePref(themeChoice);
}

let started = false;

// Applies the stored choice and keeps following the OS while on System. Runs once, when main.tsx
// imports this file, so the right theme is set before the app first paints.
export function startTheme(): void {
  if (started || typeof document === 'undefined' || typeof window === 'undefined') return;
  started = true;
  applyTheme();
  // In development the stylesheet is injected just after this runs; read the colour once it is in.
  window.requestAnimationFrame?.(() => updateThemeColor());
  try {
    window.matchMedia(DARK_QUERY).addEventListener('change', () => {
      if (themeChoice() !== 'system') return;
      updateThemeColor();
      notifyPrefs();
    });
  } catch {
    /* an old browser without matchMedia listeners: theme-color catches up on the next change */
  }
  window.addEventListener('storage', (e) => {
    if (e.key === KEY || e.key === null) applyTheme();
  });
}

startTheme();
