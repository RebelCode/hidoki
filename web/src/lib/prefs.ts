import { useSyncExternalStore } from 'react';
import { t } from '../i18n/index.ts';

const CHANGED = 'hidoki-prefs-changed';

export function readPref(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function writePref(key: string, value: string | null): void {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    /* private mode: the choice lasts until reload */
  }
  notifyPrefs();
}

// Tells every usePref reader to look again, for a change that didn't go through writePref.
export function notifyPrefs(): void {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(CHANGED));
}

export function usePref<T>(get: () => T): T {
  return useSyncExternalStore(
    (fn) => {
      window.addEventListener(CHANGED, fn);
      window.addEventListener('storage', fn);
      return () => {
        window.removeEventListener(CHANGED, fn);
        window.removeEventListener('storage', fn);
      };
    },
    get,
    get,
  );
}

export type TimeFormat = 'system' | '12h' | '24h';

export const TIME_FORMAT_LABEL: Record<TimeFormat, string> = {
  get system() { return t('lib.prefs.useMyDeviceSetting'); },
  '12h': '1:00pm',
  '24h': '13:00',
};

const TIME_KEY = 'hidoki-time-format';

export function getTimeFormat(): TimeFormat {
  const v = readPref(TIME_KEY);
  return v === '12h' || v === '24h' ? v : 'system';
}

export function setTimeFormat(f: TimeFormat): void {
  writePref(TIME_KEY, f === 'system' ? null : f);
}

export function hour12For(f: TimeFormat): boolean | undefined {
  return f === 'system' ? undefined : f === '12h';
}

export type DateFormat = 'dd/mm/yyyy' | 'dd.mm.yyyy' | 'dd-mm-yyyy' | 'mm/dd/yyyy' | 'yyyy/mm/dd' | 'yyyy-mm-dd';

export const DATE_FORMATS: DateFormat[] = ['dd/mm/yyyy', 'dd.mm.yyyy', 'dd-mm-yyyy', 'mm/dd/yyyy', 'yyyy/mm/dd', 'yyyy-mm-dd'];

export const DATE_FORMAT_LABEL: Record<DateFormat, string> = {
  'dd/mm/yyyy': 'DD/MM/YYYY',
  'dd.mm.yyyy': 'DD.MM.YYYY',
  'dd-mm-yyyy': 'DD-MM-YYYY',
  'mm/dd/yyyy': 'MM/DD/YYYY',
  'yyyy/mm/dd': 'YYYY/MM/DD',
  'yyyy-mm-dd': 'YYYY-MM-DD',
};

const DATE_KEY = 'hidoki-date-format';

export function getDateFormat(): DateFormat {
  const v = readPref(DATE_KEY);
  return DATE_FORMATS.find((f) => f === v) ?? 'dd/mm/yyyy';
}

export function setDateFormat(f: DateFormat): void {
  writePref(DATE_KEY, f === 'dd/mm/yyyy' ? null : f);
}

const BADGE_KEY = 'hidoki-unread-badge';

export function getUnreadBadge(): boolean {
  return readPref(BADGE_KEY) !== 'off';
}

export function setUnreadBadge(on: boolean): void {
  writePref(BADGE_KEY, on ? null : 'off');
}

// What the tab title and the app icon show for this many unread: nothing when the badge is off.
export function badgeCount(unread: number, on: boolean): number {
  return on ? unread : 0;
}

const TEAM_KEY = 'hidoki-default-team';

export function getDefaultTeam(): number | null {
  const v = readPref(TEAM_KEY);
  return v && /^\d+$/.test(v) ? Number(v) : null;
}

export function setDefaultTeam(id: number | null): void {
  writePref(TEAM_KEY, id === null ? null : String(id));
}

// The team to open on launch: the chosen one while the person is still in it, otherwise the first.
export function homeWorkspace<T extends { id: number }>(workspaces: T[], chosen: number | null): T | undefined {
  return workspaces.find((w) => w.id === chosen) ?? workspaces[0];
}

// The Messages list filter: All, People (one-on-one and notes to self) or Groups. Kept per person
// on this device, so two people sharing a browser keep their own choice. Not synced.
export type MessagesFilter = 'all' | 'people' | 'groups';

export const MESSAGES_FILTERS: MessagesFilter[] = ['all', 'people', 'groups'];

const messagesFilterKey = (meId: number) => `hidoki-messages-filter:${meId}`;

export function getMessagesFilter(meId: number | undefined): MessagesFilter {
  if (meId === undefined) return 'all';
  const v = readPref(messagesFilterKey(meId));
  return v === 'people' || v === 'groups' ? v : 'all';
}

export function setMessagesFilter(meId: number | undefined, f: MessagesFilter): void {
  if (meId === undefined) return;
  writePref(messagesFilterKey(meId), f === 'all' ? null : f);
}

// Whether one-on-one chats with people who left the team stay in the sidebar and in Messages.
const FORMER_KEY = 'hidoki-show-former-members';

export function getShowFormerMembers(): boolean {
  return readPref(FORMER_KEY) === 'on';
}

export function setShowFormerMembers(on: boolean): void {
  writePref(FORMER_KEY, on ? 'on' : null);
}
