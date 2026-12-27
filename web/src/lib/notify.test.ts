import { describe, expect, it } from 'vitest';
import { DEFAULT_NOTIFY, initialNotifyForChannel, manyBody, manyTitle, normalizeNotify, notifyPayload, notifySummary, notifyWarning, plural } from './notify.ts';

const names = { users: (id: number) => 'U' + id, groups: (id: number) => 'G' + id };

describe('notifyPayload', () => {
  it('sends nothing for the default', () => expect(notifyPayload(DEFAULT_NOTIFY, 1)).toEqual({}));
  it('asks for the channel audience', () => expect(notifyPayload({ mode: 'channel', userIds: [], groupIds: [] }, 1)).toEqual({ notifyAudience: 'channel' }));
  it('sends people and groups', () => expect(notifyPayload({ mode: 'custom', userIds: [2, 3], groupIds: [9] }, 1)).toEqual({ recipients: [2, 3], groups: [9] }));
  it('expresses Nobody as the sender alone, which the server filters out', () => {
    expect(notifyPayload({ mode: 'nobody', userIds: [], groupIds: [] }, 7)).toEqual({ recipients: [7] });
  });
  it('treats an empty custom list as Nobody', () => {
    expect(normalizeNotify({ mode: 'custom', userIds: [], groupIds: [] }).mode).toBe('nobody');
    expect(notifyPayload({ mode: 'custom', userIds: [], groupIds: [] }, 7)).toEqual({ recipients: [7] });
  });
});

describe('notifyWarning', () => {
  it('warns on nobody', () => expect(notifyWarning({ mode: 'nobody', userIds: [], groupIds: [] }, undefined, 1)).toEqual({ kind: 'nobody' }));
  it('warns when everyone in a big channel is picked, not counting yourself', () => {
    const members = Array.from({ length: 21 }, (_, i) => i + 1);
    expect(notifyWarning({ mode: 'channel', userIds: [], groupIds: [] }, members, 1)).toEqual({ kind: 'many', count: 20 });
  });
  it('stays quiet for a small channel and for the default', () => {
    expect(notifyWarning({ mode: 'channel', userIds: [], groupIds: [] }, [1, 2, 3], 1)).toBeNull();
    expect(notifyWarning(DEFAULT_NOTIFY, Array.from({ length: 50 }, (_, i) => i), 1)).toBeNull();
  });
});

describe('channel defaults and wording', () => {
  it('prefills the channel default participants without yourself', () => {
    expect(initialNotifyForChannel({ useDefaultRecipients: true, defaultRecipients: [1, 2], defaultGroups: [4] }, 1)).toEqual({ mode: 'custom', userIds: [2], groupIds: [4] });
  });
  it('falls back to the default when defaults are off or empty', () => {
    expect(initialNotifyForChannel({ useDefaultRecipients: false, defaultRecipients: [2] }, 1)).toBe(DEFAULT_NOTIFY);
    expect(initialNotifyForChannel({ useDefaultRecipients: true, defaultRecipients: [1] }, 1)).toBe(DEFAULT_NOTIFY);
    expect(initialNotifyForChannel(undefined, 1)).toBe(DEFAULT_NOTIFY);
  });
  it('summarises each mode', () => {
    expect(notifySummary(DEFAULT_NOTIFY, 'Everyone who interacted (3)', names)).toBe('Everyone who interacted (3)');
    expect(notifySummary({ mode: 'channel', userIds: [], groupIds: [] }, 'x', names)).toBe('Everyone in Channel');
    expect(notifySummary({ mode: 'channel', userIds: [], groupIds: [] }, 'x', names, 5)).toBe('Everyone in Channel (5)');
    expect(notifySummary({ mode: 'custom', userIds: [2], groupIds: [9] }, 'x', names)).toBe('G9, U2');
    expect(notifySummary({ mode: 'custom', userIds: [], groupIds: [] }, 'x', names)).toBe('Nobody');
  });
  it('uses Twist wording for the many warning', () => {
    expect(manyTitle(30)).toBe('Notify 30 people?');
    expect(manyBody(30)).toBe('Using "Everyone in Channel" will notify 30 people. Are you sure?');
    expect(plural(1, 'member', 'members')).toBe('1 member');
    expect(plural(2, 'follower', 'followers')).toBe('2 followers');
  });
});
