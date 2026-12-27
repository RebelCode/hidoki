import { describe, expect, it, vi } from 'vitest';
import { accountLocale, syncLanguage } from './account.ts';
import type { Locale } from './locales.ts';

describe('accountLocale', () => {
  it('uses the language the person chose, whatever the browser says', () => {
    expect(accountLocale({ lang: 'fr', langSet: true }, 'de')).toEqual({ locale: 'fr', save: false });
    expect(accountLocale({ lang: 'en', langSet: true }, 'de')).toEqual({ locale: 'en', save: false });
  });

  it('starts from the browser language when nothing was chosen, and saves it once', () => {
    expect(accountLocale({ lang: 'en', langSet: false }, 'ja')).toEqual({ locale: 'ja', save: true });
    expect(accountLocale({ lang: 'en' }, 'pt-BR')).toEqual({ locale: 'pt-BR', save: true });
  });

  it('falls back to English when the browser language is not offered or is English', () => {
    expect(accountLocale({ lang: 'en', langSet: false }, null)).toEqual({ locale: 'en', save: false });
    expect(accountLocale({ lang: 'en', langSet: false }, 'en')).toEqual({ locale: 'en', save: false });
  });

  it('ignores a stored language this client does not know', () => {
    expect(accountLocale({ lang: 'xx', langSet: true }, null)).toEqual({ locale: 'en', save: false });
  });

  it('never replaces a choice with the browser language, even one this client cannot show', () => {
    expect(accountLocale({ lang: 'xx', langSet: true }, 'ja')).toEqual({ locale: 'en', save: false });
    expect(accountLocale({ langSet: true }, 'de')).toEqual({ locale: 'en', save: false });
  });
});

describe('syncLanguage', () => {
  const setup = (current: Locale = 'en') => {
    let answer!: (v: { lang: string; langSet: boolean }) => void;
    const io = {
      locale: () => current,
      setLocale: vi.fn(),
      save: vi.fn(() => new Promise<{ lang: string; langSet: boolean }>((r) => (answer = r))),
      apply: vi.fn(),
    };
    return { io, answer: (v: { lang: string; langSet: boolean }) => answer(v) };
  };

  it('shows the browser language and applies the saved profile', async () => {
    const { io, answer } = setup();
    syncLanguage({ lang: 'en', langSet: false }, io, 'ja');
    expect(io.setLocale).toHaveBeenCalledWith('ja');
    expect(io.save).toHaveBeenCalledWith('ja');
    answer({ lang: 'ja', langSet: true });
    await Promise.resolve();
    expect(io.apply).toHaveBeenCalledWith({ lang: 'ja', langSet: true });
  });

  it('drops a save that answers after sign-out or a newer choice', async () => {
    const { io, answer } = setup();
    const cancel = syncLanguage({ lang: 'en', langSet: false }, io, 'ja');
    cancel();
    answer({ lang: 'ja', langSet: true });
    await new Promise((r) => setTimeout(r, 0));
    expect(io.apply).not.toHaveBeenCalled();
  });

  it('saves nothing when the account already has that language', () => {
    const { io } = setup('ja');
    syncLanguage({ lang: 'ja', langSet: false }, io, 'ja');
    expect(io.setLocale).not.toHaveBeenCalled();
    expect(io.save).not.toHaveBeenCalled();
  });
});
