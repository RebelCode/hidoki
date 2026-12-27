import { readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

// What the first page load has to fetch: every file main.tsx reaches through static imports.
const SRC = import.meta.dirname;
const STATIC = /^(?:import|export)\s+(?!type\b)(?:[^'"]*?from\s+)?['"](\.[^'"]+)['"]/gm;

function reached(entry: string): Set<string> {
  const seen = new Set([entry]);
  for (const f of seen) {
    for (const m of readFileSync(join(SRC, f), 'utf8').matchAll(STATIC)) {
      const to = relative(SRC, join(SRC, dirname(f), m[1]!));
      if (/\.tsx?$/.test(to)) seen.add(to);
    }
  }
  return seen;
}

describe('the first bundle', () => {
  const first = reached('main.tsx');

  it('holds the shell and the lists', () => {
    expect(first.size).toBeGreaterThan(100);
    expect([...first]).toEqual(expect.arrayContaining(['views/Shell.tsx', 'views/Lists.tsx', 'views/Scheduled.tsx', 'views/scheduledNote.tsx']));
  });

  it('leaves the composer and Markdown to the views that show them', () => {
    expect([...reached('views/ThreadView.tsx')]).toEqual(expect.arrayContaining(['ui/Composer.tsx', 'lib/markdown.ts']));
    for (const f of ['ui/Composer.tsx', 'views/ScheduledEditDialog.tsx', 'ui/Markdown.tsx', 'lib/markdown.ts']) expect([...first], f).not.toContain(f);
  });
});
