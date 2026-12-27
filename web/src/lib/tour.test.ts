import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setTransport } from '../api/client.ts';
import { setLocale } from '../i18n/index.ts';
import { completeTour } from '../store/actions.ts';
import { initialState } from '../store/state.ts';
import { getState, setState } from '../store/store.ts';
import {
  findTarget, onTourRequest, PHOTO_STEP, placeCard, rememberTourDone, requestTour, shouldStartTour, TOUR_DONE_KEY, TOUR_STEPS, tourDoneHere, tourProgress, tourSteps,
  type Rect,
} from './tour.ts';

const memory = new Map<string, string>();
const storage = { getItem: (k: string) => memory.get(k) ?? null, setItem: (k: string, v: string) => void memory.set(k, v) };
(globalThis as { localStorage?: unknown }).localStorage = { ...storage, removeItem: (k: string) => void memory.delete(k), clear: () => memory.clear() };

const desktop = { width: 1280, height: 800 };
const phone = { width: 390, height: 844 };
const el = (r: Rect) => ({ getBoundingClientRect: () => r });
const page = (found: Record<string, Rect>) => (selector: string) => {
  const name = /data-tour="([^"]+)"/.exec(selector)![1]!;
  return found[name] ? el(found[name]) : null;
};
const step = (id: string) => TOUR_STEPS.find((s) => s.id === id)!;

beforeEach(async () => {
  memory.clear();
  setState(() => initialState());
  await setLocale('en');
});
afterEach(() => setTransport({ fetch: async () => new Response('{}', { status: 200 }) }));

describe('the tour steps', () => {
  it('runs Threads, Done, Notifications, Search with the agreed wording', () => {
    expect(TOUR_STEPS.map((s) => s.id)).toEqual(['threads', 'done', 'notifications', 'search']);
    expect(TOUR_STEPS.map((s) => s.title())).toEqual(['Conversations live in threads', 'Mark done to clear your Inbox', 'You choose what reaches you', 'Find anything']);
    expect(step('notifications').text('desktop')).toBe('Hidoki is quiet by default. Snooze when you need focus, and pick what notifies you in Settings, Notifications.');
    expect(tourProgress(1, TOUR_STEPS.length)).toBe('Step 2 of 4');
  });

  it('asks for a photo first, only from someone without one', () => {
    expect(tourSteps({ avatarUrl: null }).map((s) => s.id)).toEqual(['photo', 'threads', 'done', 'notifications', 'search']);
    expect(tourSteps({}).map((s) => s.id)[0]).toBe('photo');
    expect(tourSteps({ avatarUrl: '/api/v1/files/x' })).toEqual(TOUR_STEPS);
    expect(tourSteps(null)).toEqual(TOUR_STEPS);
    expect(PHOTO_STEP.title()).toBe('Add your photo');
    expect(findTarget(PHOTO_STEP, 'desktop', page({ channels: { top: 1, left: 1, width: 9, height: 9 } }), desktop)).toBeNull();
  });

  it('tells phones to swipe and tap, and desktops to press /', () => {
    expect(step('done').text('phone')).toMatch(/Swipe left on a thread to mark it done\.$/);
    expect(step('done').text('desktop')).not.toMatch(/Swipe/);
    expect(step('search').text('desktop')).toMatch(/Press \/ to start\.$/);
    expect(step('search').text('phone')).toMatch(/Tap search to start\.$/);
  });

  it('points at the side menu on desktop and the tab bar and top bar on phones', () => {
    expect(TOUR_STEPS.map((s) => s.targets.desktop[0])).toEqual(['channels', 'done', 'snooze', 'search']);
    expect(TOUR_STEPS.map((s) => s.targets.phone[0])).toEqual(['tab-channels', 'tab-inbox', 'tab-you', 'topbar-search']);
  });
});

describe('finding a step target', () => {
  const box = { top: 100, left: 10, width: 200, height: 30 };

  it('uses the first target on screen', () => {
    expect(findTarget(step('done'), 'desktop', page({ done: box, 'inbox-heading': { ...box, top: 50 } }), desktop)?.getBoundingClientRect()).toBe(box);
  });

  it('falls back to the Inbox heading when the Inbox is empty', () => {
    const heading = { ...box, top: 50 };
    expect(findTarget(step('done'), 'desktop', page({ 'inbox-heading': heading }), desktop)?.getBoundingClientRect()).toBe(heading);
  });

  it('gives nothing when the target is missing, hidden or off screen, so the card is centred', () => {
    expect(findTarget(step('threads'), 'desktop', page({}), desktop)).toBeNull();
    expect(findTarget(step('threads'), 'desktop', page({ channels: { ...box, width: 0, height: 0 } }), desktop)).toBeNull();
    expect(findTarget(step('threads'), 'desktop', page({ channels: { ...box, left: -300 } }), desktop)).toBeNull();
    // Before the phone tab bar exists, phones get centred cards.
    expect(findTarget(step('threads'), 'phone', page({ channels: box }), phone)).toBeNull();
  });

  it('centres everything on very small or landscape phone screens', () => {
    expect(findTarget(step('threads'), 'phone', page({ 'tab-channels': box }), { width: 340, height: 600 })).toBeNull();
    expect(findTarget(step('threads'), 'phone', page({ 'tab-channels': box }), { width: 800, height: 380 })).toBeNull();
  });
});

