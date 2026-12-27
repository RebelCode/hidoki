import { useRef, useState, useSyncExternalStore, type KeyboardEvent, type PointerEvent } from 'react';
import { usePref } from '../lib/prefs.ts';
import { clampSide, setSidebarWidth, showSidebarWidth, sidebarWidth, sideKey, sideLimits } from '../lib/sidebarWidth.ts';
import { t } from '../i18n/index.ts';

const rootStyle = () => getComputedStyle(document.documentElement);
const remPx = () => parseFloat(rootStyle().fontSize);
const isRtl = () => rootStyle().direction === 'rtl';

function onResize(fn: () => void) {
  window.addEventListener('resize', fn);
  return () => window.removeEventListener('resize', fn);
}

// The handle on the side menu's edge: drag it, use the arrow keys, Home and End, or double-click to go back to the
// default. The stylesheet shows it only where the side menu is a column, not a drawer.
export function SidebarResizer() {
  const chosen = usePref(sidebarWidth);
  const viewport = useSyncExternalStore(onResize, () => window.innerWidth / remPx());
  const limits = sideLimits(viewport);
  const [live, setLive] = useState<number | null>(null);
  const width = clampSide(live ?? chosen ?? limits.fallback, limits);
  const drag = useRef<{ x: number; from: number; to: number | null } | null>(null);
  const px = (rem: number) => Math.round(rem * remPx());

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { x: e.clientX, from: width, to: null };
  };
  const onPointerMove = (e: PointerEvent) => {
    const d = drag.current;
    if (!d || (d.to === null && e.clientX === d.x)) return;
    d.to = clampSide(d.from + ((e.clientX - d.x) * (isRtl() ? -1 : 1)) / remPx(), limits);
    showSidebarWidth(d.to);
    setLive(d.to);
  };
  const onPointerUp = () => {
    if (drag.current?.to != null) setSidebarWidth(drag.current.to);
  };
  // Comes after pointerup, and on its own when the browser takes the drag away: then the kept width returns.
  const onLostPointerCapture = () => {
    drag.current = null;
    showSidebarWidth(sidebarWidth());
    setLive(null);
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    const next = sideKey(e.key, width, limits, isRtl());
    if (next === null) return;
    e.preventDefault();
    setSidebarWidth(next);
  };

  return (
    <div
      className="side-resize"
      role="separator"
      aria-orientation="vertical"
      aria-controls="sidebar"
      aria-label={t('sidebar.width')}
      aria-valuemin={px(limits.min)}
      aria-valuemax={px(limits.max)}
      aria-valuenow={px(width)}
      title={t('sidebar.widthHint')}
      tabIndex={0}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onLostPointerCapture={onLostPointerCapture}
      onDoubleClick={() => setSidebarWidth(null)}
      onKeyDown={onKeyDown}
    />
  );
}
