import { useEffect, useRef, useSyncExternalStore, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { nativeHaptic } from '../lib/native.ts';

// Phone width on a touch screen: where long-press opens an item's actions and the hover tools are hidden.
export const PHONE_TOUCH = '(max-width: 47.99rem) and (hover: none)';

// Controls that keep their own press behaviour: a long-press that starts on one of these does nothing special.
// Mentions and author names are role="button".
export const LONG_PRESS_IGNORE = 'a[href], button, [role="button"], input, textarea, select, [contenteditable]:not([contenteditable="false"]), .reaction, .attachment-tools';

export function ignoreControls(target: Element, root?: Element | null): boolean {
  const hit = target.closest(LONG_PRESS_IGNORE);
  return !!hit && hit !== root && (!root || root.contains(hit));
}

// For a list row whose title is a link or a button: the press may start on it, and on anything but the row's ⋯ menu.
export const ignoreRowTools = (target: Element): boolean => !!target.closest('.menu-anchor');

export interface PressOptions {
  delay?: number;
  slop?: number;
  onLong: () => void;
}

export interface PressTracker {
  // A press started. Mouse presses are ignored: a mouse has right-click and the hover tools.
  down(x: number, y: number, pointerType: string): void;
  move(x: number, y: number): void;
  // The finger lifted, the browser took the gesture for a scroll, or the press was cancelled.
  end(): void;
  // Forget the press and any long-press that fired, so the next click goes through.
  reset(): void;
  // True while a press is being timed.
  pressing(): boolean;
  // True once after a long-press fired, so the click that follows can be swallowed.
  takeFired(): boolean;
  fired(): boolean;
}

// The timing and movement rules on their own, without React or the DOM, so they can be tested directly.
export function createPressTracker(get: () => PressOptions): PressTracker {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let start: { x: number; y: number } | null = null;
  let fired = false;
  const stop = () => {
    clearTimeout(timer);
    timer = undefined;
    start = null;
  };
  return {
    down(x, y, pointerType) {
      stop();
      fired = false;
      if (pointerType === 'mouse') return;
      start = { x, y };
      timer = setTimeout(() => {
        timer = undefined;
        start = null;
        fired = true;
        get().onLong();
      }, get().delay ?? 500);
    },
    move(x, y) {
      if (start && Math.hypot(x - start.x, y - start.y) > (get().slop ?? 10)) stop();
    },
    end: stop,
    reset() {
      stop();
      fired = false;
    },
    pressing: () => start !== null,
    takeFired() {
      const was = fired;
      fired = false;
      return was;
    },
    fired: () => fired,
  };
}

export interface LongPressOptions extends PressOptions {
  enabled?: boolean;
  // Return true to leave a press alone. Defaults to ignoreControls inside the element the handlers are on.
  ignore?: (target: Element, root: Element) => boolean;
}

export interface LongPressHandlers {
  onPointerDown?: (e: ReactPointerEvent) => void;
  onPointerMove?: (e: ReactPointerEvent) => void;
  onPointerUp?: () => void;
  onPointerCancel?: () => void;
  onClickCapture?: (e: ReactMouseEvent) => void;
  onContextMenu?: (e: ReactMouseEvent) => void;
}

// Press and hold on touch: calls onLong after `delay` ms unless the finger moved more than `slop` px.
// The click that ends a long-press is swallowed, and so is the browser's own long-press menu.
export function useLongPress(options: LongPressOptions): LongPressHandlers {
  const opts = useRef(options);
  opts.current = options;
  const tracker = useRef<PressTracker | null>(null);
  tracker.current ??= createPressTracker(() => ({
    ...opts.current,
    onLong: () => {
      nativeHaptic('light');
      opts.current.onLong();
    },
  }));
  const p = tracker.current;
  useEffect(() => () => p.end(), [p]);
  useEffect(() => {
    if (!options.enabled) p.end();
  }, [options.enabled, p]);
  if (options.enabled === false) return {};
  return {
    onPointerDown: (e) => {
      const ignore = opts.current.ignore ?? ignoreControls;
      const root = e.currentTarget as Element;
      // A press inside a dialog the item renders (its own sheet) is not a press on the item.
      const inDialog = e.target instanceof Element && e.target.closest('dialog');
      if (e.target instanceof Element && ((inDialog && root.contains(inDialog)) || ignore(e.target, root))) {
        p.reset();
        return;
      }
      p.down(e.clientX, e.clientY, e.pointerType);
    },
    onPointerMove: (e) => p.move(e.clientX, e.clientY),
    onPointerUp: () => p.end(),
    onPointerCancel: () => p.end(),
    onClickCapture: (e) => {
      if (!p.takeFired()) return;
      e.preventDefault();
      e.stopPropagation();
    },
    onContextMenu: (e) => {
      if (p.pressing() || p.fired()) e.preventDefault();
    },
  };
}

const subscribers = new Map<string, (onChange: () => void) => () => void>();
function subscribe(query: string) {
  let fn = subscribers.get(query);
  if (fn) return fn;
  fn = (onChange: () => void) => {
    if (typeof matchMedia !== 'function') return () => undefined;
    const m = matchMedia(query);
    m.addEventListener('change', onChange);
    return () => m.removeEventListener('change', onChange);
  };
  subscribers.set(query, fn);
  return fn;
}

// Whether a media query matches now, kept up to date (rotation, a keyboard or mouse plugged in).
export function useMediaQuery(query: string): boolean {
  return useSyncExternalStore(subscribe(query), () => typeof matchMedia === 'function' && matchMedia(query).matches, () => false);
}
