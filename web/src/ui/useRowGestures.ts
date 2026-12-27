import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { nativeHaptic } from '../lib/native.ts';

// Touch gestures on a list row: swipe toward the start of the line (left, or right in RTL) to run
// the row's action, and long-press for a second action. Mouse pointers never start either, so
// desktop behaves as before. The maths and the state machine are plain code so tests can run them
// without a DOM; the hook below only wires them to a row element.

export const SWIPE = {
  // The finger must move this far before the gesture is decided.
  slop: 10,
  // Touches that start this close to a screen edge belong to the system Back gesture.
  edge: 24,
  // Share of the row's width past which a release commits.
  ratio: 0.4,
  // A release faster than this (px per ms toward the start) commits too.
  flick: 0.5,
  // Slide-off and spring-back time.
  settleMs: 180,
  longPressMs: 500,
  // How long a click after a gesture is ignored.
  clickMs: 600,
} as const;

export type SwipeDecision = 'pending' | 'swipe' | 'cancel';

// The pull is the distance moved toward the start of the line. Positive means a swipe could run.
export function pullOf(dx: number, rtl = false): number {
  return rtl ? dx : -dx;
}

// Decide what a move means once the finger has gone far enough: a mostly sideways move toward the
// start swipes; anything else (a vertical scroll, a move toward the end) gives up.
export function swipeDecision(dx: number, dy: number, rtl = false): SwipeDecision {
  if (Math.hypot(dx, dy) < SWIPE.slop) return 'pending';
  return pullOf(dx, rtl) > 0 && Math.abs(dx) > 1.5 * Math.abs(dy) ? 'swipe' : 'cancel';
}

export function isEdgeStart(x: number, viewportWidth: number): boolean {
  return x < SWIPE.edge || x > viewportWidth - SWIPE.edge;
}

export function shouldCommit(pull: number, width: number, velocity: number): boolean {
  if (pull <= 0) return false;
  return pull >= width * SWIPE.ratio || velocity > SWIPE.flick;
}

export type GesturePointer = { id: number; type: string; x: number; y: number; t: number };

export interface RowGestureHost {
  // Whether a swipe may start now (checked when a touch starts).
  canSwipe(): boolean;
  rtl(): boolean;
  viewportWidth(): number;
  rowWidth(): number;
  longPress?: () => void;
  // The swipe was recognised: capture the pointer, show the action layer.
  onStart(pointerId: number): void;
  // The finger moved while swiping. armed is true past the commit threshold.
  onPull(pull: number, armed: boolean): void;
  onRelease(commit: boolean): void;
}

type Sample = { pull: number; t: number };

export class RowGesture {
  private pointer: number | null = null;
  private start = { x: 0, y: 0 };
  private phase: 'idle' | 'pending' | 'swipe' = 'idle';
  private swipeOk = false;
  private rtl = false;
  private width = 0;
  private samples: Sample[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private swallowUntil = -Infinity;
  private longPressed = false;
  private host: RowGestureHost;

  constructor(host: RowGestureHost) {
    this.host = host;
  }

  // True while a touch is down on the row or just ran a long-press; the browser's own long-press
  // menu is suppressed then.
  get pressing(): boolean {
    return this.phase !== 'idle' || this.longPressed;
  }

  get swiping(): boolean {
    return this.phase === 'swipe';
  }

  down(p: GesturePointer): void {
    // A second finger, or a mouse, never starts anything.
    if (this.pointer !== null || p.type === 'mouse') return;
    this.swallowUntil = -Infinity;
    this.longPressed = false;
    this.pointer = p.id;
    this.start = { x: p.x, y: p.y };
    this.phase = 'pending';
    this.swipeOk = !isEdgeStart(p.x, this.host.viewportWidth()) && this.host.canSwipe();
    this.rtl = this.host.rtl();
    this.samples = [];
    const longPress = this.host.longPress;
    if (longPress) {
      this.timer = setTimeout(() => {
        this.timer = undefined;
        // The finger may stay down for a while, so the click on release is ignored whenever it comes.
        this.swallowUntil = Infinity;
        this.longPressed = true;
        this.reset();
        longPress();
      }, SWIPE.longPressMs);
    }
  }

  move(p: GesturePointer): void {
    if (p.id !== this.pointer) return;
    const dx = p.x - this.start.x;
    const dy = p.y - this.start.y;
    if (this.phase === 'pending') {
      const decision = swipeDecision(dx, dy, this.rtl);
      if (decision === 'pending') return;
      // Any real move means this is not a long-press.
      this.clearTimer();
      if (decision === 'cancel' || !this.swipeOk) {
        this.reset();
        return;
      }
      this.phase = 'swipe';
      this.width = this.host.rowWidth();
      this.host.onStart(p.id);
    }
    if (this.phase !== 'swipe') return;
    const pull = Math.max(0, pullOf(dx, this.rtl));
    this.samples.push({ pull, t: p.t });
    // Keep about the last 100ms of moves for the release speed.
    while (this.samples.length > 2 && p.t - this.samples[0].t > 100) this.samples.shift();
    this.host.onPull(pull, pull >= this.width * SWIPE.ratio);
  }

  up(p: GesturePointer): void {
    if (p.id !== this.pointer) return;
    if (this.phase === 'swipe') {
      const pull = Math.max(0, pullOf(p.x - this.start.x, this.rtl));
      const commit = shouldCommit(pull, this.width, this.velocity(pull, p.t));
      this.swallowUntil = p.t + SWIPE.clickMs;
      this.reset();
      this.host.onRelease(commit);
      return;
    }
    this.reset();
  }

  // The browser took the touch (it started scrolling) or the row went away.
  cancel(p?: Pick<GesturePointer, 'id'>): void {
    if (p && p.id !== this.pointer) return;
    const wasSwiping = this.phase === 'swipe';
    this.reset();
    if (wasSwiping) this.host.onRelease(false);
  }

  // Whether a click arriving now comes from a swipe or long-press and must not open the row.
  takeClick(now: number): boolean {
    const swallow = now <= this.swallowUntil;
    this.swallowUntil = -Infinity;
    this.longPressed = false;
    return swallow;
  }

  dispose(): void {
    this.reset();
  }

  private velocity(pull: number, t: number): number {
    const first = this.samples[0];
    if (!first || t <= first.t) return 0;
    return (pull - first.pull) / (t - first.t);
  }

  private clearTimer(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }

  private reset(): void {
    this.clearTimer();
    this.pointer = null;
    this.phase = 'idle';
    this.samples = [];
  }
}

const reducedMotion = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

function point(e: ReactPointerEvent): GesturePointer {
  return { id: e.pointerId, type: e.pointerType, x: e.clientX, y: e.clientY, t: e.timeStamp };
}

// Wires a RowGesture to a list row. The row's look while swiping comes from attributes and CSS
// variables set straight on the element (data-swipe, --swipe-x, --swipe-w, --swipe-p), so a move
// never re-renders React. `swiping` is true from the start of a swipe until the row settles, so the
// row can render its action layer only then.
export function useRowGestures<T extends HTMLElement>(o: { swipe: boolean; onSwipe: () => void; longPress?: () => void }) {
  const ref = useRef<T | null>(null);
  const opts = useRef(o);
  useEffect(() => {
    opts.current = o;
  });
  const [swiping, setSwiping] = useState(false);
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);

