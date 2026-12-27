import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isEdgeStart, RowGesture, shouldCommit, SWIPE, swipeDecision, type GesturePointer, type RowGestureHost } from './useRowGestures.ts';

describe('swipeDecision', () => {
  it('waits until the finger has moved 10px', () => {
    expect(swipeDecision(-9, 0)).toBe('pending');
    expect(swipeDecision(-6, -6)).toBe('pending');
  });

  it('starts a swipe after 10px sideways toward the start', () => {
    expect(swipeDecision(-10, 0)).toBe('swipe');
    expect(swipeDecision(-30, 19)).toBe('swipe');
  });

  it('never swipes on a mostly vertical move', () => {
    expect(swipeDecision(0, 40)).toBe('cancel');
    expect(swipeDecision(-15, 10)).toBe('cancel');
    expect(swipeDecision(-30, -20)).toBe('cancel');
  });

  it('has no swipe toward the end of the line', () => {
    expect(swipeDecision(40, 0)).toBe('cancel');
  });

  it('mirrors the direction in right-to-left layouts', () => {
    expect(swipeDecision(40, 0, true)).toBe('swipe');
    expect(swipeDecision(-40, 0, true)).toBe('cancel');
  });
});

describe('isEdgeStart', () => {
  it('ignores touches within 24px of either screen edge', () => {
    expect(isEdgeStart(10, 390)).toBe(true);
    expect(isEdgeStart(23, 390)).toBe(true);
    expect(isEdgeStart(24, 390)).toBe(false);
    expect(isEdgeStart(200, 390)).toBe(false);
    expect(isEdgeStart(366, 390)).toBe(false);
    expect(isEdgeStart(380, 390)).toBe(true);
  });
});

describe('shouldCommit', () => {
  it('commits past 40% of the row width', () => {
    expect(shouldCommit(159, 400, 0)).toBe(false);
    expect(shouldCommit(160, 400, 0)).toBe(true);
  });

  it('commits a fast flick even when short', () => {
    expect(shouldCommit(60, 400, 0.6)).toBe(true);
    expect(shouldCommit(60, 400, 0.4)).toBe(false);
  });

  it('never commits without a pull', () => {
    expect(shouldCommit(0, 400, 2)).toBe(false);
  });
});

function host(over: Partial<RowGestureHost> = {}) {
  const calls = { start: 0, pulls: [] as [number, boolean][], release: [] as boolean[], long: 0 };
  const h: RowGestureHost = {
    canSwipe: () => true,
    rtl: () => false,
    viewportWidth: () => 390,
    rowWidth: () => 400,
    onStart: () => void calls.start++,
    onPull: (pull, armed) => void calls.pulls.push([pull, armed]),
    onRelease: (commit) => void calls.release.push(commit),
    ...over,
  };
  return { h, calls };
}

const touch = (x: number, y: number, t: number, id = 1): GesturePointer => ({ id, type: 'touch', x, y, t });

