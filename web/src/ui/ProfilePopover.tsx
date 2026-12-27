import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useBackClose } from '../lib/backStack.ts';
import { useNavigate } from 'react-router';
import { api } from '../api/client.ts';
import type { Agent, Id } from '../api/types.ts';
import { profileDetails } from '../lib/profileDetails.ts';
import { activeAway, awayLine, backIn, localTime, localTimeLine } from '../lib/away.ts';
import { profileTarget, setProfileOpener } from '../lib/profileBus.ts';
import { openReport, setBlocked, useBlocked } from '../lib/safety.ts';
import { errorMessage, startConversation, toast } from '../store/actions.ts';
import { useStore } from '../store/store.ts';
import { AuthorBadge, userBadge } from './AiBadge.tsx';
import { Avatar } from './Avatar.tsx';
import { Icon } from './Icon.tsx';
import { t as tr } from '../i18n/index.ts';

function Clock() {
  return (
    <svg className="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 7v5l3 2" />
    </svg>
  );
}

interface Open {
  userId: Id;
  anchor: HTMLElement | null;
}

export function ProfilePopover({ ws }: { ws: Id }) {
  const [open, setOpen] = useState<Open | null>(null);
  const user = useStore((s) => (open ? s.users[open.userId] : undefined));
  const meId = useStore((s) => s.me?.id);
  const navigate = useNavigate();
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [agent, setAgent] = useState<Agent | null>(null);
  const owner = useStore((s) => (agent?.ownerId != null ? s.users[agent.ownerId] : undefined));
  const isAgent = user?.kind === 'agent';
  const blockedIds = useBlocked();

  useEffect(() => {
    setAgent(null);
    if (!open || !isAgent) return;
    let live = true;
    api.agent(open.userId).then((a) => live && setAgent(a), () => undefined);
    return () => {
      live = false;
    };
  }, [open, isAgent]);

  useEffect(() => setProfileOpener((userId, anchor) => { setPos(null); setNow(Date.now()); setOpen({ userId, anchor }); }), []);

  useEffect(() => {
    const click = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey) return;
      const t = profileTarget(e.target);
      if (!t) return;
      e.preventDefault();
      setPos(null);
      setNow(Date.now());
      setOpen({ userId: t.userId, anchor: t.el });
    };
    const key = (e: KeyboardEvent) => {
      if ((e.key !== 'Enter' && e.key !== ' ') || !(e.target instanceof HTMLElement) || !e.target.matches('[data-profile-user][role="button"], .mention[role="button"]')) return;
      const t = profileTarget(e.target);
      if (!t) return;
      e.preventDefault();
      setPos(null);
      setNow(Date.now());
      setOpen({ userId: t.userId, anchor: t.el });
    };
    document.addEventListener('click', click);
    document.addEventListener('keydown', key);
    return () => {
      document.removeEventListener('click', click);
      document.removeEventListener('keydown', key);
    };
  }, []);

  const close = () => {
    const back = open?.anchor;
    setOpen(null);
    if (back && back.isConnected && back.matches('button, [tabindex], a')) back.focus({ preventScroll: true });
  };
  useBackClose(!!open, close);

  useEffect(() => {
    if (!open) return;
    const down = (e: PointerEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(null);
    };
    const esc = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      e.preventDefault();
      close();
    };
    document.addEventListener('pointerdown', down, true);
    document.addEventListener('keydown', esc, true);
    return () => {
      document.removeEventListener('pointerdown', down, true);
      document.removeEventListener('keydown', esc, true);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useLayoutEffect(() => {
    const box = ref.current;
    if (!open || !box) return;
    const w = box.offsetWidth;
    const h = box.offsetHeight;
    const pad = 8;
    const r = open.anchor?.getBoundingClientRect();
    let left = r ? r.left : (innerWidth - w) / 2;
    let top = r ? r.bottom + 6 : (innerHeight - h) / 2;
    if (r && top + h > innerHeight - pad && r.top - 6 - h >= pad) top = r.top - 6 - h;
    left = Math.max(pad, Math.min(left, innerWidth - w - pad));
    top = Math.max(pad, Math.min(top, innerHeight - h - pad));
    setPos({ left, top });
  }, [open, user]);

  useEffect(() => {
    if (open && pos) ref.current?.querySelector<HTMLElement>('button')?.focus({ preventScroll: true });
  }, [open, pos]);

  if (!open) return null;
  const nowSec = now / 1000;
  const away = activeAway(user?.away, nowSec);
  const time = localTime(user?.timezone, now);
  const back = away ? backIn(away, nowSec) : null;
  const details = user && !isAgent ? profileDetails(user, meId) : null;

  const message = async () => {
    if (!user) return;
    setBusy(true);
    try {
      const conv = await startConversation(user.id === meId ? [] : [user.id]);
      setOpen(null);
      navigate(`/w/${ws}/msg/${conv.id}`);
    } catch (e) {
      toast({ tone: 'error', message: errorMessage(e) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div ref={ref} className="profile-pop" role="dialog" aria-label={user ? tr('ui.profilePopover.profileOf', { name: user.name }) : tr('ui.profilePopover.profile')} style={pos ? { left: pos.left, top: pos.top } : { visibility: 'hidden', left: 0, top: 0 }}>
      {user ? (
        <>
          <div className="profile-head">
            <Avatar user={user} size="xl" noAway />
            <div className="profile-id">
              <h3 className="profile-name">{user.name}{isAgent && <> <AuthorBadge kind={userBadge(user)} /></>}</h3>
              {isAgent ? (
                <p className="profile-role">{[userBadge(user) === 'app' ? tr('ui.aiBadge.app') : tr('ui.profilePopover.aiAgent'), agent?.modelLabel, owner ? tr('ui.profilePopover.ownedBy', { name: owner.name }) : ''].filter(Boolean).join(' · ')}</p>
              ) : user.profession && <p className="profile-role">{user.profession}</p>}
            </div>
          </div>
          {away && (
            <p className="profile-away">
              <span className="profile-away-dot" aria-hidden="true" />
              <span>{awayLine(away, user.timezone)}{back ? ' · ' + back : ''}</span>
            </p>
          )}
          {isAgent && agent?.description && <p className="profile-about">{agent.description}</p>}
          {agent?.status === 'paused' && <p className="profile-away"><span className="profile-away-dot" aria-hidden="true" /><span>{tr('ui.profilePopover.paused')}</span></p>}
          {details?.about && <p className="profile-about">{details.about}</p>}
          {!isAgent && time && <p className="profile-time"><Clock />{localTimeLine(time)}</p>}
          {details && (details.email || details.contact.length > 0) && (
            <dl className="profile-contact">
              {details.email && <><dt>{tr('ui.profilePopover.email')}</dt><dd><a href={'mailto:' + details.email}>{details.email}</a></dd></>}
              {details.contact.length > 0 && <><dt>{tr('ui.profilePopover.contact')}</dt><dd>{details.contact.map((l) => <span key={l}>{l}</span>)}</dd></>}
            </dl>
          )}
          <button type="button" className="btn btn-primary profile-send" disabled={busy} onClick={() => void message()}>
            <Icon name="message" /> {tr('ui.profilePopover.sendMessage')}
          </button>
          {!isAgent && user.id !== meId && (
            <div className="profile-safety">
              <button type="button" className="btn btn-s" onClick={() => { setOpen(null); openReport({ targetType: 'user', targetId: user.id }); }}>
                <Icon name="flag" /> {tr('safety.report')}
              </button>
              <button type="button" className="btn btn-s" onClick={() => void setBlocked(user.id, !blockedIds.has(user.id))}>
                <Icon name="block" /> {blockedIds.has(user.id) ? tr('safety.unblock') : tr('safety.block')}
              </button>
            </div>
          )}
        </>
      ) : (
        <p className="muted">{tr('ui.profilePopover.thisPersonLeftThe')}</p>
      )}
    </div>
  );
}
