// A workspace's accent colour is one of these palette keys, never a free colour, so every key can be
// checked for contrast in light and dark mode. The colour values live in styles.css ([data-accent]).
export const ACCENTS = ['blue', 'green', 'teal', 'rust', 'crimson', 'graphite'] as const;
export type AccentKey = (typeof ACCENTS)[number];
export const DEFAULT_ACCENT: AccentKey = 'blue';

// A key this build doesn't know (from a newer server) shows as Hidoki blue.
export function accentOf(value: string | null | undefined): AccentKey {
  return (ACCENTS as readonly string[]).includes(value ?? '') ? (value as AccentKey) : DEFAULT_ACCENT;
}

// Colours the app for the open workspace. null takes the attribute off, so signed-out pages keep
// Hidoki's own look.
export function applyAccent(value: string | null | undefined, root: HTMLElement = document.documentElement): void {
  if (value === null) delete root.dataset.accent;
  else root.dataset.accent = accentOf(value);
}
