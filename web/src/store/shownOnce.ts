import type { Reveal } from '../views/admin/githubEvents.ts';

// What the server shows once, so closing the settings doesn't lose it. Memory only, and it ends with the session.
const kept = new Map<string, Reveal[]>();
let session = 0;

export const shownSession = () => session;
export const keptReveals = (key: string) => kept.get(key) ?? [];
export const keepReveals = (key: string, reveals: Reveal[]) => void (reveals.length ? kept.set(key, reveals) : kept.delete(key));

export function forgetShownOnce(): void {
  session++;
  kept.clear();
}
