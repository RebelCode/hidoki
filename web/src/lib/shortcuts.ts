import { useSyncExternalStore } from 'react';
import { request } from '../api/client.ts';
import type { Id } from '../api/types.ts';
import { ALL_HOTKEYS, keysOf, keyLabel, parseChord, type HotkeyId } from './hotkeys.ts';
import { t } from '../i18n/index.ts';

// A person's own shortcuts (BUTLER.md, custom shortcuts): a key or sequence bound to a built-in
// action, a place, or a routine of butler steps that replays without the model.

export type PlaceKind = 'channel' | 'conversation' | 'inbox' | 'done' | 'saved' | 'mentions' | 'messages' | 'search';
export type Place = { place: PlaceKind; id?: Id; query?: string };
export type RoutineStep = { action: { tool: string; args: Record<string, unknown> }; description: string };

export type ShortcutTarget =
  | { kind: 'action'; target: { action: string } }
  | { kind: 'place'; target: Place }
  | { kind: 'routine'; target: { steps: RoutineStep[] } };

export type Shortcut = ShortcutTarget & { id: Id; workspaceId: Id; keys: string; label: string; createdAt: number; updatedAt: number };
export type ShortcutInput = ShortcutTarget & { keys: string; label?: string };
export type StepResult = RoutineStep & { ok: boolean; status: number; error?: { code: string; message: string } };

export const shortcutsApi = {
  list: (ws: Id) => request<{ data: Shortcut[] }>('GET', `/workspaces/${ws}/shortcuts`).then((b) => b.data),
  create: (ws: Id, input: ShortcutInput) => request<Shortcut>('POST', `/workspaces/${ws}/shortcuts`, input),
  update: (id: Id, patch: Partial<ShortcutInput>) => request<Shortcut>('PATCH', `/shortcuts/${id}`, patch),
  remove: (id: Id) => request<unknown>('DELETE', `/shortcuts/${id}`),
  run: (id: Id) => request<{ results: StepResult[] }>('POST', `/shortcuts/${id}/run`, {}).then((b) => b.results),
};

// Keys in one spelling, so "Shift+E" and "shift+e" or "Mod+Shift+k" and "Mod+Shift+K" compare equal.
export function canonicalChord(chord: string): string {
  const p = parseChord(chord);
  const key = p.key.length === 1 ? p.key.toLowerCase() : p.key;
  return [p.mod && 'Mod', p.alt && 'Alt', p.shift && 'Shift', key].filter(Boolean).join('+');
}

export const canonicalKeys = (keys: string): string => keys.trim().split(/\s+/).map(canonicalChord).join(' ');

