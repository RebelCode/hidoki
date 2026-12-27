import type { User } from '../api/types.ts';
import { BRAND } from '../brand.ts';
import { t } from '../i18n/index.ts';

// The first-run tour: four short steps for new members (Threads, Done, Notifications, Search), after
// one that asks for a photo when they don't have one. The four each point at a real part of the
// screen, found by its data-tour attribute; the photo step is centred. This file holds
// the parts that don't need React: the steps, where to look for each target, where the card goes,
// whether the tour should start, and the local "done" copy kept while the server can't be reached.

export type TourLayout = 'desktop' | 'phone';
export type TourStepId = 'photo' | 'threads' | 'done' | 'notifications' | 'search';

export type TourStep = {
  id: TourStepId;
  // data-tour values to try, in order, for each layout. The first one on screen wins.
  targets: Record<TourLayout, readonly string[]>;
  title: () => string;
  text: (layout: TourLayout) => string;
};

export const TOUR_STEPS: readonly TourStep[] = [
  {
    id: 'threads',
    targets: { desktop: ['channels'], phone: ['tab-channels'] },
    title: () => t('tour.threads.title'),
    text: () => t('tour.threads.text'),
  },
  {
    id: 'done',
    // The first Inbox row's Mark done button; with nothing in the Inbox, its heading.
    targets: { desktop: ['done', 'inbox-heading'], phone: ['tab-inbox', 'inbox-heading'] },
    title: () => t('tour.done.title'),
    text: (layout) => (layout === 'phone' ? `${t('tour.done.text')} ${t('tour.done.swipe')}` : t('tour.done.text')),
  },
  {
    id: 'notifications',
    targets: { desktop: ['snooze'], phone: ['tab-you'] },
    title: () => t('tour.notifications.title'),
    text: () => t('tour.notifications.text', { app: BRAND.name }),
  },
  {
    id: 'search',
    targets: { desktop: ['search'], phone: ['topbar-search'] },
    title: () => t('tour.search.title'),
    text: (layout) => (layout === 'phone' ? t('tour.search.textPhone') : t('tour.search.text')),
  },
];

export const PHOTO_STEP: TourStep = {
  id: 'photo',
  targets: { desktop: [], phone: [] },
  title: () => t('tour.photo.title'),
  text: () => t('tour.photo.text'),
};

// Worked out once when the tour starts, so adding a photo doesn't renumber the steps halfway.
export const tourSteps = (me: Pick<User, 'avatarUrl'> | null | undefined): readonly TourStep[] =>
  (me && !me.avatarUrl ? [PHOTO_STEP, ...TOUR_STEPS] : TOUR_STEPS);

export const tourProgress = (index: number, total: number) => t('tour.progress', { step: index + 1, total });

// Phone width is the Android app (and a phone browser): the same width the rest of the CSS uses.
export { PHONE_QUERY } from '../views/tabs.ts';

export type Rect = { top: number; left: number; width: number; height: number };
export type Size = { width: number; height: number };

// Too small to point at anything without covering it: the card sits in the middle instead.
export function tooSmallForSpotlight(vp: Size): boolean {
  return vp.width < 360 || (vp.height < 420 && vp.width > vp.height);
}

export function onScreen(r: Rect, vp: Size): boolean {
  return r.width > 0 && r.height > 0 && r.left + r.width > 0 && r.top + r.height > 0 && r.left < vp.width && r.top < vp.height;
}

// The element a step points at, or null when none of its targets is on screen (the side menu is
// hidden, a section is collapsed, the tab bar isn't there). The tour never opens things to find one.
export function findTarget<E extends { getBoundingClientRect(): Rect }>(
  step: TourStep, layout: TourLayout, query: (selector: string) => E | null, vp: Size,
): E | null {
  if (tooSmallForSpotlight(vp)) return null;
  for (const name of step.targets[layout]) {
    const el = query(`[data-tour="${name}"]`);
    if (el && onScreen(el.getBoundingClientRect(), vp)) return el;
  }
  return null;
}

// The space between the target and the cut-out around it, and between the cut-out and the card.
export const CUTOUT_GAP = 4;
const CARD_GAP = 12;
const EDGE = 16;

