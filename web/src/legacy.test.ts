import { afterEach, describe, expect, it, vi } from 'vitest';
import { migrateLegacyStorage } from './legacy.ts';

function memory(entries: [string, string][]) {
  const m = new Map(entries);
  return {
    map: m,
    get length() { return m.size; },
    key: (i: number) => [...m.keys()][i] ?? null,
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
  };
}

afterEach(() => vi.unstubAllGlobals());

describe('pre-rename storage keys', () => {
  it('moves drafts, the theme and the push key to the hidoki names and deletes the old keys', () => {
    const s = memory([
      ['filo-draft:t5', 'half a thought'],
      ['filo-theme', 'dark'],
      ['filo.push.7', '{"endpoint":"x"}'],
      ['other-app', 'kept'],
    ]);
    expect(migrateLegacyStorage(s)).toBe(3);
    expect(Object.fromEntries(s.map)).toEqual({
      'hidoki-draft:t5': 'half a thought',
      'hidoki-theme': 'dark',
      'hidoki.push.7': '{"endpoint":"x"}',
      'other-app': 'kept',
    });
  });

  it('keeps a value already saved under the new name, and finds nothing on the next run', () => {
    const s = memory([['filo-theme', 'dark'], ['hidoki-theme', 'light']]);
    migrateLegacyStorage(s);
    expect(s.map.get('hidoki-theme')).toBe('light');
    expect(s.map.has('filo-theme')).toBe(false);
    expect(migrateLegacyStorage(s)).toBe(0);
  });

  it('runs on load for both localStorage and sessionStorage, and a blocked area does not stop the other', async () => {
    const local = memory([['filo-draft:t9', 'kept draft'], ['filo-emoji-use', '{}']]);
    const session = memory([['filo-mock', 'busy']]);
    vi.stubGlobal('window', { localStorage: local, sessionStorage: session });
    vi.resetModules();
    await import('./legacy.ts');
    expect(Object.fromEntries(local.map)).toEqual({ 'hidoki-draft:t9': 'kept draft', 'hidoki-emoji-use': '{}' });
    expect(Object.fromEntries(session.map)).toEqual({ 'hidoki-mock': 'busy' });

    const after = memory([['filo-theme', 'dark']]);
    vi.stubGlobal('window', { get localStorage() { throw new Error('SecurityError'); }, sessionStorage: after });
    vi.resetModules();
    await import('./legacy.ts');
    expect(Object.fromEntries(after.map)).toEqual({ 'hidoki-theme': 'dark' });
  });

  it('control: without old keys nothing changes', () => {
    const s = memory([['hidoki-draft:t1', 'x']]);
    expect(migrateLegacyStorage(s)).toBe(0);
    expect([...s.map.keys()]).toEqual(['hidoki-draft:t1']);
  });
});
