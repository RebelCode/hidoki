import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { EmptyState } from '../views/ListStates.tsx';
import { BrandLockup, BrandMark } from './BrandMark.tsx';
import { DuskSun } from './DuskSun.tsx';
import { StationLine } from './StationLine.tsx';

const html = (el: ReturnType<typeof createElement>) => renderToStaticMarkup(el);

describe('StationLine', () => {
  const out = html(createElement(StationLine, { label: 'Import steps', stations: ['People', 'Channels', 'Messages', 'Files', 'Finishing'], current: 2 }));

  it('marks earlier stations done and the current one as the step', () => {
    expect(out).toContain('aria-label="Import steps"');
    expect(out.match(/is-done/g)).toHaveLength(2);
    expect(out).toMatch(/aria-current="step"[^>]*>.*?Messages/);
    expect(out.match(/aria-current/g)).toHaveLength(1);
  });

  it('says the step in words for screen readers', () => {
    expect(out).toContain('Step 3 of 5: Messages');
  });

  it('keeps the current station on the line', () => {
    expect(html(createElement(StationLine, { label: 'x', stations: ['A', 'B'], current: 9 }))).toContain('Step 2 of 2: B');
  });
});

describe('the mark and wordmark', () => {
  it('gives each mark its own gradient id and hides it from screen readers', () => {
    const out = html(createElement('div', null, createElement(BrandMark), createElement(BrandMark)));
    const ids = [...out.matchAll(/id="(hk-sun-[^"]+)"/g)].map((m) => m[1]);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
    expect(out).toContain('aria-hidden="true"');
  });

  it('writes Hidoki in the wordmark', () => {
    expect(html(createElement(BrandLockup))).toContain('<span class="wordmark-text">Hidoki</span>');
  });
});

describe('Inbox Zero', () => {
  it('shows the decorative sun above the title, hidden from screen readers', () => {
    const out = html(createElement(EmptyState, { title: "You've hit Inbox Zero", art: createElement(DuskSun) }));
    expect(out).toMatch(/^<div class="state"><div class="dusk-sun-small" aria-hidden="true"><\/div><h3>/);
  });

  it('leaves other empty states alone', () => {
    expect(html(createElement(EmptyState, { title: 'Nothing here' }))).not.toContain('dusk-sun');
  });
});
