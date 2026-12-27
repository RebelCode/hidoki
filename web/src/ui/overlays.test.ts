import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// Every overlay has to close on Android's Back, so each file that opens one goes through useBackClose or useSheet.
const root = new URL('../', import.meta.url);
const files = readdirSync(root, { recursive: true, encoding: 'utf8' })
  .filter((f) => f.endsWith('.tsx') && !f.endsWith('.test.tsx'))
  .map((f) => ({ f, source: readFileSync(new URL(f, root), 'utf8') }));
const using = (what: string) => files.filter(({ source }) => source.includes(what)).map(({ f }) => f).sort();

describe('overlays and Back', () => {
  it('registers every modal dialog', () => {
    const modals = files.filter(({ source }) => /\.showModal\(|<dialog\b/.test(source));
    expect(modals.length).toBeGreaterThanOrEqual(8);
    for (const { f, source } of modals) expect(source, f).toMatch(/useBackClose\(|useSheet\(/);
  });

  it('gives every phone sheet the shared press guard', () => {
    expect(using('useSheet({')).toEqual(['ui/ActionSheet.tsx', 'ui/PillMenu.tsx', 'ui/RemindMenu.tsx', 'ui/SendLaterMenu.tsx', 'views/ThreadDetails.tsx']);
    for (const { f, source } of files) expect(source, f).not.toMatch(/(function|const) useLongPress\b/);
  });

  it('registers the later menus and the details drawer, which are not dialogs', () => {
    for (const f of ['ui/RemindMenu.tsx', 'ui/SendLaterMenu.tsx', 'views/ThreadDetails.tsx']) {
      expect(files.find((x) => x.f === f)!.source, f).toContain('useBackClose(');
    }
  });

  it('opens Send later from the shared long press', () => {
    const composer = files.find((x) => x.f === 'ui/Composer.tsx')!.source;
    expect(composer).toMatch(/useLongPress\(\{ enabled: canLater, onLong: openLater \}\)/);
  });
});
