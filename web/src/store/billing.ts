import { api } from '../api/client.ts';
import { getState, setState, useStore } from './store.ts';

export async function refreshWorkspaces(): Promise<void> {
  const me = await api.me();
  setState((s) => ({ ...s, workspaces: me.workspaces }));
}

export function useReadOnly(): boolean {
  return useStore((s) => s.workspaces.find((w) => w.id === s.wsId)?.readOnly === true);
}

export function isReadOnly(): boolean {
  const s = getState();
  return s.workspaces.find((w) => w.id === s.wsId)?.readOnly === true;
}

let checking: Promise<void> | null = null;
let checkAgain = false;

// A 402 doesn't say which workspace is read-only, and a slow request can answer 402 after the
// workspace was paid for. So the read-only flags come from the server, never from the 402 itself.
export function syncReadOnly(): Promise<void> {
  if (checking) {
    checkAgain = true;
    return checking;
  }
  checking = (async () => {
    do {
      checkAgain = false;
      const me = await api.me();
      const fresh = new Map(me.workspaces.map((w) => [w.id, w.readOnly]));
      setState((s) => ({
        ...s,
        workspaces: s.workspaces.map((w) => (fresh.has(w.id) && fresh.get(w.id) !== w.readOnly ? { ...w, readOnly: fresh.get(w.id) } : w)),
      }));
    } while (checkAgain);
  })()
    .catch(() => {})
    .finally(() => {
      checking = null;
    });
  return checking;
}
