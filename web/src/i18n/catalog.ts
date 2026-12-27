import type { en } from './locales/en.ts';

export type EnglishCatalog = typeof en;
type PluralSuffix = 'zero' | 'one' | 'two' | 'few' | 'many' | 'other';
type StripPlural<K extends string> = K extends `${infer B}_${PluralSuffix}` ? B : K;
type PluralBase<K extends string> = K extends `${infer B}_other` ? B : never;

// Every key a caller can pass to t(): plural forms are addressed by their base key.
export type MessageKey = StripPlural<keyof EnglishCatalog & string>;

// A translation carries English's keys, plus any CLDR plural form of a message English pluralizes,
// so Polish and Russian can add _few and _many where English only has _one and _other.
export type CatalogKey = keyof EnglishCatalog | `${PluralBase<keyof EnglishCatalog & string>}_${PluralSuffix}`;
export type Catalog = Partial<Record<CatalogKey, string>>;
