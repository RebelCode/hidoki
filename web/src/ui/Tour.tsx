import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { useLocation } from 'react-router';
import type { User } from '../api/types.ts';
import { api } from '../api/client.ts';
import { t } from '../i18n/index.ts';
import { AVATAR_ACCEPT, avatarActions, avatarFileError } from '../lib/avatarActions.ts';
import {
  CUTOUT_GAP, findTarget, localStore, onTourRequest, PHONE_QUERY, placeCard, shouldStartTour, tourDoneHere, tourProgress, tourSteps,
  type CardPlace, type Rect, type TourLayout, type TourStep,
} from '../lib/tour.ts';
import { useBackClose } from '../lib/backStack.ts';
import { completeTour, errorMessage, setMe } from '../store/actions.ts';
import { getState, useStore } from '../store/store.ts';
import { Avatar } from './Avatar.tsx';

// How long the screen must stay settled before the tour starts by itself.
const IDLE_MS = 1000;
const FADE_MS = 150;

const layoutNow = (): TourLayout => (window.matchMedia(PHONE_QUERY).matches ? 'phone' : 'desktop');
const viewport = () => ({ width: window.innerWidth, height: window.innerHeight });
// Anything modal on screen (invite, Twist import, password change, a menu) comes first.
const dialogOpen = () => !!document.querySelector('dialog[open], .popover, .profile-pop');
const rectOf = (el: Element): Rect => {
  const r = el.getBoundingClientRect();
  return { top: r.top, left: r.left, width: r.width, height: r.height };
};

type Run = { index: number; auto: boolean; steps: readonly TourStep[] };

const clearMark = () => document.querySelectorAll('[data-tour-active]').forEach((el) => el.removeAttribute('data-tour-active'));

