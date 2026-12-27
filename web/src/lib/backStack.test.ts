import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeTopOverlay, listenForBack, openOverlay, openOverlayCount } from './backStack.ts';
import { BACK_EVENT } from './native.ts';

const g = globalThis as { hidokiNative?: unknown };
let shell: { backState: ReturnType<typeof vi.fn> };

function back(target: EventTarget): boolean {
  const e = new CustomEvent(BACK_EVENT, { cancelable: true });
  return !target.dispatchEvent(e);
}

beforeEach(() => {
  shell = { backState: vi.fn() };
  g.hidokiNative = { platform: 'android', version: '1', capabilities: ['back'], backState: shell.backState };
});
afterEach(() => {
  while (closeTopOverlay());
  delete g.hidokiNative;
});

describe('back stack', () => {
  it('closes the most recently opened overlay first, one per Back', () => {
    const target = new EventTarget();
    const stop = listenForBack(target);
    const order: string[] = [];
    openOverlay(() => order.push('drawer'));
    openOverlay(() => order.push('dialog'));
    openOverlay(() => order.push('menu'));
    expect(back(target)).toBe(true);
    expect(order).toEqual(['menu']);
    expect(back(target)).toBe(true);
    expect(order).toEqual(['menu', 'dialog']);
    expect(openOverlayCount()).toBe(1);
    stop();
  });

  it('leaves the event unhandled when nothing is open', () => {
    const target = new EventTarget();
    const stop = listenForBack(target);
    expect(back(target)).toBe(false);
    const remove = openOverlay(() => undefined);
    remove();
    expect(back(target)).toBe(false);
    stop();
    openOverlay(() => undefined);
    expect(back(target)).toBe(false);
  });

  it('tells the shell when the first overlay opens and the last one closes', () => {
    const removeA = openOverlay(() => undefined);
    const removeB = openOverlay(() => undefined);
    expect(shell.backState.mock.calls).toEqual([[true]]);
    removeA();
    expect(shell.backState.mock.calls).toEqual([[true]]);
    removeB();
    expect(shell.backState.mock.calls).toEqual([[true], [false]]);
    openOverlay(() => undefined);
    closeTopOverlay();
    expect(shell.backState.mock.calls).toEqual([[true], [false], [true], [false]]);
  });

  it('an overlay that closes itself leaves the stack, wherever it is', () => {
    const closed: string[] = [];
    openOverlay(() => closed.push('a'));
    const removeB = openOverlay(() => closed.push('b'));
    openOverlay(() => closed.push('c'));
    removeB();
    removeB();
    expect(openOverlayCount()).toBe(2);
    closeTopOverlay();
    closeTopOverlay();
    expect(closed).toEqual(['c', 'a']);
  });

  it('a Back before the overlay re-renders does not close it twice', () => {
    const close = vi.fn();
    const remove = openOverlay(close);
    expect(closeTopOverlay()).toBe(true);
    expect(closeTopOverlay()).toBe(false);
    remove();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('works without the shell', () => {
    delete g.hidokiNative;
    const target = new EventTarget();
    const stop = listenForBack(target);
    const close = vi.fn();
    openOverlay(close);
    expect(back(target)).toBe(true);
    expect(close).toHaveBeenCalledOnce();
    stop();
  });
});
