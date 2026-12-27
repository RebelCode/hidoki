import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const source = readFileSync(new URL('./ScheduledEditDialog.tsx', import.meta.url), 'utf8');

describe('editing a scheduled post', () => {
  it("keeps Send later's own form out of the composer's form", () => {
    const composer = source.slice(source.indexOf('<Composer'), source.indexOf('\n      />', source.indexOf('<Composer')));
    expect(composer).toContain('header={');
    expect(composer).toContain('onSubmit={');
    expect(composer).not.toContain('<SendLaterMenu');
    expect(source).toContain('<SendLaterMenu');
  });
});
