import { beforeEach, describe, expect, it } from 'vitest';

const store = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k),
};

const { badgeCount, getDefaultTeam, getMessagesFilter, setMessagesFilter, getShowFormerMembers, setShowFormerMembers, homeWorkspace, setDefaultTeam, getTimeFormat, getUnreadBadge, hour12For, setTimeFormat, setUnreadBadge } = await import('./prefs.ts');
const { clockTime, fullDate } = await import('./time.ts');

beforeEach(() => store.clear());

describe('time format preference', () => {
  it('follows the device until a choice is made', () => {
    expect(getTimeFormat()).toBe('system');
    expect(hour12For('system')).toBeUndefined();
  });

  it('remembers 12 and 24 hour choices and drops back to the device setting', () => {
    setTimeFormat('24h');
    expect(getTimeFormat()).toBe('24h');
    setTimeFormat('12h');
    expect(getTimeFormat()).toBe('12h');
    setTimeFormat('system');
    expect(getTimeFormat()).toBe('system');
    expect(store.size).toBe(0);
  });

  it('ignores a stored value it does not know', () => {
    store.set('hidoki-time-format', 'sundial');
    expect(getTimeFormat()).toBe('system');
  });

  it('shows the same moment as 1:00 PM or 13:00', () => {
    const at = new Date(2026, 10, 28, 13, 5).getTime() / 1000;
    setTimeFormat('24h');
    expect(clockTime(at, 'en-GB')).toBe('13:05');
    expect(fullDate(at, 'en-US')).toContain('13:05');
    setTimeFormat('12h');
    expect(clockTime(at, 'en-GB')).toMatch(/^1:05\s?pm$/i);
    expect(fullDate(at, 'en-GB')).toMatch(/1:05\s?pm/i);
  });
});

describe('unread badge preference', () => {
  it('is on until switched off, and switching it on again clears the stored choice', () => {
    expect(getUnreadBadge()).toBe(true);
    setUnreadBadge(false);
    expect(getUnreadBadge()).toBe(false);
    setUnreadBadge(true);
    expect(getUnreadBadge()).toBe(true);
    expect(store.size).toBe(0);
  });

  it('shows no count when it is off', () => {
    expect(badgeCount(7, true)).toBe(7);
    expect(badgeCount(7, false)).toBe(0);
  });
});

describe('default team preference', () => {
  const teams = [{ id: 1 }, { id: 2 }, { id: 3 }];

  it('opens the first team until one is chosen', () => {
    expect(getDefaultTeam()).toBeNull();
    expect(homeWorkspace(teams, getDefaultTeam())?.id).toBe(1);
  });

  it('opens the chosen team', () => {
    setDefaultTeam(3);
    expect(getDefaultTeam()).toBe(3);
    expect(homeWorkspace(teams, getDefaultTeam())?.id).toBe(3);
  });

  it('falls back to the first team when the chosen one is gone', () => {
    setDefaultTeam(9);
    expect(homeWorkspace(teams, getDefaultTeam())?.id).toBe(1);
    expect(homeWorkspace([], 9)).toBeUndefined();
  });

  it('forgets the choice when cleared and ignores junk', () => {
    setDefaultTeam(2);
    setDefaultTeam(null);
    expect(store.size).toBe(0);
    store.set('hidoki-default-team', 'abc');
    expect(getDefaultTeam()).toBeNull();
  });
});

describe('messages filter preference', () => {
  it('defaults to All and is kept per person', () => {
    expect(getMessagesFilter(1)).toBe('all');
    setMessagesFilter(1, 'groups');
    setMessagesFilter(2, 'people');
    expect(getMessagesFilter(1)).toBe('groups');
    expect(getMessagesFilter(2)).toBe('people');
    expect(store.get('hidoki-messages-filter:1')).toBe('groups');
  });

  it('drops back to All, and ignores unknown values and signed-out callers', () => {
    setMessagesFilter(1, 'people');
    setMessagesFilter(1, 'all');
    expect(store.size).toBe(0);
    store.set('hidoki-messages-filter:1', 'everyone');
    expect(getMessagesFilter(1)).toBe('all');
    setMessagesFilter(undefined, 'groups');
    expect(getMessagesFilter(undefined)).toBe('all');
    expect(store.has('hidoki-messages-filter:undefined')).toBe(false);
  });
});

describe('people who left preference', () => {
  it('is off until turned on, and off again leaves nothing stored', () => {
    expect(getShowFormerMembers()).toBe(false);
    setShowFormerMembers(true);
    expect(getShowFormerMembers()).toBe(true);
    setShowFormerMembers(false);
    expect(getShowFormerMembers()).toBe(false);
    expect(store.size).toBe(0);
  });
});
