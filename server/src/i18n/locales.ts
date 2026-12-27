// The interface languages Twist offers. Keep in step with web/src/i18n/locales.ts.
export const LOCALES = ['en', 'de', 'es', 'fr', 'it', 'ja', 'pl', 'pt-BR', 'pt-PT', 'ru'] as const;

export type Locale = (typeof LOCALES)[number];

export function isLocale(v: unknown): v is Locale {
  return typeof v === 'string' && (LOCALES as readonly string[]).includes(v);
}
