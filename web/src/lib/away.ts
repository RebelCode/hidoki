import type { Away, AwayType } from '../api/types.ts';
import { getTimeFormat, hour12For } from './prefs.ts';
import { t, intlLocale, type MessageKey } from '../i18n/index.ts';

export const AWAY_TITLE: Record<AwayType, string> = {
  get vacation() { return t('lib.away.onVacation'); },
  get sickleave() { return t('lib.away.onSickLeave'); },
  get parental() { return t('lib.away.onParentalLeave'); },
  get other() { return t('lib.away.timeOff'); },
};

export const AWAY_VALUE: Record<AwayType, string> = {
  get vacation() { return t('lib.away.vacation'); },
  get sickleave() { return t('lib.away.sickLeave'); },
  get parental() { return t('lib.away.parentalLeave'); },
  get other() { return t('lib.away.otherReason'); },
};

const DAY = 86400;

export type AwayPhase = 'active' | 'scheduled' | 'over';

export function awayPhase(away: Away | null | undefined, nowSec: number): AwayPhase | null {
  if (!away) return null;
  if (away.to && away.to < nowSec) return 'over';
  if (away.from && away.from > nowSec) return 'scheduled';
  return 'active';
}

export function activeAway(away: Away | null | undefined, nowSec: number): Away | null {
  return away && awayPhase(away, nowSec) === 'active' ? away : null;
}

const shortDate = (sec: number, tz?: string) => new Intl.DateTimeFormat(intlLocale(), { month: 'short', day: 'numeric', ...(tz ? { timeZone: tz } : {}) }).format(new Date(sec * 1000));

export function awayUntil(away: Away, tz?: string): string {
  return away.to ? t('lib.away.until', { date: shortDate(away.to, tz) }) : '';
}

export function awayLine(away: Away, tz?: string): string {
  return [AWAY_TITLE[away.type], awayUntil(away, tz)].filter(Boolean).join(' ');
}

export function backIn(away: Away, nowSec: number): string | null {
  if (!away.to) return null;
  const days = Math.max(1, Math.ceil((away.to - nowSec) / DAY));
  return days === 1 ? t('lib.away.backTomorrow') : t('lib.away.backInDays', { count: days });
}

export function awayDays(away: Away): number | null {
  if (!away.from || !away.to) return null;
  return Math.max(1, Math.round((away.to - away.from) / DAY));
}

const ACTIVE: Record<AwayType, MessageKey> = {
  vacation: 'lib.away.active.vacation',
  sickleave: 'lib.away.active.sickleave',
  parental: 'lib.away.active.parental',
  other: 'lib.away.active.other',
};

const SCHEDULED: Record<AwayType, MessageKey> = {
  vacation: 'lib.away.scheduled.vacation',
  sickleave: 'lib.away.scheduled.sickleave',
  parental: 'lib.away.scheduled.parental',
  other: 'lib.away.scheduled.other',
};

export function ownAwayMessage(away: Away, nowSec: number): string | null {
  const phase = awayPhase(away, nowSec);
  const n = awayDays(away);
  if (!phase || phase === 'over' || n === null) return null;
  return t((phase === 'active' ? ACTIVE : SCHEDULED)[away.type], { count: n });
}

export function localTime(tz: string | undefined, nowMs: number = Date.now()): string | null {
  if (!tz) return null;
  try {
    return new Intl.DateTimeFormat(intlLocale(), { hour: 'numeric', minute: '2-digit', hour12: hour12For(getTimeFormat()), timeZone: tz }).format(new Date(nowMs));
  } catch {
    return null;
  }
}

export const localTimeLine = (time: string) => t('lib.away.localTime', { time });
