import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pinToBottom } from './pinToBottom.ts';

function setup() {
  const listeners = new Map<string, () => void>();
  const scroller = {
    scrollTop: 0,
    scrollHeight: 1000,
    addEventListener: (e: string, fn: () => void) => void listeners.set(e, fn),
    removeEventListener: (e: string) => void listeners.delete(e),
  };
  let resize = () => {};
  let observing = true;
  const observe = (_: Element, fn: () => void) => {
    resize = fn;
    return () => {
      observing = false;
    };
  };
  const grow = (h: number) => {
    scroller.scrollHeight = h;
    if (observing) resize();
  };
  return { scroller, listeners, observe, grow };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('pinToBottom', () => {
  it('keeps the bottom in view while late content grows', () => {
    const s = setup();
    pinToBottom(s.scroller as unknown as HTMLElement, {} as Element, { observe: s.observe });
    s.grow(1400);
    expect(s.scroller.scrollTop).toBe(1400);
    s.grow(1900);
    expect(s.scroller.scrollTop).toBe(1900);
  });

  it('lets go once the reader scrolls', () => {
    const s = setup();
    pinToBottom(s.scroller as unknown as HTMLElement, {} as Element, { observe: s.observe });
    s.scroller.scrollTop = 300;
    s.listeners.get('wheel')?.();
    s.grow(1400);
    expect(s.scroller.scrollTop).toBe(300);
    expect(s.listeners.size).toBe(0);
  });

  it('lets go after the content has settled', () => {
    const s = setup();
    pinToBottom(s.scroller as unknown as HTMLElement, {} as Element, { observe: s.observe, settleMs: 1000 });
    vi.advanceTimersByTime(1000);
    s.grow(1400);
    expect(s.scroller.scrollTop).toBe(0);
  });
});
