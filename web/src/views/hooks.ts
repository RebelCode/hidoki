import { createElement, useEffect, useRef, useState, type RefObject } from 'react';
import { activeTypers } from '../store/state.ts';
import { useStore } from '../store/store.ts';
import { typingLine } from '../store/text.ts';
import { onOverviewRequest } from '../lib/hotkeys.ts';
import { t } from '../i18n/index.ts';

export function useShortcutsDialog(): [boolean, (open: boolean) => void] {
  const [open, setOpen] = useState(false);
  useEffect(() => onOverviewRequest(() => setOpen(true)), []);
  return [open, setOpen];
}

export function useNearBottom(ref: RefObject<HTMLElement | null>, threshold = 120): RefObject<boolean> {
  const near = useRef(true);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const fn = () => {
      near.current = el.scrollHeight - el.scrollTop - el.clientHeight < threshold;
    };
    fn();
    el.addEventListener('scroll', fn, { passive: true });
    return () => el.removeEventListener('scroll', fn);
  });
  return near;
}

export function useThrottle(fn: () => void, ms: number): () => void {
  const last = useRef(0);
  const fnRef = useRef(fn);
  fnRef.current = fn;
  return useRef(() => {
    const now = Date.now();
    if (now - last.current > ms) {
      last.current = now;
      fnRef.current();
    }
  }).current;
}

export function useTypingNames(key: string): string[] {
  const entries = useStore((s) => s.typers[key]);
  const users = useStore((s) => s.users);
  const meId = useStore((s) => s.me?.id);
  const [tick, setTick] = useState(0);
  const now = Date.now();
  const live = (entries ?? []).filter((e) => e.until > now);
  const next = live.length ? Math.min(...live.map((e) => e.until)) : 0;
  useEffect(() => {
    if (!next) return;
    const id = setTimeout(() => setTick((n) => n + 1), Math.max(0, next - Date.now()) + 20);
    return () => clearTimeout(id);
  }, [entries, next, tick]);
  return activeTypers(entries, now, meId).map((id) => users[id]?.shortName || users[id]?.name || t('hooks.someone'));
}

export function TypingLine({ userName, userNames }: { userName?: string; userNames?: string[] }) {
  const names = userNames ?? (userName ? [userName] : []);
  const [, force] = useState(0);
  const sig = names.join('|');
  useEffect(() => {
    if (!sig) return;
    const id = setTimeout(() => force((n) => n + 1), 6500);
    return () => clearTimeout(id);
  }, [sig]);
  return createElement('p', { className: 'typing', 'aria-live': 'polite' }, names.length ? typingLine(names) + '…' : '');
}
