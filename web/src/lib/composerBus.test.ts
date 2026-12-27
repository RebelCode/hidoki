import { beforeEach, describe, expect, it } from 'vitest';
import { focusComposer, hasDraft, onFocusRequest, onQuote, quoteInto, registerDraftProbe, resetComposerBus } from './composerBus.ts';

const store = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k),
};

beforeEach(() => {
  resetComposerBus();
  store.clear();
});

describe('composerBus', () => {
  it('delivers a quote to the mounted composer', () => {
    const got: string[] = [];
    onQuote('t1', (m) => got.push(m));
    quoteInto('t1', '> hi');
    expect(got).toEqual(['> hi']);
  });
  it('holds a quote until its composer mounts', () => {
    quoteInto('t2', '> early');
    const got: string[] = [];
    onQuote('t2', (m) => got.push(m));
    expect(got).toEqual(['> early']);
    onQuote('t2b', () => undefined);
    expect(got).toHaveLength(1);
  });
  it('does not leak a quote to another draft key', () => {
    const got: string[] = [];
    onQuote('a', (m) => got.push(m));
    quoteInto('b', 'x');
    expect(got).toEqual([]);
  });
  it('stops delivering after unsubscribe', () => {
    const got: string[] = [];
    const off = onQuote('a', (m) => got.push(m));
    off();
    quoteInto('a', 'x');
    expect(got).toEqual([]);
  });
  it('focuses a mounted composer and remembers a request for one that is not mounted yet', () => {
    let n = 0;
    onFocusRequest('a', () => n++);
    focusComposer('a');
    expect(n).toBe(1);
    focusComposer('later');
    let m = 0;
    onFocusRequest('later', () => m++);
    expect(m).toBe(1);
  });
  it('reports a draft from the live probe, else from storage', () => {
    expect(hasDraft('t9')).toBe(false);
    store.set('hidoki-draft:t9', 'half a thought');
    expect(hasDraft('t9')).toBe(true);
    store.set('hidoki-draft:t9', '   ');
    expect(hasDraft('t9')).toBe(false);
    registerDraftProbe('t9', () => true);
    expect(hasDraft('t9')).toBe(true);
  });
});