describe('placing the card', () => {
  const card = { width: 320, height: 200 };
  const overlaps = (p: { top: number; left: number }, w: number, r: Rect) => p.left < r.left + r.width && r.left < p.left + w && p.top < r.top + r.height && r.top < p.top + card.height;

  it('sits to the right of a side menu target on desktop, inside the viewport', () => {
    const target = { top: 300, left: 10, width: 220, height: 200 };
    const p = placeCard(target, card, desktop, 'desktop');
    expect(p.centred).toBe(false);
    expect(p.left).toBeGreaterThan(target.left + target.width);
    expect(overlaps(p, card.width, target)).toBe(false);
  });

  it('mirrors for right-to-left languages', () => {
    const target = { top: 300, left: 1050, width: 220, height: 200 };
    const p = placeCard(target, card, desktop, 'desktop', true);
    expect(p.left + card.width).toBeLessThanOrEqual(target.left);
  });

  it('keeps the card inside the viewport near the bottom edge', () => {
    const p = placeCard({ top: 760, left: 10, width: 200, height: 30 }, card, desktop, 'desktop');
    expect(p.top + card.height).toBeLessThanOrEqual(desktop.height - 16);
  });

  it('goes above a tab bar target on phones, full width less 1rem each side', () => {
    const tab = { top: 790, left: 100, width: 80, height: 50 };
    const p = placeCard(tab, card, phone, 'phone');
    expect(p).toMatchObject({ left: 16, width: phone.width - 32, centred: false });
    expect(p.top + card.height).toBeLessThanOrEqual(tab.top);
  });

  it('goes below a top bar target on phones', () => {
    const top = { top: 8, left: 330, width: 44, height: 44 };
    const p = placeCard(top, card, phone, 'phone');
    expect(p.top).toBeGreaterThanOrEqual(top.top + top.height);
  });

  it('is centred with no target', () => {
    expect(placeCard(null, card, desktop, 'desktop')).toMatchObject({ centred: true, left: (desktop.width - card.width) / 2 });
  });
});

describe('starting the tour by itself', () => {
  const me = { id: 7, tourCompletedAt: null };
  const ok = { me, doneHere: false, dialogOpen: false, path: '/w/1/inbox' };

  it('starts for someone who has not taken it', () => {
    expect(shouldStartTour(ok)).toBe(true);
  });

  it("doesn't start once taken, on this device or another, or over a dialog", () => {
    expect(shouldStartTour({ ...ok, me: { id: 7, tourCompletedAt: 100 } })).toBe(false);
    expect(shouldStartTour({ ...ok, doneHere: true })).toBe(false);
    expect(shouldStartTour({ ...ok, dialogOpen: true })).toBe(false);
    expect(shouldStartTour({ ...ok, me: null })).toBe(false);
  });

  it("doesn't start on settings or signed-out pages", () => {
    expect(shouldStartTour({ ...ok, path: '/settings/notifications' })).toBe(false);
    expect(shouldStartTour({ ...ok, path: '/w/1/settings' })).toBe(false);
    expect(shouldStartTour({ ...ok, path: '/login' })).toBe(false);
  });
});

describe('remembering the tour on this device', () => {
  it('keeps each account apart', () => {
    rememberTourDone(storage, 7);
    rememberTourDone(storage, 7);
    expect(tourDoneHere(storage, 7)).toBe(true);
    expect(tourDoneHere(storage, 8)).toBe(false);
    expect(JSON.parse(memory.get(TOUR_DONE_KEY)!)).toEqual([7]);
  });

  it('shrugs off broken storage', () => {
    memory.set(TOUR_DONE_KEY, '{not json');
    expect(tourDoneHere(storage, 7)).toBe(false);
    expect(tourDoneHere(null, 7)).toBe(false);
  });

  it('restarts from the menu through requestTour', () => {
    let asked = 0;
    const stop = onTourRequest(() => asked++);
    requestTour();
    stop();
    requestTour();
    expect(asked).toBe(1);
  });
});

describe('finishing the tour', () => {
  it('marks it done here at once and tells the server', async () => {
    const sent: unknown[] = [];
    setTransport({
      fetch: async (_url: RequestInfo | URL, init?: RequestInit) => {
        sent.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({ user: { id: 7, name: 'Jo', tourCompletedAt: 123 } }), { status: 200, headers: { 'content-type': 'application/json' } });
      },
    });
    setState((s) => ({ ...s, auth: 'authed', me: { id: 7, name: 'Jo', shortName: 'Jo', tourCompletedAt: null } }));
    const done = completeTour();
    expect(tourDoneHere(storage, 7)).toBe(true);
    expect(getState().me?.tourCompletedAt).not.toBeNull();
    await done;
    expect(sent).toEqual([{ tourCompleted: true }]);
    expect(getState().me?.tourCompletedAt).toBe(123);
  });

  it('keeps it done on this device when the server cannot be reached', async () => {
    setTransport({ fetch: async () => { throw new TypeError('offline'); } });
    setState((s) => ({ ...s, auth: 'authed', me: { id: 7, name: 'Jo', shortName: 'Jo', tourCompletedAt: null } }));
    await completeTour();
    expect(tourDoneHere(storage, 7)).toBe(true);
    expect(shouldStartTour({ me: { id: 7, tourCompletedAt: null }, doneHere: tourDoneHere(storage, 7), dialogOpen: false, path: '/w/1/inbox' })).toBe(false);
  });
});
