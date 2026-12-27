import { now } from '../db/db.ts';
import type { Deps } from '../http.ts';

// One loop for every job that runs at a set time: scheduled posts (Send later), and later
// reminders, poll closing, recurring threads and follow-ups. Each feature registers a sweep; the
// loop runs every sweep at startup and every 30 seconds, never two ticks at once, and stops by
// itself once the database is closed. A sweep that throws is logged and the others still run.
//
//   registerSweep('reminders', { run: (deps, at) => sweepReminders(deps, at) });
//
// A sweep finds what is due at `at` (seconds) and handles a short batch of it; what's left goes in
// the next tick. `start` runs once before the first tick, to recover work a restart cut short.

export type SweepFn = (deps: Deps, at: number) => unknown | Promise<unknown>;
export type Sweep = { run: SweepFn; start?: (deps: Deps) => void };

export const SCHEDULER_EVERY_MS = 30_000;

const sweeps = new Map<string, Sweep>();

// Adds a sweep, or replaces the one with that name. Registering at module load is fine: the loop
// reads the list on every tick.
export function registerSweep(name: string, sweep: Sweep | SweepFn): void {
  sweeps.set(name, typeof sweep === 'function' ? { run: sweep } : sweep);
}

export function unregisterSweep(name: string): void {
  sweeps.delete(name);
}

export const sweepNames = (): string[] => [...sweeps.keys()];

// Every sweep once, in the order they were registered. Returns the names of the ones that failed.
export async function runSweeps(deps: Deps, at = now()): Promise<string[]> {
  const failed: string[] = [];
  for (const [name, sweep] of [...sweeps]) {
    if (!deps.db.isOpen) break;
    try {
      await sweep.run(deps, at);
    } catch (err) {
      failed.push(name);
      if (deps.db.isOpen) console.error(`scheduler: ${name} failed`, err);
    }
  }
  return failed;
}

export type Scheduler = { stop(): void; tick(): Promise<void> };

export function startScheduler(deps: Deps, opts: { everyMs?: number } = {}): Scheduler {
  let busy = false;
  let stopped = false;
  for (const [name, sweep] of [...sweeps]) {
    try {
      sweep.start?.(deps);
    } catch (err) {
      console.error(`scheduler: starting ${name} failed`, err);
    }
  }
  const tick = async () => {
    if (busy || stopped) return;
    if (!deps.db.isOpen) return stop();
    busy = true;
    try {
      await runSweeps(deps);
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(() => void tick(), opts.everyMs ?? SCHEDULER_EVERY_MS);
  timer.unref();
  const first = setTimeout(() => void tick(), 0);
  first.unref();
  function stop() {
    stopped = true;
    clearInterval(timer);
    clearTimeout(first);
  }
  return { stop, tick };
}
