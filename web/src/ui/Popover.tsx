import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { useBackClose } from '../lib/backStack.ts';

const GAP = 4;
const EDGE = 8;

// A floating popover is placed against the viewport, so a dialog or scroll container around its trigger can't clip it.
// placement 'down' keeps a list under its trigger, as Twist does, unless there's no room for a few rows there.
function floatingPlace(el: HTMLElement, placement: 'auto' | 'down'): CSSProperties | undefined {
  const anchor = el.parentElement?.querySelector('[data-popover-trigger]') ?? el.parentElement;
  if (!anchor) return undefined;
  const r = anchor.getBoundingClientRect();
  const vw = document.documentElement.clientWidth;
  const vh = window.innerHeight;
  const above = r.top - GAP - EDGE;
  const below = vh - r.bottom - GAP - EDGE;
  const up = placement === 'down' ? below < Math.min(el.scrollHeight, 160) && above > below : above >= Math.min(el.scrollHeight, 320) || above > below;
  const left = Math.max(EDGE, Math.min(r.left, vw - el.offsetWidth - EDGE));
  return up
    ? { position: 'fixed', insetInlineStart: left, insetBlockStart: 'auto', insetBlockEnd: vh - r.top + GAP, maxBlockSize: above }
    : { position: 'fixed', insetInlineStart: left, insetBlockStart: r.bottom + GAP, insetBlockEnd: 'auto', maxBlockSize: below };
}

export function Popover({ open, onClose, children, className, label, floating, placement = 'auto' }: { open: boolean; onClose: () => void; children: ReactNode; className?: string; label: string; floating?: boolean; placement?: 'auto' | 'down' }) {
  const ref = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<CSSProperties | undefined>();
  useBackClose(open, onClose);
  useLayoutEffect(() => {
    if (!open || !floating) return;
    const update = () => {
      if (ref.current) setPlace(floatingPlace(ref.current, placement));
    };
    update();
    window.addEventListener('resize', update);
    window.addEventListener('scroll', update, true);
    return () => {
      window.removeEventListener('resize', update);
      window.removeEventListener('scroll', update, true);
      setPlace(undefined);
    };
  }, [open, floating, placement]);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      const el = ref.current;
      if (el && !el.contains(e.target as Node) && !(el.parentElement?.contains(e.target as Node) && (e.target as HTMLElement).closest('[data-popover-trigger]'))) onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        // preventDefault too, so Escape in a popover inside a dialog closes only the popover.
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('pointerdown', onDown, true);
      document.removeEventListener('keydown', onKey, true);
    };
  }, [open, onClose]);
  if (!open) return null;
  return (
    <div ref={ref} className={'popover ' + (floating ? 'popover-floating ' : '') + (className ?? '')} style={place} role="dialog" aria-label={label}>
      {children}
    </div>
  );
}