  const [gesture] = useState(() => {
    const el = () => ref.current;
    const later = (ms: number, fn: () => void) => {
      timers.current.push(setTimeout(fn, ms));
    };
    const paint = (pull: number, width: number, state: string) => {
      const row = el();
      if (!row) return;
      const rtl = getComputedStyle(row).direction === 'rtl';
      row.dataset.swipe = state;
      row.style.setProperty('--swipe-x', `${rtl ? pull : -pull}px`);
      row.style.setProperty('--swipe-w', `${pull}px`);
      row.style.setProperty('--swipe-p', String(Math.min(1, width ? pull / (width * SWIPE.ratio) : 0)));
    };
    const clear = () => {
      const row = el();
      if (!row) return;
      delete row.dataset.swipe;
      delete row.dataset.armed;
      for (const v of ['--swipe-x', '--swipe-w', '--swipe-p']) row.style.removeProperty(v);
      setSwiping(false);
    };
    const settleBack = () => {
      const row = el();
      if (!row?.isConnected) return;
      paint(0, row.offsetWidth, 'back');
      later(SWIPE.settleMs, clear);
    };
    return new RowGesture({
      canSwipe: () => {
        const row = el();
        // No swipe while the row's own menu is open.
        return opts.current.swipe && !!row && !row.querySelector('.menu');
      },
      rtl: () => (el() ? getComputedStyle(el()!).direction === 'rtl' : false),
      viewportWidth: () => window.innerWidth,
      rowWidth: () => el()?.offsetWidth ?? 0,
      get longPress() {
        const run = opts.current.longPress;
        return run && (() => {
          nativeHaptic('light');
          run();
        });
      },
      onStart: (pointerId) => {
        for (const t of timers.current) clearTimeout(t);
        timers.current = [];
        try {
          el()?.setPointerCapture(pointerId);
        } catch {
          // The pointer may already be gone; the gesture still ends on pointerup or cancel.
        }
        setSwiping(true);
        paint(0, el()?.offsetWidth ?? 0, 'drag');
      },
      onPull: (pull, armed) => {
        const row = el();
        if (!row) return;
        paint(pull, row.offsetWidth, 'drag');
        if (armed) row.dataset.armed = '';
        else delete row.dataset.armed;
      },
      onRelease: (commit) => {
        const row = el();
        if (!row) return;
        if (!commit) {
          settleBack();
          return;
        }
        nativeHaptic('light');
        paint(row.offsetWidth, row.offsetWidth, 'commit');
        later(reducedMotion() ? SWIPE.settleMs / 2 : SWIPE.settleMs, () => {
          opts.current.onSwipe();
          // Lists that drop the row unmount it; lists that keep it get it back.
          later(0, settleBack);
        });
      },
    });
  });

  useEffect(() => () => {
    gesture.dispose();
    for (const t of timers.current) clearTimeout(t);
  }, [gesture]);

  const props = {
    ref,
    onPointerDown: (e: ReactPointerEvent) => gesture.down(point(e)),
    onPointerMove: (e: ReactPointerEvent) => gesture.move(point(e)),
    onPointerUp: (e: ReactPointerEvent) => gesture.up(point(e)),
    onPointerCancel: (e: ReactPointerEvent) => gesture.cancel({ id: e.pointerId }),
    onClickCapture: (e: ReactMouseEvent) => {
      if (!gesture.takeClick(e.timeStamp)) return;
      e.preventDefault();
      e.stopPropagation();
    },
    onContextMenu: (e: ReactMouseEvent) => {
      if (gesture.pressing) e.preventDefault();
    },
  };
  return { props, swiping };
}