const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(v, max));
const overlaps = (a: Rect, b: Rect) => a.left < b.left + b.width && b.left < a.left + a.width && a.top < b.top + b.height && b.top < a.top + a.height;

export type CardPlace = { top: number; left: number; width?: number; centred: boolean };

// Where the card goes: beside the target on desktop (after it in reading order, else before it,
// else below or above), above or below it on phones at full width less the margins. Always inside
// the viewport and never over the target; centred when there's no target or no room.
export function placeCard(target: Rect | null, card: Size, vp: Size, layout: TourLayout, rtl = false): CardPlace {
  const width = layout === 'phone' ? Math.max(0, vp.width - 2 * EDGE) : card.width;
  const centred: CardPlace = { top: Math.max(EDGE, (vp.height - card.height) / 2), left: Math.max(EDGE, (vp.width - width) / 2), centred: true, ...(layout === 'phone' ? { width } : {}) };
  if (!target) return centred;
  const cut: Rect = { top: target.top - CUTOUT_GAP, left: target.left - CUTOUT_GAP, width: target.width + 2 * CUTOUT_GAP, height: target.height + 2 * CUTOUT_GAP };
  const fitsX = (x: number) => x >= EDGE && x + width <= vp.width - EDGE;
  const fitsY = (y: number) => y >= EDGE && y + card.height <= vp.height - EDGE;
  const right = cut.left + cut.width + CARD_GAP;
  const left = cut.left - CARD_GAP - width;
  const below = cut.top + cut.height + CARD_GAP;
  const above = cut.top - CARD_GAP - card.height;
  const candidates: { top: number; left: number }[] = [];
  if (layout === 'desktop') {
    const y = clamp(cut.top, EDGE, vp.height - EDGE - card.height);
    for (const x of rtl ? [left, right] : [right, left]) if (fitsX(x)) candidates.push({ top: y, left: x });
  }
  const x = layout === 'phone' ? EDGE : clamp(rtl ? cut.left + cut.width - width : cut.left, EDGE, vp.width - EDGE - width);
  // On phones the targets are mostly in the tab bar at the bottom, so above comes first.
  for (const y of layout === 'phone' ? [above, below] : [below, above]) if (fitsY(y)) candidates.push({ top: y, left: x });
  const spot = candidates.find((c) => !overlaps({ ...c, width, height: card.height }, cut));
  if (!spot) return centred;
  return { ...spot, centred: false, ...(layout === 'phone' ? { width } : {}) };
}

// Whether to show the tour by itself: someone who hasn't finished or skipped it, not on this device
// either, with nothing else open on top (an invite, the Twist import, a password change).
export function shouldStartTour(p: { me: Pick<User, 'id' | 'tourCompletedAt'> | null | undefined; doneHere: boolean; dialogOpen: boolean; path: string }): boolean {
  if (!p.me || p.me.tourCompletedAt != null || p.doneHere || p.dialogOpen) return false;
  return /^\/w\/\d+(\/|$)/.test(p.path) && !/\/settings(\/|$)/.test(p.path);
}

// Kept on the device too, so a tour finished offline doesn't show again before the server hears.
export const TOUR_DONE_KEY = 'hidoki-tour-done';
type Store = Pick<Storage, 'getItem' | 'setItem'>;

function doneIds(storage: Store): number[] {
  try {
    const ids = JSON.parse(storage.getItem(TOUR_DONE_KEY) ?? '[]');
    return Array.isArray(ids) ? ids.filter((x): x is number => typeof x === 'number') : [];
  } catch {
    return [];
  }
}

export function tourDoneHere(storage: Store | null, userId: number): boolean {
  return !!storage && doneIds(storage).includes(userId);
}

export function rememberTourDone(storage: Store | null, userId: number): void {
  if (!storage) return;
  try {
    const ids = doneIds(storage);
    if (!ids.includes(userId)) storage.setItem(TOUR_DONE_KEY, JSON.stringify([...ids, userId]));
  } catch {
    // Storage full or blocked: the server copy still counts.
  }
}

export function localStore(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

// "Take the tour" in the workspace menu and the command palette.
const listeners = new Set<() => void>();
export function requestTour(): void {
  listeners.forEach((fn) => fn());
}
export function onTourRequest(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
