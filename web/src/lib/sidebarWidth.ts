import { readPref, writePref } from './prefs.ts';

// How wide the side menu is, picked by dragging its edge. Per browser and never synced, like the theme.
// It's in rem, so it grows with the browser's text size.
const KEY = 'hidoki-sidebar-width';

// --side-w in styles.css holds the column to the same limits, so a smaller window narrows it without any script.
export const SIDE_MIN = 14;
export const SIDE_MAX = 28;
// What the page beside it always keeps: the width under which the app goes to its phone layout.
export const PAGE_MIN = 48;
const STEP = 0.5;

export interface SideLimits { min: number; max: number; fallback: number }

export function sideLimits(viewport: number): SideLimits {
  return { min: SIDE_MIN, max: Math.max(SIDE_MIN, Math.min(SIDE_MAX, viewport - PAGE_MIN)), fallback: viewport <= 75 ? 14 : 17 };
}

export const clampSide = (rem: number, l: SideLimits): number => Math.min(Math.max(rem, l.min), l.max);

// Where a key on the handle takes the width, or null for a key it doesn't use. Arrows move the edge the way
// they point and land on whole steps, so the default is always one of the stops.
export function sideKey(key: string, width: number, l: SideLimits, rtl: boolean): number | null {
  if (key === 'Home') return l.min;
  if (key === 'End') return l.max;
  if (key !== 'ArrowLeft' && key !== 'ArrowRight') return null;
  const wider = (key === 'ArrowRight') !== rtl;
  return clampSide((wider ? Math.floor(width / STEP) + 1 : Math.ceil(width / STEP) - 1) * STEP, l);
}

function stored(): number | null {
  const n = Number(readPref(KEY));
  return n > 0 && Number.isFinite(n) ? n : null;
}

// Kept here too, so the choice lasts until reload where storage is blocked.
let chosen: number | null = null;

export const sidebarWidth = (): number | null => chosen;

// Shows a width without keeping it, while the edge is being dragged.
export function showSidebarWidth(rem: number | null): void {
  const { style } = document.documentElement;
  if (rem === null) style.removeProperty('--side-set');
  else style.setProperty('--side-set', rem + 'rem');
}

// null goes back to the default.
export function setSidebarWidth(rem: number | null): void {
  chosen = rem === null ? null : Math.round(rem * 1000) / 1000;
  showSidebarWidth(chosen);
  writePref(KEY, chosen === null ? null : String(chosen));
}

// Runs when main.tsx imports this file, so the first paint already has the width.
if (typeof document !== 'undefined' && typeof window !== 'undefined') {
  const load = () => {
    chosen = stored();
    showSidebarWidth(chosen);
  };
  load();
  // Another tab changed it. This listener is added before any usePref reader's, so they see the new value.
  window.addEventListener('storage', (e) => {
    if (e.key === KEY || e.key === null) load();
  });
}
