// The interface languages Twist offers (its desktop app ships nine; pt-PT is added for Portugal), each named in its own language.
export const LOCALES = [
  { code: 'en', name: 'English' },
  { code: 'de', name: 'Deutsch' },
  { code: 'es', name: 'Español' },
  { code: 'fr', name: 'Français' },
  { code: 'it', name: 'Italiano' },
  { code: 'ja', name: '日本語' },
  { code: 'pl', name: 'Polski' },
  { code: 'pt-BR', name: 'Português (Brasil)' },
  { code: 'pt-PT', name: 'Português (Portugal)' },
  { code: 'ru', name: 'Русский' },
] as const;

export type Locale = (typeof LOCALES)[number]['code'];

export const DEFAULT_LOCALE: Locale = 'en';

export function isLocale(v: unknown): v is Locale {
  return typeof v === 'string' && LOCALES.some((l) => l.code === v);
}

// Maps a browser language tag ("de-AT", "pt-PT", "PT_br", "pt-Latn-BR-u-nu-latn") to a supported
// locale, or null: its language and region first, then the language alone.
export function matchLocale(tag: string | null | undefined): Locale | null {
  if (!tag) return null;
  const [lang = '', ...rest] = tag.replaceAll('_', '-').toLowerCase().split('-');
  const end = rest.findIndex((s) => s.length === 1);
  const region = (end === -1 ? rest : rest.slice(0, end)).find((s) => /^([a-z]{2}|\d{3})$/.test(s));
  const byCode = (code: string) => LOCALES.find((l) => l.code.toLowerCase() === code)?.code;
  const hit = (region && byCode(lang + '-' + region)) || byCode(lang);
  if (hit) return hit;
  return lang === 'pt' ? 'pt-PT' : null;
}

export function browserLocale(languages: readonly string[] | undefined = typeof navigator === 'undefined' ? undefined : navigator.languages): Locale | null {
  for (const tag of languages ?? []) {
    const m = matchLocale(tag);
    if (m) return m;
  }
  return null;
}
