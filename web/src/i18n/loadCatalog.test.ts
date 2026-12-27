import { describe, expect, it } from 'vitest';
import { LOCALES, loadCatalog } from './index.ts';
import { en } from './locales/en.ts';

// Loads the real catalogs: this file mocks none of them.
describe('loadCatalog', () => {
  it('wires every offered language to its own translation', async () => {
    expect(LOCALES.map((l) => l.code)).toEqual(['en', 'de', 'es', 'fr', 'it', 'ja', 'pl', 'pt-BR', 'pt-PT', 'ru']);
    const english = Object.keys(en).length;
    expect(english).toBeGreaterThan(1000);
    for (const { code } of LOCALES.filter((l) => l.code !== 'en')) {
      const cat = await loadCatalog(code);
      expect(cat, code).toBeInstanceOf(Object);
      expect(Object.keys(cat).length, code).toBeGreaterThan(english * 0.9);
      expect(cat['settings.language'], code).not.toBe(en['settings.language']);
    }
    expect(await loadCatalog('en')).toEqual({});
  });
});
