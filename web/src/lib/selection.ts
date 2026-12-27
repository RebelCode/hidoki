import type { Id } from '../api/types.ts';

// Select mode over a thread list. The mode can be on with nothing picked, so "Select" in a menu
// shows the bar before the first row is chosen. anchor is the last row clicked, for Shift+click.
export type Selection = { mode: boolean; picked: Id[]; anchor: Id | null };

export const NO_SELECTION: Selection = { mode: false, picked: [], anchor: null };

export const isSelecting = (s: Selection) => s.mode || s.picked.length > 0;

// Turns the mode on, picking one row when the way in was a row (its checkbox, long-press menu).
export function enter(s: Selection, id?: Id): Selection {
  if (id === undefined) return { ...s, mode: true };
  return { mode: true, picked: s.picked.includes(id) ? s.picked : [...s.picked, id], anchor: id };
}

// Click toggles one row; Shift+click adds the range from the anchor. Unchecking the last row keeps
// the mode on: only Close, Esc or a finished action end it.
export function toggle(s: Selection, ids: Id[], id: Id, range: boolean): Selection {
  const from = s.anchor !== null ? ids.indexOf(s.anchor) : -1;
  const to = ids.indexOf(id);
  if (range && from >= 0 && to >= 0) {
    const span = ids.slice(Math.min(from, to), Math.max(from, to) + 1);
    return { mode: true, picked: [...new Set([...s.picked, ...span])], anchor: id };
  }
  return { mode: true, picked: s.picked.includes(id) ? s.picked.filter((x) => x !== id) : [...s.picked, id], anchor: id };
}

// The loaded rows of the current list, nothing more.
export const selectAll = (s: Selection, ids: Id[]): Selection => ({ ...s, mode: true, picked: [...ids] });

export const clearPicks = (s: Selection): Selection => ({ ...s, picked: [], anchor: null });

// Rows that left the list (done elsewhere, moved, deleted) leave the selection too.
export const visiblePicks = (s: Selection, ids: Id[]): Id[] => s.picked.filter((id) => ids.includes(id));
