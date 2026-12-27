import { useSyncExternalStore } from 'react';
import { initialState, type State } from './state.ts';

type Listener = () => void;

let state: State = initialState();
const listeners = new Set<Listener>();

export function getState(): State {
  return state;
}

export function setState(update: (s: State) => State): void {
  const next = update(state);
  if (next === state) return;
  state = next;
  listeners.forEach((l) => l());
}

export function resetState(): void {
  state = initialState();
  listeners.forEach((l) => l());
}

function subscribe(l: Listener): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}

export function useStore<T>(selector: (s: State) => T): T {
  return useSyncExternalStore(subscribe, () => selector(state));
}
