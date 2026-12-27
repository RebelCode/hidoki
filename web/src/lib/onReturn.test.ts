import { describe, expect, it } from 'vitest';
import { onReturn } from './onReturn.ts';

function fakePage(state: 'visible' | 'hidden') {
  const doc = Object.assign(new EventTarget(), { visibilityState: state });
  const win = new EventTarget();
  return { doc, win, show: () => { doc.visibilityState = 'visible'; doc.dispatchEvent(new Event('visibilitychange')); }, hide: () => { doc.visibilityState = 'hidden'; doc.dispatchEvent(new Event('visibilitychange')); }, focus: () => win.dispatchEvent(new Event('focus')) };
}

describe('onReturn', () => {
  it('runs when the page comes back into view and when the window regains focus', () => {
    const p = fakePage('hidden');
    let calls = 0;
    onReturn(() => calls++, undefined, { doc: p.doc, win: p.win });
    p.show();
    expect(calls).toBe(1);
    p.focus();
    expect(calls).toBe(2);
  });

  it('runs away, not back, when the page goes out of view', () => {
    const p = fakePage('visible');
    const seen: string[] = [];
    onReturn(() => seen.push('back'), () => seen.push('away'), { doc: p.doc, win: p.win });
    p.hide();
    expect(seen).toEqual(['away']);
    p.show();
    expect(seen).toEqual(['away', 'back']);
  });

  it('runs away at once when it starts on a page that is already out of view', () => {
    const seen: string[] = [];
    onReturn(() => seen.push('back'), () => seen.push('away'), { doc: fakePage('hidden').doc, win: new EventTarget() });
    expect(seen).toEqual(['away']);
    onReturn(() => seen.push('back'), () => seen.push('away'), { doc: fakePage('visible').doc, win: new EventTarget() });
    expect(seen).toEqual(['away']);
  });

  it('stops listening once released', () => {
    const p = fakePage('visible');
    let calls = 0;
    const off = onReturn(() => calls++, () => calls++, { doc: p.doc, win: p.win });
    off();
    p.show();
    p.hide();
    p.focus();
    expect(calls).toBe(0);
  });
});
