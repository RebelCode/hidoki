import { t } from '../i18n/index.ts';
export type MuteDuration = '30min' | 'indefinitely' | { hours: number };

export const MUTE_INDEFINITELY = 4_102_444_800;

export function muteUntil(d: MuteDuration, nowSec: number): number {
  if (d === 'indefinitely') return MUTE_INDEFINITELY;
  if (d === '30min') return nowSec + 30 * 60;
  return nowSec + Math.max(1, Math.round(d.hours)) * 3600;
}

export const muteDuration = (d: MuteDuration, nowSec = Math.floor(Date.now() / 1000)) => muteUntil(d, nowSec);

export function isMuted(mutedUntil: number | null | undefined, nowSec: number): boolean {
  return !!mutedUntil && mutedUntil > nowSec;
}

export type UndoKind = 'thread' | 'conversation';

const WORD: Record<UndoKind, string> = { get thread() { return t('store.text.thread'); }, get conversation() { return t('store.text.message'); } };

function hours(kind: UndoKind, count: number): string {
  return t('store.text.mutedHours', { word: WORD[kind], count });
}

export const undoText = {
  get undoLabel() { return t('store.text.undo'); },
  get closeLabel() { return t('store.text.close'); },
  done: (done: boolean) => (done ? t('store.text.threadMarkedDone') : t('store.text.threadMarkedNotDone')),
  save: (saved: boolean) => (saved ? t('store.text.threadSaved') : t('store.text.threadUnsaved')),
  read: (kind: UndoKind, read: boolean) => t(read ? 'store.text.markedRead' : 'store.text.markedUnread', { word: WORD[kind] }),
  unmute: (kind: UndoKind) => t('store.text.unmuted', { word: WORD[kind] }),
  mute(kind: UndoKind, until: number, nowSec: number): string {
    if (until >= MUTE_INDEFINITELY - 86_400) return t('store.text.mutedIndefinitely', { word: WORD[kind] });
    const secs = until - nowSec;
    if (secs <= 45 * 60) return t('store.text.muted30', { word: WORD[kind] });
    return hours(kind, Math.max(1, Math.round(secs / 3600)));
  },
};

export function typingLine(names: string[]): string {
  if (names.length === 0) return '';
  if (names.length === 1) return t('store.text.typingOne', { name: names[0] });
  if (names.length === 2) return t('store.text.typingTwo', { a: names[0], b: names[1] });
  return t('store.text.typingMany', { count: names.length });
}
