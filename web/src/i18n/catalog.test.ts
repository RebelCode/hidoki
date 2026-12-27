import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Catalog } from './catalog.ts';
import { LOCALES, loadCatalog } from './index.ts';
import { en } from './locales/en.ts';

const SRC = join(import.meta.dirname, '..');
const PLURAL = /_(zero|one|two|few|many|other)$/;
const placeholders = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!).sort();
const english = en as Record<string, string>;

// What English allows in each plural message: its placeholders across every form it has.
const pluralSlots = new Map<string, Set<string>>();
for (const [key, text] of Object.entries(english)) {
  if (!PLURAL.test(key)) continue;
  const base = key.replace(PLURAL, '');
  const slots = pluralSlots.get(base) ?? new Set<string>();
  for (const p of placeholders(text)) slots.add(p);
  pluralSlots.set(base, slots);
}
const pluralBases = new Set(Object.keys(english).filter((k) => k.endsWith('_other')).map((k) => k.replace(PLURAL, '')));

// Unknown keys and placeholder mismatches in one catalog. A plural form may be any CLDR category
// of a message English pluralizes, using only placeholders English's forms use.
function problems(cat: Record<string, string | undefined>): string[] {
  const out: string[] = [];
  for (const [key, text = ''] of Object.entries(cat)) {
    const base = PLURAL.test(key) ? key.replace(PLURAL, '') : null;
    if (base !== null && pluralBases.has(base)) {
      const allowed = pluralSlots.get(base)!;
      const extra = placeholders(text).filter((p) => !allowed.has(p));
      if (extra.length) out.push(key + ' uses {' + extra.join('}, {') + '}');
    } else if (key in english) {
      if (placeholders(text).join() !== placeholders(english[key]!).join()) out.push(key + ' placeholders differ');
    } else {
      out.push('unknown key ' + key);
    }
  }
  return out;
}

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      if (name !== 'node_modules' && name !== 'locales') sources(path, out);
    } else if (/\.tsx?$/.test(name) && !name.includes('.test.')) out.push(path);
  }
  return out;
}

describe('catalogs', () => {
  it('has no English key that nothing references', () => {
    const code = sources(SRC).map((f) => readFileSync(f, 'utf8')).join('\n');
    const unused = Object.keys(en).filter((k) => !code.includes("'" + k.replace(PLURAL, '') + "'") && !code.includes("'" + k + "'"));
    expect(unused).toEqual([]);
  });

  it('gives every plural message an _other form', () => {
    const bases = new Set(Object.keys(en).filter((k) => PLURAL.test(k)).map((k) => k.replace(PLURAL, '')));
    expect(bases.size).toBeGreaterThan(0);
    for (const base of bases) expect(en, base).toHaveProperty([base + '_other']);
  });

  it('shows the count in every plural form, in every language', async () => {
    // A form may leave the number out only when its CLDR category means exactly 1. "one" also covers
    // 21 in Russian and 0 in French, so text for exactly one item gets its own key there.
    const missing: string[] = [];
    let forms = 0;
    for (const { code } of LOCALES) {
      const cat = code === 'en' ? english : ((await loadCatalog(code)) as Record<string, string>);
      const rules = new Intl.PluralRules(code);
      const notJustOne = new Set(Array.from({ length: 1001 }, (_, n) => n).filter((n) => n !== 1).map((n) => rules.select(n)));
      for (const [key, text] of Object.entries(cat)) {
        const form = PLURAL.exec(key)?.[1];
        if (!form) continue;
        forms++;
        if (notJustOne.has(form as Intl.LDMLPluralRule) && !text.includes('{count}')) missing.push(code + ' ' + key);
      }
    }
    expect(forms).toBeGreaterThan(400);
    expect(missing).toEqual([]);
  });

  it('rejects unknown keys, stray plural forms and placeholder mismatches', () => {
    expect(problems({ 'members.count_few': '{count} x', 'members.count_many': '{count} y', 'settings.language': 'Sprache' })).toEqual([]);
    expect(problems({
      'nope.count_few': 'x',
      'settings.language_few': 'x',
      'members.count_few': '{count} {extra}',
      'auth.setUp': 'Hidoki',
    })).toEqual(['unknown key nope.count_few', 'unknown key settings.language_few', 'members.count_few uses {extra}', 'auth.setUp placeholders differ']);
  });

  it('types a catalog the same way: CLDR forms of plural messages only', () => {
    const polish: Catalog = { 'members.count_one': '{count} członek', 'members.count_few': '{count} członków', 'members.count_many': '{count} członków' };
    // @ts-expect-error settings.language has no plural forms in English
    const stray: Catalog = { 'settings.language_few': 'Języki' };
    expect(problems(polish)).toEqual([]);
    expect(problems(stray)).toEqual(['unknown key settings.language_few']);
  });

  it('keeps every translation to keys English has, with the same placeholders', async () => {
    let checked = 0;
    let extraForms = 0;
    for (const { code } of LOCALES) {
      const cat = (await loadCatalog(code)) as Record<string, string>;
      expect(problems(cat), code).toEqual([]);
      checked += Object.keys(cat).length;
      extraForms += Object.keys(cat).filter((k) => /_(zero|two|few|many)$/.test(k)).length;
    }
    expect(checked).toBeGreaterThan(LOCALES.length * 1000);
    expect(extraForms).toBeGreaterThan(50);
  });
});
