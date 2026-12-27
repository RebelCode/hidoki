import { createElement, lazy, Suspense, useState, type ComponentType, type ReactNode } from 'react';
import { ChunkBoundary } from '../ui/ChunkBoundary.tsx';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Component = ComponentType<any>;
type Loader<C extends Component> = () => Promise<{ default: C }>;
type Preloadable = { preload: () => Promise<unknown> };

const RELOAD_KEY = 'chunk-reload:' + import.meta.url;
const RELOAD_WINDOW_MS = 60_000;

export type ChunkEnv = { retries: number; delay: number; reload: () => void; storage: Pick<Storage, 'getItem' | 'setItem'> | null; now: () => number };

function defaultEnv(): ChunkEnv {
  let storage: ChunkEnv['storage'] = null;
  try {
    storage = sessionStorage;
  } catch {
    storage = null;
  }
  return { retries: 1, delay: 400, reload: () => location.reload(), storage, now: Date.now };
}

// A chunk that 404s after a deploy won't come back, so after the retries the page reloads once to pick up the new build.
// The sessionStorage stamp stops a second reload inside a minute; after that the error reaches the local boundary.
export async function loadChunk<T>(loader: () => Promise<T>, env: ChunkEnv = defaultEnv()): Promise<T> {
  let last: unknown;
  for (let i = 0; i <= env.retries; i++) {
    try {
      return await loader();
    } catch (e) {
      last = e;
      if (i < env.retries) await new Promise((r) => setTimeout(r, env.delay));
    }
  }
  const at = Number(env.storage?.getItem(RELOAD_KEY) ?? 0);
  if (env.storage && !(at && env.now() - at < RELOAD_WINDOW_MS)) {
    env.storage.setItem(RELOAD_KEY, String(env.now()));
    env.reload();
    return new Promise<T>(() => {});
  }
  throw last;
}

const preloads: Array<() => Promise<unknown>> = [];

// A dialog that stays out of the first bundle. Nothing renders until it's first opened, then it stays mounted so
// Dialog's own open/close handling is unchanged. preloadLazy() fetches the chunk once the app is idle, so opening it
// doesn't wait on the network.
export function lazyDialog<C extends Component>(loader: Loader<C>): C & Preloadable {
  const Inner = lazy(() => loadChunk(loader));
  const Wrapped = (props: { open: boolean }) => {
    const [seen, setSeen] = useState(props.open);
    if (props.open && !seen) setSeen(true);
    if (!seen) return null;
    return createElement(ChunkBoundary, { quiet: true }, createElement(Suspense, { fallback: null }, createElement(Inner as Component, props)));
  };
  return track(Wrapped as unknown as C, loader);
}

// A view that renders in place of its route; the fallback shows only if the chunk isn't loaded yet.
export function lazyView<C extends Component>(loader: Loader<C>, fallback: ReactNode = null): C & Preloadable {
  const Inner = lazy(() => loadChunk(loader));
  const Wrapped = (props: object) => createElement(ChunkBoundary, null, createElement(Suspense, { fallback }, createElement(Inner as Component, props)));
  return track(Wrapped as unknown as C, loader);
}

function track<C extends Component>(component: C, loader: Loader<C>): C & Preloadable {
  let loading: Promise<unknown> | undefined;
  const preload = () => (loading ??= loadChunk(loader, { ...defaultEnv(), storage: null }).catch(() => { loading = undefined; }));
  preloads.push(preload);
  return Object.assign(component, { preload });
}

export function preloadLazy(): Promise<unknown> {
  return Promise.all(preloads.map((p) => p()));
}

export function preloadWhenIdle(run: () => unknown = preloadLazy): () => void {
  const w = window as Window & { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number; cancelIdleCallback?: (id: number) => void };
  if (w.requestIdleCallback) {
    const id = w.requestIdleCallback(() => void run(), { timeout: 4000 });
    return () => w.cancelIdleCallback?.(id);
  }
  const id = window.setTimeout(() => void run(), 1500);
  return () => window.clearTimeout(id);
}