// The photo step's own body and buttons: Upload photo, or Not now to carry on with the tour. Once
// there's a photo it shows in the preview, and the buttons become Change photo and Next.
function PhotoStep({ me, textId, progress, onNext }: { me: User; textId: string; progress: ReactNode; onNext: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [added, setAdded] = useState(false);
  const next = useRef<HTMLButtonElement>(null);
  const has = !!me.avatarUrl;
  // The upload button had focus and is gone once the photo is in.
  useEffect(() => {
    if (added) next.current?.focus();
  }, [added]);
  const onFile = async (file: File | undefined) => {
    if (!file) return;
    const problem = avatarFileError(file);
    setError(problem ?? '');
    if (problem) return;
    setBusy(true);
    try {
      setMe(await api.uploadAvatar(file));
      setAdded(true);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  const picker = (className: string) => (
    <label className={className} aria-disabled={busy}>
      <input type="file" accept={AVATAR_ACCEPT} disabled={busy} onChange={(e) => { void onFile(e.target.files?.[0]); e.target.value = ''; }} />
      {busy ? t('settings.account.uploading') : avatarActions(me).uploadLabel}
    </label>
  );
  return (
    <>
      <div className="tour-photo">
        <Avatar user={me} size="xl" noAway />
        <p className="tour-text" id={textId}>{t('tour.photo.text')}</p>
      </div>
      {error && <p className="field-error tour-error" role="alert">{error}</p>}
      {progress}
      <div className="tour-actions">
        {has ? picker('btn file-btn tour-btn') : <button type="button" className="link-btn tour-skip" onClick={onNext}>{t('tour.photo.notNow')}</button>}
        {has ? <button type="button" className="btn btn-primary tour-btn" ref={next} onClick={onNext}>{t('tour.next')}</button> : picker('btn btn-primary file-btn tour-btn')}
      </div>
    </>
  );
}

// The first-run tour: a dimmed screen with a cut-out around one part of it, and a small card beside
// it. Clicks on the dimmed screen (and the highlighted control) do nothing. Esc skips; on desktop
// the arrow keys move between steps.
export function Tour() {
  const me = useStore((s) => s.me);
  const inbox = useStore((s) => s.inbox.active.status);
  const { pathname } = useLocation();
  const [run, setRun] = useState<Run | null>(null);
  const [closing, setClosing] = useState(false);
  const [layout, setLayout] = useState<TourLayout>(() => layoutNow());
  const [target, setTarget] = useState<Rect | null>(null);
  const [place, setPlace] = useState<CardPlace | null>(null);
  const card = useRef<HTMLDivElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const returnTo = useRef<Element | null>(null);
  const started = useRef(false);
  const ids = 'tour' + useId().replace(/[^\w-]/g, '');

  const start = useCallback((auto: boolean) => {
    returnTo.current = document.activeElement;
    setPlace(null);
    setClosing(false);
    setRun({ index: 0, auto, steps: tourSteps(getState().me) });
  }, []);

  // A finish that never reached the server (offline last time) is sent again quietly.
  useEffect(() => {
    if (me && me.tourCompletedAt == null && tourDoneHere(localStore(), me.id)) void completeTour();
  }, [me?.id, me?.tourCompletedAt]);

  // Starts once per page load, after the Inbox has loaded (or another page has had time to) and the
  // screen has been idle for a second. A dialog on top makes it wait until that closes.
  const inboxSettled = inbox === 'ready' || inbox === 'error' || !/\/inbox$/.test(pathname);
  useEffect(() => {
    if (started.current || run || !me || !inboxSettled) return;
    if (!shouldStartTour({ me, doneHere: tourDoneHere(localStore(), me.id), dialogOpen: false, path: pathname })) return;
    let timer = 0;
    const attempt = () => {
      if (dialogOpen()) {
        timer = window.setTimeout(attempt, IDLE_MS);
        return;
      }
      started.current = true;
      start(true);
    };
    timer = window.setTimeout(attempt, IDLE_MS);
    return () => window.clearTimeout(timer);
  }, [me, inboxSettled, pathname, run, start]);

  useEffect(() => onTourRequest(() => start(false)), [start]);

  const finish = useCallback(() => {
    if (!run || closing) return;
    if (run.auto || me?.tourCompletedAt == null) void completeTour();
    setClosing(true);
    const back = returnTo.current;
    window.setTimeout(() => {
      clearMark();
      setRun(null);
      setClosing(false);
      const fallback = document.querySelector<HTMLElement>('.pane-list .trow-link');
      if (back instanceof HTMLElement && back.isConnected && back !== document.body) back.focus();
      else fallback?.focus();
    }, matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : FADE_MS);
  }, [run, closing, me?.tourCompletedAt]);

  // Android's Back skips the tour, as Esc does.
  useBackClose(!!run && !closing, finish);

  const go = useCallback((delta: number) => {
    setRun((r) => {
      if (!r) return r;
      const index = r.index + delta;
      return index < 0 || index >= r.steps.length ? r : { ...r, index };
    });
  }, []);
  const next = useCallback(() => (run && run.index === run.steps.length - 1 ? finish() : go(1)), [run, finish, go]);

  // Measures the target and places the card; again on resize, rotation and scrolling. A switch
  // between the desktop and phone layouts restarts the step with the other layout's target.
  const measure = useCallback(() => {
    if (!run) return;
    const lay = layoutNow();
    setLayout(lay);
    const vp = viewport();
    const step = run.steps[run.index]!;
    // The step's main target is marked, so one shown only on hover (Mark done) shows for the tour.
    clearMark();
    const main = step.targets[lay][0];
    if (main) document.querySelector(`[data-tour="${main}"]`)?.setAttribute('data-tour-active', '');
    const el = findTarget(step, lay, (s) => document.querySelector(s), vp);
    const rect = el ? rectOf(el) : null;
    setTarget(rect);
    const box = card.current ? { width: card.current.offsetWidth, height: card.current.offsetHeight } : { width: 320, height: 200 };
    setPlace(placeCard(rect, box, vp, lay, getComputedStyle(document.documentElement).direction === 'rtl'));
  }, [run]);

  useLayoutEffect(() => {
    if (!run) return;
    measure();
    // The card's height depends on the step's text, so measure again once it has drawn.
    const frame = requestAnimationFrame(measure);
    return () => cancelAnimationFrame(frame);
  }, [run, layout, measure]);

  useEffect(() => {
    if (!run) return;
    let frame = 0;
    const later = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(measure);
    };
    window.addEventListener('resize', later);
    window.addEventListener('scroll', later, true);
    const media = window.matchMedia(PHONE_QUERY);
    media.addEventListener('change', later);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('resize', later);
      window.removeEventListener('scroll', later, true);
      media.removeEventListener('change', later);
    };
  }, [run, measure]);

  // Focus goes to the step's title each time, so a screen reader reads the step, then Tab reaches the buttons.
  const placed = !!place;
  useEffect(() => {
    if (run && !closing && placed) title.current?.focus({ preventScroll: true });
  }, [run?.index, run, closing, placed]);

  // While the tour is open the app's own shortcuts wait. Esc skips; Left and Right step on desktop.
  useEffect(() => {
    if (!run) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Tab' || e.key === 'Enter' || e.key === ' ') {
        if (card.current?.contains(e.target as Node)) e.stopImmediatePropagation();
        return;
      }
      e.stopImmediatePropagation();
      const rtl = getComputedStyle(document.documentElement).direction === 'rtl';
      if (e.key === 'Escape') {
        e.preventDefault();
        finish();
      } else if (layoutNow() === 'desktop' && (e.key === 'ArrowRight' || e.key === 'ArrowLeft')) {
        e.preventDefault();
        const forward = (e.key === 'ArrowRight') !== rtl;
        if (forward) next();
        else go(-1);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [run, finish, next, go]);

  if (!run) return null;
  const step = run.steps[run.index]!;
  const last = run.index === run.steps.length - 1;
  const photo = step.id === 'photo' ? me : null;
  const progress = (
    <div className="tour-progress">
      <ol className="tour-line" aria-hidden="true">
        {run.steps.map((s, i) => <li key={s.id} className={'tour-station' + (i === run.index ? ' is-current' : i < run.index ? ' is-past' : '')} />)}
      </ol>
      <span className="tour-count" id={ids + 'progress'}>{tourProgress(run.index, run.steps.length)}</span>
    </div>
  );
  const cut = target && { x: target.left - CUTOUT_GAP, y: target.top - CUTOUT_GAP, w: target.width + 2 * CUTOUT_GAP, h: target.height + 2 * CUTOUT_GAP };
  const cardStyle: CSSProperties = place
    ? { top: place.top, left: place.left, ...(place.width !== undefined ? { width: place.width } : {}) }
    : { visibility: 'hidden' };

  return (
    <div className={'tour' + (closing ? ' is-closing' : '') + (layout === 'phone' ? ' is-phone' : '')}>
      {/* Takes every click outside the card, the highlighted control included. */}
      <div className="tour-block" aria-hidden="true" />
      <svg className="tour-scrim" aria-hidden="true" width="100%" height="100%">
        <defs>
          <mask id={ids + 'mask'}>
            <rect width="100%" height="100%" fill="white" />
            {cut && <rect className="tour-hole" x={cut.x} y={cut.y} width={cut.w} height={cut.h} fill="black" />}
          </mask>
        </defs>
        <rect width="100%" height="100%" mask={`url(#${ids}mask)`} className="tour-dim" />
      </svg>
      {cut && <div className="tour-ring" aria-hidden="true" style={{ top: cut.y, left: cut.x, width: cut.w, height: cut.h }} />}
      <div
        ref={card}
        className={'tour-card' + (place?.centred ? ' is-centred' : '')}
        role="dialog"
        aria-modal="false"
        aria-labelledby={`${ids}progress ${ids}title`}
        aria-describedby={ids + 'text'}
        style={cardStyle}
      >
        <h2 className="tour-title" id={ids + 'title'} ref={title} tabIndex={-1}>{step.title()}</h2>
        {photo ? <PhotoStep me={photo} textId={ids + 'text'} progress={progress} onNext={next} /> : (
          <>
            <p className="tour-text" id={ids + 'text'}>{step.text(layout)}</p>
            {progress}
            <div className="tour-actions">
              <button type="button" className="link-btn tour-skip" onClick={finish}>{t('tour.skip')}</button>
              <span className="tour-actions-end">
                {run.index > 0 && <button type="button" className="btn tour-btn" onClick={() => go(-1)}>{t('tour.back')}</button>}
                <button type="button" className="btn btn-primary tour-btn" onClick={next}>{last ? t('tour.done') : t('tour.next')}</button>
              </span>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
