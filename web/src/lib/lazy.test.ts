import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ChunkBoundary } from '../ui/ChunkBoundary.tsx';
import { loadChunk, preloadLazy, lazyView, type ChunkEnv } from './lazy.ts';

const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8');

describe('preloading', () => {
  it('fetches each lazy chunk once, however often it is asked', async () => {
    let loads = 0;
    const View = lazyView(async () => {
      loads++;
      return { default: () => null };
    });
    await preloadLazy();
    await View.preload();
    await preloadLazy();
    expect(loads).toBe(1);
  });

  it('tries again after a failed fetch', async () => {
    let loads = 0;
    const View = lazyView(async () => {
      loads++;
      if (loads === 1) throw new Error('offline');
      return { default: () => null };
    });
    await View.preload();
    await View.preload();
    expect(loads).toBe(2);
  });
});

function env(over: Partial<ChunkEnv> = {}) {
  const store = new Map<string, string>();
  const calls = { reloads: 0 };
  const e: ChunkEnv = { retries: 1, delay: 0, reload: () => void calls.reloads++, storage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => void store.set(k, v) }, now: () => 1_000_000, ...over };
  return { e, calls };
}

describe('a chunk that fails to load', () => {
  it('is retried before giving up', async () => {
    let n = 0;
    const { e, calls } = env();
    const v = await loadChunk(async () => (++n === 1 ? Promise.reject(new Error('404')) : 'ok'), e);
    expect(v).toBe('ok');
    expect(n).toBe(2);
    expect(calls.reloads).toBe(0);
  });

  it('reloads the page once when every try fails, then surfaces the error instead of looping', async () => {
    let n = 0;
    const { e, calls } = env();
    const first = loadChunk(async () => { n++; throw new Error('404'); }, e);
    const settled = await Promise.race([first.then(() => 'resolved', () => 'rejected'), new Promise((r) => setTimeout(() => r('pending'), 50))]);
    expect(settled).toBe('pending');
    expect(n).toBe(2);
    expect(calls.reloads).toBe(1);
    await expect(loadChunk(async () => { throw new Error('404 again'); }, e)).rejects.toThrow('404 again');
    expect(calls.reloads).toBe(1);
  });

  it('reloads again for a later deploy, once the earlier stamp is old', async () => {
    const { e, calls } = env();
    void loadChunk(async () => { throw new Error('x'); }, e);
    await new Promise((r) => setTimeout(r, 20));
    expect(calls.reloads).toBe(1);
    const later = { ...e, now: () => 1_000_000 + 120_000 };
    void loadChunk(async () => { throw new Error('x'); }, later);
    await new Promise((r) => setTimeout(r, 20));
    expect(calls.reloads).toBe(2);
  });

  it('is never reloaded over by an idle preload', async () => {
    let n = 0;
    const View = lazyView(async () => { n++; throw new Error('404'); });
    await View.preload();
    expect(n).toBe(2);
  });

  it('stays inside its boundary: the error state replaces the pane, not the app', () => {
    const b = new ChunkBoundary({ children: 'pane' });
    expect(b.render()).toBe('pane');
    b.state = ChunkBoundary.getDerivedStateFromError(new Error('404'));
    expect(b.render()).not.toBe('pane');
    const quiet = new ChunkBoundary({ children: 'dialog', quiet: true });
    quiet.state = ChunkBoundary.getDerivedStateFromError(new Error('404'));
    expect(quiet.render()).toBeNull();
  });

  it('is wrapped in a boundary by lazyView and lazyDialog', () => {
    const src = read('./lazy.ts');
    expect(src.match(/createElement\(ChunkBoundary/g)?.length).toBe(2);
  });
});

// These views stay out of the first bundle: a static import anywhere in the shell pulls them back in.
describe('first-bundle imports', () => {
  const shell = ['../views/Shell.tsx', '../views/Sidebar.tsx', '../views/Lists.tsx', '../views/MessagesPane.tsx', '../views/WorkspaceMenu.tsx', '../views/CommandPalette.tsx', '../App.tsx'].map((p) => [p, read(p)] as const);
  const heavy = /import\s[^;]*from '[^']*\/(ThreadView|ConversationView|Search|Approvals|Dialogs|ChannelBrowser|NewMessageDialog|MembersPane|ButlerPanel|Auth)\.tsx'/;
  const typeOnly = /import\s+type\s/;

  for (const [path, src] of shell) {
    it(path.replace('../', '') + ' loads them on demand', () => {
      const bad = src.split('\n').filter((l) => heavy.test(l) && !typeOnly.test(l));
      expect(bad).toEqual([]);
    });
  }

  it('keeps conversationTitle out of the conversation view module', () => {
    expect(read('../views/Sidebar.tsx')).not.toMatch(/ConversationView/);
    expect(read('../views/ThreadRow.tsx')).not.toMatch(/ConversationView/);
  });
});