describe('RowGesture', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('swipes and commits past the threshold, then swallows the click', () => {
    const { h, calls } = host();
    const g = new RowGesture(h);
    g.down(touch(300, 100, 0));
    g.move(touch(290, 101, 16));
    expect(calls.start).toBe(1);
    g.move(touch(100, 102, 400));
    expect(calls.pulls.at(-1)).toEqual([200, true]);
    g.up(touch(100, 102, 420));
    expect(calls.release).toEqual([true]);
    expect(g.takeClick(450)).toBe(true);
    expect(g.takeClick(460)).toBe(false);
  });

  it('springs back on a short, slow swipe', () => {
    const { h, calls } = host();
    const g = new RowGesture(h);
    g.down(touch(300, 100, 0));
    g.move(touch(280, 100, 100));
    g.move(touch(240, 100, 400));
    g.up(touch(240, 100, 600));
    expect(calls.release).toEqual([false]);
  });

  it('commits a fast flick', () => {
    const { h, calls } = host();
    const g = new RowGesture(h);
    g.down(touch(300, 100, 0));
    g.move(touch(285, 100, 10));
    g.move(touch(240, 100, 60));
    g.up(touch(230, 100, 70));
    expect(calls.release).toEqual([true]);
  });

  it('never swipes on a vertical move, so the list scrolls', () => {
    const { h, calls } = host();
    const g = new RowGesture(h);
    g.down(touch(200, 100, 0));
    g.move(touch(198, 140, 30));
    g.move(touch(100, 150, 60));
    g.up(touch(100, 150, 90));
    expect(calls.start).toBe(0);
    expect(calls.release).toEqual([]);
    expect(g.takeClick(100)).toBe(false);
  });

  it('ignores touches that start at a screen edge', () => {
    const { h, calls } = host();
    const g = new RowGesture(h);
    g.down(touch(380, 100, 0));
    g.move(touch(200, 100, 50));
    g.up(touch(200, 100, 60));
    expect(calls.start).toBe(0);
  });

  it('ignores mouse pointers', () => {
    const { h, calls } = host({ longPress: () => void calls.long++ });
    const g = new RowGesture(h);
    g.down({ id: 1, type: 'mouse', x: 300, y: 100, t: 0 });
    vi.advanceTimersByTime(SWIPE.longPressMs + 10);
    g.move({ id: 1, type: 'mouse', x: 100, y: 100, t: 50 });
    expect(calls.start).toBe(0);
    expect(calls.long).toBe(0);
  });

  it('works with a pen', () => {
    const { h, calls } = host();
    const g = new RowGesture(h);
    g.down({ id: 1, type: 'pen', x: 300, y: 100, t: 0 });
    g.move({ id: 1, type: 'pen', x: 280, y: 100, t: 20 });
    expect(calls.start).toBe(1);
  });

  it('does not swipe when the row turns it off', () => {
    const { h, calls } = host({ canSwipe: () => false });
    const g = new RowGesture(h);
    g.down(touch(300, 100, 0));
    g.move(touch(100, 100, 50));
    expect(calls.start).toBe(0);
  });

  it('ignores a second finger', () => {
    const { h, calls } = host();
    const g = new RowGesture(h);
    g.down(touch(300, 100, 0, 1));
    g.down(touch(200, 100, 5, 2));
    g.move(touch(100, 100, 50, 2));
    expect(calls.start).toBe(0);
    g.move(touch(280, 100, 60, 1));
    expect(calls.start).toBe(1);
  });

  it('fires a long-press when the finger stays still', () => {
    const { h, calls } = host({ longPress: () => void calls.long++ });
    const g = new RowGesture(h);
    g.down(touch(200, 100, 0));
    g.move(touch(203, 102, 100));
    vi.advanceTimersByTime(SWIPE.longPressMs);
    expect(calls.long).toBe(1);
    expect(g.pressing).toBe(true);
    // Moving after the long-press does not start a swipe; the click on release is ignored.
    g.move(touch(100, 100, 700));
    expect(calls.start).toBe(0);
    expect(g.takeClick(2000)).toBe(true);
  });

  it('cancels a pending long-press once a swipe starts', () => {
    const { h, calls } = host({ longPress: () => void calls.long++ });
    const g = new RowGesture(h);
    g.down(touch(300, 100, 0));
    g.move(touch(280, 100, 100));
    vi.advanceTimersByTime(SWIPE.longPressMs * 2);
    expect(calls.long).toBe(0);
    expect(calls.start).toBe(1);
  });

  it('cancels a pending long-press on a scroll', () => {
    const { h, calls } = host({ longPress: () => void calls.long++ });
    const g = new RowGesture(h);
    g.down(touch(200, 100, 0));
    g.move(touch(200, 130, 100));
    vi.advanceTimersByTime(SWIPE.longPressMs * 2);
    expect(calls.long).toBe(0);
  });

  it('springs back when the browser cancels the touch mid-swipe', () => {
    const { h, calls } = host();
    const g = new RowGesture(h);
    g.down(touch(300, 100, 0));
    g.move(touch(100, 100, 50));
    g.cancel({ id: 1 });
    expect(calls.release).toEqual([false]);
    g.up(touch(100, 100, 60));
    expect(calls.release).toEqual([false]);
  });

  it('does not let a stale swipe swallow a later tap', () => {
    const { h } = host();
    const g = new RowGesture(h);
    g.down(touch(300, 100, 0));
    g.move(touch(100, 100, 50));
    g.up(touch(100, 100, 60));
    // No click came after the swipe; a new tap must open the row.
    g.down(touch(200, 100, 2000));
    g.up(touch(200, 100, 2050));
    expect(g.takeClick(2060)).toBe(false);
  });
});
