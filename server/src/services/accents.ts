// The accent colours a workspace can pick, in the order every app shows them. Each key maps to
// colour values in the clients (web styles.css, iOS and Mac Theme.swift), all checked for contrast in
// light and dark mode, so the server stores only the key and never a free colour value.
export const ACCENTS = ['blue', 'green', 'teal', 'rust', 'crimson', 'graphite'] as const;
export type AccentKey = (typeof ACCENTS)[number];
export const DEFAULT_ACCENT: AccentKey = 'blue';

export const isAccent = (value: unknown): value is AccentKey => (ACCENTS as readonly unknown[]).includes(value);

// A stored key the server no longer knows (or NULL from before accents existed) reads as Hidoki blue.
export const accentOf = (value: string | null | undefined): AccentKey => (isAccent(value) ? value : DEFAULT_ACCENT);
