import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { linkAt } from './composerFormat.ts';

describe('finding the link at the caret', () => {
  it('finds a link wherever it sits, also right after another one', () => {
    const text = '[one](/a)[two](/b) and [three](/c)';
    expect(linkAt(text, 2, 2)).toEqual({ label: 'one', url: '/a', from: 0, to: 9 });
    expect(linkAt(text, 11, 11)).toEqual({ label: 'two', url: '/b', from: 9, to: 18 });
    expect(linkAt(text, 25, 25)).toMatchObject({ label: 'three', from: 23 });
    expect(linkAt(text, 20, 20)).toBeNull();
  });

  it('leaves images alone, and still finds the link after one', () => {
    const text = '![cat](/x.png)[two](/b)';
    expect(linkAt(text, 3, 3)).toBeNull();
    expect(linkAt(text, 17, 17)).toMatchObject({ label: 'two', from: 14 });
  });
});

// Safari 15.4 to 16.3 throws a syntax error on a lookbehind, and takes the whole chunk down with it.
it('ships no regex lookbehind', () => {
  const root = new URL('../', import.meta.url);
  const files = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((f) => /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f) && !f.startsWith('mock/'));
  expect(files.length).toBeGreaterThan(200);
  expect(files.filter((f) => /\(\?<[!=]/.test(readFileSync(new URL(f, root), 'utf8')))).toEqual([]);
});
