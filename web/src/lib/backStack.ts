import { useEffect, useRef, useState } from 'react';
import { BACK_EVENT, nativeBackState } from './native.ts';

// Every open overlay (side menu drawer, menu, popover, dialog, sheet, select mode) in the order
// it opened. The Android shell's Back sends hidoki:back, which closes the topmost one exactly as
// its close button or Esc would. Browsers never send the event, so on desktop nothing changes:
// Esc closes overlays and the browser's Back navigates.

type Entry = { close: () => void };

const stack: Entry[] = [];
let reported = false;

// The shell only needs to know whether anything is open, so it is told on every change of that.
function report(): void {
  const open = stack.length > 0;
  if (open === reported) return;
  reported = open;
  nativeBackState(open);
}

// Adds an overlay on top of the stack. The returned function takes it off again, wherever it is.
export function openOverlay(close: () => void): () => void {
  const entry: Entry = { close };
  stack.push(entry);
  report();
  return () => {
    const i = stack.indexOf(entry);
    if (i < 0) return;
    stack.splice(i, 1);
    report();
  };
}

export function openOverlayCount(): number {
  return stack.length;
}

// Closes the topmost overlay only. It leaves the stack at once, so a second Back before React
// re-renders closes the next one rather than the same one twice.
export function closeTopOverlay(): boolean {
  const top = stack.pop();
  if (!top) return false;
  report();
  top.close();
  return true;
}

// The shell's Back request. Marked handled only when an overlay closed, so the shell then goes
// back a page or leaves the app as before.
export function listenForBack(target: Pick<Window, 'addEventListener' | 'removeEventListener'>): () => void {
  const onBack = (e: Event) => {
    if (closeTopOverlay()) e.preventDefault();
  };
  target.addEventListener(BACK_EVENT, onBack);
  return () => target.removeEventListener(BACK_EVENT, onBack);
}

// Keeps an overlay on the Back stack while it is open. `close` should do what the overlay's own
// close button or Esc does, so drafts are kept and focus goes back where it came from. One that
// stays open to ask first goes back on the stack, for the next Back.
export function useBackClose(open: boolean, close: () => void): void {
  const latest = useRef(close);
  useEffect(() => {
    latest.current = close;
  });
  const [asked, setAsked] = useState(0);
  useEffect(() => (open ? openOverlay(() => {
    latest.current();
    setAsked((n) => n + 1);
  }) : undefined), [open, asked]);
}