const NAMED = new Set(['Enter', 'Escape', 'Backspace', 'Delete', 'Tab', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']);

// The chord a key press records as, or null for a press that can't be one on its own (a modifier,
// Alt with a character, which macOS turns into another character, or a dead key).
export function chordFromEvent(e: { key: string; code?: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean }, mac: boolean): string | null {
  if (['Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'Dead', 'Process', 'Unidentified'].includes(e.key)) return null;
  const mod = mac ? e.metaKey : e.ctrlKey;
  const named = NAMED.has(e.key) || /^F([1-9]|1[0-2])$/.test(e.key);
  if (!named && e.key.length !== 1) return null;
  if (e.altKey && !named) return null;
  if (e.key === ' ') return null;
  const letter = e.key.length === 1 && e.key.toLowerCase() !== e.key.toUpperCase();
  // Shift on a symbol is already in the symbol ("?" is Shift+/), so it isn't recorded twice.
  const shift = e.shiftKey && (letter || named);
  return [mod && 'Mod', e.altKey && 'Alt', shift && 'Shift', letter ? e.key.toLowerCase() : e.key].filter(Boolean).join('+');
}

export type Clash = { label: string; keys: string };

// Two bindings clash when one is the other or starts it: "g" would fire before "g i" could finish.
const overlaps = (a: string, b: string) => {
  const x = a.split(' ');
  const y = b.split(' ');
  const n = Math.min(x.length, y.length);
  return x.slice(0, n).join(' ') === y.slice(0, n).join(' ');
};

type Bound = ShortcutTarget & { id: Id; keys: string; label: string };

export function findClash(keys: string, own: Bound[], opts: { mac: boolean; exceptId?: Id; describe?: (s: Bound) => string }): Clash | null {
  const mine = canonicalKeys(keys);
  for (const def of ALL_HOTKEYS) {
    if (def.local || def.id === 'commentQuote') continue;
    for (const k of keysOf(def, opts.mac)) {
      if (overlaps(mine, canonicalKeys(k))) return { label: def.label, keys: keyLabel(k, opts.mac) };
    }
  }
  for (const s of own) {
    if (s.id === opts.exceptId) continue;
    if (overlaps(mine, canonicalKeys(s.keys))) return { label: opts.describe?.(s) ?? (s.label || s.keys), keys: keyLabel(s.keys, opts.mac) };
  }
  return null;
}

const PLACE_TEXT: Record<PlaceKind, string> = { get channel() { return t('lib.shortcuts.open'); }, get conversation() { return t('lib.shortcuts.openTheConversation'); }, get inbox() { return t('lib.shortcuts.goToInbox'); }, get done() { return t('lib.shortcuts.goToDone'); }, get saved() { return t('lib.shortcuts.goToSaved'); }, get mentions() { return t('lib.shortcuts.goToMentions'); }, get messages() { return t('lib.shortcuts.goToMessages'); }, get search() { return t('lib.shortcuts.searchFor'); } };

export function describeShortcut(s: ShortcutTarget, names: { channel: (id: Id) => string | undefined; conversation: (id: Id) => string | undefined }): string {
  if (s.kind === 'action') return builtinLabel(s.target.action);
  if (s.kind === 'routine') return t('lib.shortcuts.runChanges', { count: s.target.steps.length });
  const p = s.target;
  if (p.place === 'channel') return PLACE_TEXT.channel + (names.channel(p.id!) ?? t('lib.shortcuts.channelId', { id: p.id! }));
  if (p.place === 'conversation') return PLACE_TEXT.conversation + (names.conversation(p.id!) ?? String(p.id));
  if (p.place === 'search') return `${PLACE_TEXT.search}“${p.query ?? ''}”`;
  return PLACE_TEXT[p.place];
}

export const isBuiltinAction = (id: string): id is HotkeyId => ALL_HOTKEYS.some((d) => d.id === id && !d.local);
export const builtinLabel = (id: string): string => ALL_HOTKEYS.find((d) => d.id === id)?.label ?? id;

// The loaded shortcuts for the workspace in view, shared by the hotkey handler, the palette and settings.
let loaded: { ws: Id | null; items: Shortcut[] } = { ws: null, items: [] };
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((fn) => fn());

export function setShortcuts(ws: Id, items: Shortcut[]): void {
  loaded = { ws, items: [...items].sort((a, b) => a.keys.localeCompare(b.keys)) };
  emit();
}

export async function loadShortcuts(ws: Id): Promise<Shortcut[]> {
  try {
    const items = await shortcutsApi.list(ws);
    setShortcuts(ws, items);
    return items;
  } catch {
    // A server without shortcuts (older, or a hosted plan that hides them) just has none.
    if (loaded.ws !== ws) setShortcuts(ws, []);
    return loaded.items;
  }
}

export const getShortcuts = () => loaded;

export function useShortcuts(): { ws: Id | null; items: Shortcut[] } {
  return useSyncExternalStore((fn) => {
    listeners.add(fn);
    return () => void listeners.delete(fn);
  }, getShortcuts);
}

// A routine handed over from the butler panel to Settings > Shortcuts, which opens with it ready to bind.
const DRAFT_KEY = 'hidoki:routine-draft';
export function stashRoutineDraft(ws: Id, steps: RoutineStep[], label: string): void {
  sessionStorage.setItem(DRAFT_KEY, JSON.stringify({ ws, steps, label }));
}
export function takeRoutineDraft(): { ws: Id; steps: RoutineStep[]; label: string } | null {
  const raw = sessionStorage.getItem(DRAFT_KEY);
  sessionStorage.removeItem(DRAFT_KEY);
  try {
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}
