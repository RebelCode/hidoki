import { useSyncExternalStore } from 'react';
import type { Catalog, MessageKey } from './catalog.ts';
import { en } from './locales/en.ts';
import { DEFAULT_LOCALE, browserLocale, isLocale, type Locale } from './locales.ts';

export { LOCALES, isLocale, matchLocale, browserLocale, DEFAULT_LOCALE } from './locales.ts';
export type { Locale } from './locales.ts';
export type { MessageKey } from './catalog.ts';

export type Params = Record<string, string | number | null | undefined>;

const STORE_KEY = 'hidoki-lang';

// Non-English catalogs load on demand, so English users never download them.
const loaders: Record<Exclude<Locale, 'en'>, () => Promise<{ default: Catalog }>> = {
  de: () => import('./locales/de.ts'),
  es: () => import('./locales/es.ts'),
  fr: () => import('./locales/fr.ts'),
  it: () => import('./locales/it.ts'),
  ja: () => import('./locales/ja.ts'),
  pl: () => import('./locales/pl.ts'),
  'pt-BR': () => import('./locales/pt-BR.ts'),
  'pt-PT': () => import('./locales/pt-PT.ts'),
  ru: () => import('./locales/ru.ts'),
};

const loaded = new Map<Locale, Catalog>();
let current: Locale = DEFAULT_LOCALE;
let catalog: Catalog = {};
let latest = 0;
const listeners = new Set<() => void>();

export function getLocale(): Locale {
  return current;
}

export async function loadCatalog(locale: Locale): Promise<Catalog> {
  if (locale === 'en') return {};
  const hit = loaded.get(locale);
  if (hit) return hit;
  const mod = await loaders[locale]();
  loaded.set(locale, mod.default);
  return mod.default;
}

// Loads the catalog first, so the screen never flashes keys or half-translated text. When choices
// overlap, the last one made wins, however long each catalog takes to load.
export async function setLocale(locale: Locale, remember = true): Promise<void> {
  const mine = ++latest;
  const next = await loadCatalog(locale);
  if (mine !== latest) return;
  catalog = next;
  current = locale;
  try {
    if (remember) localStorage.setItem(STORE_KEY, locale);
  } catch {
    /* private mode: the choice lasts until reload */
  }
  if (typeof document !== 'undefined') document.documentElement.lang = locale;
  for (const fn of listeners) fn();
}

// On sign-out: back to this browser's own language, forgetting the one the account used.
export function resetLocale(): Promise<void> {
  try {
    localStorage.removeItem(STORE_KEY);
  } catch {
    /* private mode: nothing was stored */
  }
  return setLocale(browserLocale() ?? DEFAULT_LOCALE, false);
}

// What this browser used last, else its own language when we have it, else English.
export function startingLocale(): Locale {
  try {
    const saved = localStorage.getItem(STORE_KEY);
    if (isLocale(saved)) return saved;
  } catch {
    /* fall through */
  }
  return browserLocale() ?? DEFAULT_LOCALE;
}

export function useLocale(): Locale {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    getLocale,
    getLocale,
  );
}

const plurals = new Map<string, Intl.PluralRules>();
function pluralCategory(locale: Locale, n: number): Intl.LDMLPluralRule {
  let rules = plurals.get(locale);
  if (!rules) plurals.set(locale, (rules = new Intl.PluralRules(locale)));
  return rules.select(n);
}

const english = en as Record<string, string | undefined>;

// An empty string counts as missing, and a message English pluralizes is only ever read in a plural form.
function lookup(cat: Record<string, string | undefined>, key: string, count: number | undefined, locale: Locale): string | undefined {
  const text = (k: string) => cat[k] || undefined;
  if (count !== undefined) {
    const form = text(`${key}_${pluralCategory(locale, count)}`) ?? text(`${key}_other`);
    if (form !== undefined || english[`${key}_other`] !== undefined) return form;
  }
  return text(key);
}

function fill(text: string, params: Params | undefined, locale: Locale): string {
  if (!params) return text;
  return text.replace(/\{(\w+)\}/g, (whole, name: string) => {
    if (!Object.hasOwn(params, name)) return whole;
    const v = params[name];
    if (v === null || v === undefined) return '';
    return typeof v === 'number' ? new Intl.NumberFormat(locale).format(v) : v;
  });
}

// The message for `key` in the chosen language, falling back to English per key.
// Placeholders are {name}; pass `count` to pick a plural form (key_one, key_other, ...).
export function t(key: MessageKey, params?: Params): string {
  const count = typeof params?.count === 'number' ? params.count : undefined;
  const text =
    lookup(catalog as Record<string, string | undefined>, key, count, current) ??
    lookup(english, key, count, 'en') ??
    key;
  return fill(text, params, current);
}

// The BCP 47 tag every Intl call should use, so dates and numbers follow the chosen language.
export function intlLocale(): string {
  return current;
}

export function formatNumber(n: number, opts?: Intl.NumberFormatOptions): string {
  return new Intl.NumberFormat(current, opts).format(n);
}

// "A, B and C" or "A, B or C" in the chosen language. English follows en-GB, which drops the
// Oxford comma the way the rest of the English copy does.
export function formatList(items: readonly string[], type: 'conjunction' | 'disjunction' = 'conjunction'): string {
  return new Intl.ListFormat(current === 'en' ? 'en-GB' : current, { type }).format(items);
}

// A plain run of items ("#dev, #ops") with the chosen language's separator.
export function joinList(items: readonly string[]): string {
  return items.join(t('i18n.listSeparator'));
}

export function formatDate(at: number | Date, opts?: Intl.DateTimeFormatOptions): string {
  return new Intl.DateTimeFormat(current, opts).format(at instanceof Date ? at : new Date(at));
}
