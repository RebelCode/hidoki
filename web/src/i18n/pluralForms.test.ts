import { describe, expect, it } from 'vitest';
import { loadCatalog } from './index.ts';
import { en } from './locales/en.ts';

const bases = Object.keys(en).filter((k) => k.endsWith('_other')).map((k) => k.slice(0, -'_other'.length));

// Russian and Polish pick a different noun ending for 1, 2-4 and 5+, so every plural message
// needs all four forms there; falling back to _other reads as a count-last label.
describe.each(['ru', 'pl'] as const)('%s plural forms', (code) => {
  it('has one, few, many and other for every plural message', async () => {
    const cat = (await loadCatalog(code)) as Record<string, string>;
    expect(bases.length).toBeGreaterThan(50);
    const missing = bases.flatMap((b) => ['one', 'few', 'many', 'other'].filter((f) => !(b + '_' + f in cat)).map((f) => b + '_' + f));
    expect(missing).toEqual([]);
  });
});
