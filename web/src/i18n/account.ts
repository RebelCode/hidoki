import { browserLocale, isLocale, type Locale } from './locales.ts';

// Which language a signed-in person should see. A language they chose wins; until then the
// browser's own language is used when we have it, and saved so emails follow the same one.
export function accountLocale(user: { lang?: string; langSet?: boolean }, browser: Locale | null = browserLocale()): { locale: Locale; save: boolean } {
  if (user.langSet) return { locale: isLocale(user.lang) ? user.lang : 'en', save: false };
  if (browser && browser !== 'en') return { locale: browser, save: true };
  return { locale: 'en', save: false };
}

// Shows the account's language and saves the browser's while nothing was chosen. Call the returned
// function when the person signs out or their profile changes: a save answering after that is dropped,
// so it can't sign them back in or overwrite a newer choice.
export function syncLanguage<T>(
  user: { lang?: string; langSet?: boolean },
  io: { locale(): Locale; setLocale(l: Locale): unknown; save(l: Locale): Promise<T>; apply(saved: T): void },
  browser: Locale | null = browserLocale(),
): () => void {
  const pick = accountLocale(user, browser);
  if (pick.locale !== io.locale()) void io.setLocale(pick.locale);
  if (!pick.save || user.lang === pick.locale) return () => {};
  let live = true;
  io.save(pick.locale).then((saved) => {
    if (live) io.apply(saved);
  }, () => {});
  return () => {
    live = false;
  };
}
