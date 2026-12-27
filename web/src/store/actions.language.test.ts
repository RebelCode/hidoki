import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setTransport } from '../api/client.ts';
import { getLocale, setLocale, t } from '../i18n/index.ts';
import { browserLocale } from '../i18n/locales.ts';
import { formatDuration } from '../lib/interactions.ts';
import { formatBytes } from '../lib/time.ts';
import { logout, setMe, setMyLanguage, signedOut } from './actions.ts';
import { initialState } from './state.ts';
import { getState, setState } from './store.ts';

const store = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  get length() { return store.size; },
  key: (i: number) => [...store.keys()][i] ?? null,
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k),
};
setTransport({ fetch: async () => new Response('{}', { status: 200 }) });

const tick = () => new Promise((r) => setTimeout(r, 0));
const signIn = () => setState(() => ({ ...initialState(), auth: 'authed', me: { id: 7, email: 'a@example.com', name: 'Jo', shortName: 'Jo', lang: 'en', langSet: false } }));

beforeEach(async () => {
  store.clear();
  setState(() => initialState());
  await setLocale('en');
});
afterEach(() => setLocale('en'));

describe('the interface language around an account', () => {
  it('goes back to the browser language on sign-out and forgets the account one', async () => {
    signIn();
    await setLocale('de');
    expect(getLocale()).toBe('de');
    expect(store.get('hidoki-lang')).toBe('de');
    await logout();
    await tick();
    expect(getLocale()).toBe(browserLocale() ?? 'en');
    expect(store.has('hidoki-lang')).toBe(false);
  });

  it('does the same when the session ends on its own', async () => {
    signIn();
    await setLocale('fr');
    signedOut();
    await tick();
    expect(getLocale()).toBe(browserLocale() ?? 'en');
  });

  it('a late language save takes only the language, never an older name', () => {
    signIn();
    setMe({ id: 7, email: 'a@example.com', name: 'Ana', shortName: 'Ana' });
    expect(getState().me?.name).toBe('Ana');
    setMyLanguage({ id: 7, lang: 'de', langSet: false, ...{ name: 'Jo' } } as never);
    expect(getState().me).toMatchObject({ name: 'Ana', lang: 'de', langSet: false });
  });

  it("a late language save for someone else who signed out is dropped", () => {
    signIn();
    setMyLanguage({ id: 8, lang: 'ja', langSet: false });
    expect(getState().me?.lang).toBe('en');
  });
});

describe('catalog text', () => {
  it('fills placeholders only from the params passed, never their prototype', () => {
    expect(t('lib.shortcuts.channelId', Object.create({ id: 7 }) as Record<string, number>)).toBe('channel {id}');
    expect(t('lib.shortcuts.channelId', { id: 7 })).toBe('channel 7');
  });

  it('writes sizes and durations with the chosen language\'s decimal mark', async () => {
    expect(formatBytes(1536)).toContain('1.5');
    expect(formatDuration(1500)).toContain('1.5');
    await setLocale('de');
    expect(formatBytes(1536)).toContain('1,5');
    expect(formatDuration(1500)).toContain('1,5');
    expect(formatBytes(1024 * 1024 * 2.5)).toContain('2,5');
  });
});
