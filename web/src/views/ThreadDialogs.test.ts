import { describe, expect, it, vi } from 'vitest';
import type { MenuEntry, MenuItem } from '../ui/Menu.tsx';
import { hotkeyCaps } from '../lib/hotkeys.ts';
import { commentMenuEntries, movableChannels, threadMenuEntries, threadSheetEntries, threadPostMenuEntries, type ThreadMenuOps, type ThreadMenuThread } from './ThreadDialogs.tsx';

const items = (e: MenuEntry[]) => e.filter((x): x is MenuItem => !('separator' in x));
const labels = (e: MenuEntry[]) => items(e).map((x) => x.label);
const find = (e: MenuEntry[], label: string) => items(e).find((x) => x.label === label)!;

const thread = (over: Partial<ThreadMenuThread> = {}): ThreadMenuThread => ({ starred: false, mutedUntil: null, done: false, pinned: false, closed: false, ...over });
const flags = (over: Partial<{ author: boolean; admin: boolean; unread: boolean; nowSec: number }> = {}) => ({ author: false, admin: false, unread: false, nowSec: 1000, ...over });

function ops(): ThreadMenuOps {
  return { dialog: vi.fn(), save: vi.fn(), unmute: vi.fn(), done: vi.fn(), read: vi.fn(), pin: vi.fn(), copyLink: vi.fn() };
}

describe('thread row sheet', () => {
  it('lists the same items as the row\'s ⋯ menu, in the same order', () => {
    const menu = threadMenuEntries(thread(), { ...flags({ author: true }), pin: true }, ops());
    expect(threadSheetEntries(menu, undefined, vi.fn())).toEqual(menu);
  });

  it('ends with why the thread is here on an Inbox row, which opens the explanation', () => {
    const menu = threadMenuEntries(thread(), { ...flags(), markDone: true }, ops());
    const showWhy = vi.fn();
    const sheet = threadSheetEntries(menu, 'You were mentioned', showWhy);
    expect(labels(sheet)).toEqual([...labels(menu), 'Why this thread is here']);
    expect(labels(sheet)[0]).toBe('Mark done');
    find(sheet, 'Why this thread is here').onSelect();
    expect(showWhy).toHaveBeenCalledOnce();
  });
});

describe('thread menu', () => {
  it('lists the Twist items in order for an author, as the thread view shows them', () => {
    expect(labels(threadMenuEntries(thread(), { ...flags({ author: true }), pin: true }, ops()))).toEqual([
      'Edit thread title…', 'Save thread', 'Mute thread…', 'Mark unread',
      'Copy link to thread', 'Pin thread', 'Move thread…', 'Close thread…', 'Delete thread…',
    ]);
  });

  it('leads with Mark done and leaves out Pin on an Inbox row, as Twist does', () => {
    expect(labels(threadMenuEntries(thread(), { ...flags({ author: true }), markDone: true }, ops()))).toEqual([
      'Mark done', 'Edit thread title…', 'Save thread', 'Mute thread…', 'Mark unread',
      'Copy link to thread', 'Move thread…', 'Close thread…', 'Delete thread…',
    ]);
  });

  it('hides edit and delete from people who are neither author nor admin', () => {
    const l = labels(threadMenuEntries(thread(), flags(), ops()));
    expect(l).not.toContain('Edit thread');
    expect(l).not.toContain('Edit thread title…');
    expect(l).not.toContain('Delete thread…');
  });

  it('lets an admin delete', () => {
    expect(labels(threadMenuEntries(thread(), flags({ admin: true }), ops()))).toContain('Delete thread…');
  });

  it('each action calls its handler', () => {
    const o = ops();
    const menu = threadMenuEntries(thread(), { ...flags({ author: true }), markDone: true, pin: true }, o);
    find(menu, 'Edit thread title…').onSelect();
    expect(o.dialog).toHaveBeenLastCalledWith('title');
    find(menu, 'Save thread').onSelect();
    expect(o.save).toHaveBeenLastCalledWith(true);
    find(menu, 'Mute thread…').onSelect();
    expect(o.dialog).toHaveBeenLastCalledWith('mute');
    find(menu, 'Mark done').onSelect();
    expect(o.done).toHaveBeenLastCalledWith(true);
    find(menu, 'Mark unread').onSelect();
    expect(o.read).toHaveBeenLastCalledWith(false);
    find(menu, 'Pin thread').onSelect();
    expect(o.pin).toHaveBeenLastCalledWith(true);
    find(menu, 'Copy link to thread').onSelect();
    expect(o.copyLink).toHaveBeenCalledOnce();
    find(menu, 'Move thread…').onSelect();
    expect(o.dialog).toHaveBeenLastCalledWith('move');
    find(menu, 'Close thread…').onSelect();
    expect(o.dialog).toHaveBeenLastCalledWith('close');
    find(menu, 'Delete thread…').onSelect();
    expect(o.dialog).toHaveBeenLastCalledWith('delete');
  });

  it('flips labels for saved, muted, done, unread, pinned and closed threads', () => {
    const o = ops();
    const menu = threadMenuEntries(thread({ starred: true, mutedUntil: 5000, done: true, pinned: true, closed: true }), { ...flags({ unread: true }), markDone: true, pin: true }, o);
    expect(labels(menu)).toEqual(['Mark not done', 'Unsave thread', 'Unmute thread…', 'Mark read', 'Copy link to thread', 'Unpin thread', 'Move thread…', 'Reopen thread…']);
    find(menu, 'Unsave thread').onSelect();
    expect(o.save).toHaveBeenLastCalledWith(false);
    find(menu, 'Unmute thread…').onSelect();
    expect(o.unmute).toHaveBeenCalledOnce();
    expect(o.dialog).not.toHaveBeenCalled();
    find(menu, 'Mark not done').onSelect();
    expect(o.done).toHaveBeenLastCalledWith(false);
    find(menu, 'Mark read').onSelect();
    expect(o.read).toHaveBeenLastCalledWith(true);
    find(menu, 'Unpin thread').onSelect();
    expect(o.pin).toHaveBeenLastCalledWith(false);
    find(menu, 'Reopen thread…').onSelect();
    expect(o.dialog).toHaveBeenLastCalledWith('reopen');
  });

  it('treats an expired mute as unmuted', () => {
    expect(labels(threadMenuEntries(thread({ mutedUntil: 500 }), flags({ nowSec: 1000 }), ops()))).toContain('Mute thread…');
  });
});

describe('comment menu', () => {
  const co = () => ({ edit: vi.fn(), markUnread: vi.fn(), copyThreadLink: vi.fn(), copyLink: vi.fn(), copyText: vi.fn(), quote: vi.fn(), remove: vi.fn() });

  it('gives the author edit and delete', () => {
    expect(labels(commentMenuEntries({ mine: true, admin: false }, co()))).toEqual(['Quote reply', 'Edit comment', 'Copy link to comment', 'Copy text', 'Mark unread', 'Delete comment…']);
  });

  it('gives other people no edit and no delete, and an admin delete only', () => {
    expect(labels(commentMenuEntries({ mine: false, admin: false }, co()))).toEqual(['Quote reply', 'Copy link to comment', 'Copy text', 'Mark unread']);
    expect(labels(commentMenuEntries({ mine: false, admin: true }, co()))).toEqual(['Quote reply', 'Copy link to comment', 'Copy text', 'Mark unread', 'Delete comment…']);
  });

  it('each action calls its handler; delete is not red, as in Twist', () => {
    const o = co();
    const menu = commentMenuEntries({ mine: true, admin: false }, o);
    for (const [label, fn] of [['Quote reply', o.quote], ['Edit comment', o.edit], ['Mark unread', o.markUnread], ['Copy link to comment', o.copyLink], ['Copy text', o.copyText], ['Delete comment…', o.remove]] as const) {
      find(menu, label).onSelect();
      expect(fn).toHaveBeenCalledOnce();
    }
    expect(find(menu, 'Delete comment…').destructive).toBeFalsy();
  });

  it('the first-post menu offers edit only to the author', () => {
    const o = { edit: vi.fn(), markUnread: vi.fn(), copyThreadLink: vi.fn(), copyText: vi.fn(), quote: vi.fn() };
    expect(labels(threadPostMenuEntries({ author: true }, o))).toEqual(['Quote reply', 'Edit thread', 'Mark unread', 'Copy link to thread', 'Copy text']);
    expect(labels(threadPostMenuEntries({ author: false }, o))).toEqual(['Quote reply', 'Mark unread', 'Copy link to thread', 'Copy text']);
  });

  it('offers Remove link preview to the author and admins only, and only when the post shows one', () => {
    const removePreview = vi.fn();
    const base = { edit: vi.fn(), markUnread: vi.fn(), copyThreadLink: vi.fn(), copyLink: vi.fn(), copyText: vi.fn(), quote: vi.fn(), remove: vi.fn(), removePreview };
    const has = (e: MenuEntry[]) => labels(e).includes('Remove link preview');
    expect(has(commentMenuEntries({ mine: true, admin: false, preview: true }, base))).toBe(true);
    expect(has(commentMenuEntries({ mine: false, admin: true, preview: true }, base))).toBe(true);
    expect(has(commentMenuEntries({ mine: false, admin: false, preview: true }, base))).toBe(false);
    expect(has(commentMenuEntries({ mine: true, admin: false, preview: false }, base))).toBe(false);
    expect(has(threadPostMenuEntries({ author: true, preview: true }, base))).toBe(true);
    expect(has(threadPostMenuEntries({ author: false, admin: true, preview: true }, base))).toBe(true);
    expect(has(threadPostMenuEntries({ author: false, preview: true }, base))).toBe(false);
    // Before the delete separator, so delete stays last.
    const mine = labels(commentMenuEntries({ mine: true, admin: false, preview: true }, base));
    expect(mine.indexOf('Remove link preview')).toBe(mine.length - 2);
    find(commentMenuEntries({ mine: true, admin: false, preview: true }, base), 'Remove link preview').onSelect();
    expect(removePreview).toHaveBeenCalledOnce();
  });
});

describe('Create follow-up…', () => {
  it('comes right after Mark unread in the comment, first-post and message menus, with Shift+F', () => {
    const followUp = vi.fn();
    const co = { edit: vi.fn(), markUnread: vi.fn(), copyThreadLink: vi.fn(), copyLink: vi.fn(), copyText: vi.fn(), quote: vi.fn(), remove: vi.fn(), followUp };
    expect(labels(commentMenuEntries({ mine: false, admin: false }, co))).toEqual(['Quote reply', 'Copy link to comment', 'Copy text', 'Mark unread', 'Create follow-up…']);
    expect(labels(threadPostMenuEntries({ author: true }, co))).toEqual(['Quote reply', 'Edit thread', 'Mark unread', 'Create follow-up…', 'Copy link to thread', 'Copy text']);
    const entry = find(commentMenuEntries({ mine: true, admin: false }, co), 'Create follow-up…');
    expect(entry.id).toBe('followUp');
    expect(entry.shortcut).toBe(hotkeyCaps('commentFollowUp'));
    expect(hotkeyCaps('commentFollowUp')).toBeTruthy();
    entry.onSelect();
    expect(followUp).toHaveBeenCalledOnce();
  });

  it("isn't offered on a post that hasn't been sent", () => {
    const co = { edit: vi.fn(), markUnread: vi.fn(), copyThreadLink: vi.fn(), copyLink: vi.fn(), copyText: vi.fn(), quote: vi.fn(), remove: vi.fn() };
    expect(labels(commentMenuEntries({ mine: true, admin: false }, co))).not.toContain('Create follow-up…');
  });
});

describe('Suggest follow-ups', () => {
  const co = (over: object = {}) => ({ edit: vi.fn(), markUnread: vi.fn(), copyThreadLink: vi.fn(), copyLink: vi.fn(), copyText: vi.fn(), quote: vi.fn(), remove: vi.fn(), followUp: vi.fn(), ...over });

  it('sits directly below Create follow-up… in the comment and first-post menus, only with the flag', () => {
    const suggestFollowUps = vi.fn();
    expect(labels(commentMenuEntries({ mine: false, admin: false }, co({ suggestFollowUps })))).toEqual(['Quote reply', 'Copy link to comment', 'Copy text', 'Mark unread', 'Create follow-up…', 'Suggest follow-ups']);
    expect(labels(threadPostMenuEntries({ author: false }, co({ suggestFollowUps })))).toEqual(['Quote reply', 'Mark unread', 'Create follow-up…', 'Suggest follow-ups', 'Copy link to thread', 'Copy text']);
    const entry = find(commentMenuEntries({ mine: true, admin: false }, co({ suggestFollowUps })), 'Suggest follow-ups');
    expect(entry.id).toBe('suggestFollowUps');
    expect(entry.icon).toBe('sparkle');
    expect(entry.shortcut).toBeUndefined();
    entry.onSelect();
    expect(suggestFollowUps).toHaveBeenCalledOnce();
    // Without the flag (no AI, a guest, an archived channel) the item isn't there at all.
    expect(labels(commentMenuEntries({ mine: false, admin: false }, co()))).not.toContain('Suggest follow-ups');
    expect(labels(threadPostMenuEntries({ author: false }, co()))).not.toContain('Suggest follow-ups');
  });

  it('is in the thread menu after Copy link to thread', () => {
    const l = labels(threadMenuEntries(thread(), flags(), { ...ops(), suggestFollowUps: vi.fn() }));
    expect(l[l.indexOf('Copy link to thread') + 1]).toBe('Suggest follow-ups');
    expect(labels(threadMenuEntries(thread(), flags(), ops()))).not.toContain('Suggest follow-ups');
  });
});

describe('move targets', () => {
  const ch = (id: number, name: string, over: object = {}) => ({ id, workspaceId: 1, name, public: true, archived: false, createdAt: 1, ...over });
  it('excludes the current channel, archived channels and channels the user has not joined, sorted by name', () => {
    const channels = { 1: ch(1, 'B'), 2: ch(2, 'A'), 3: ch(3, 'Old', { archived: true }), 4: ch(4, 'Away', { isMember: false }), 5: ch(5, 'C') };
    expect(movableChannels(channels, 1).map((c) => c.name)).toEqual(['A', 'C']);
  });
});

describe('Remind me and Save in the post menus (entry 22)', () => {
  const co = () => ({ edit: vi.fn(), markUnread: vi.fn(), copyThreadLink: vi.fn(), copyLink: vi.fn(), copyText: vi.fn(), quote: vi.fn(), remove: vi.fn(), save: vi.fn(), remind: vi.fn() });

  it('a comment offers Save comment after Copy text and Remind me after Mark unread', () => {
    expect(labels(commentMenuEntries({ mine: false, admin: false }, co())))
      .toEqual(['Quote reply', 'Copy link to comment', 'Copy text', 'Save comment', 'Mark unread', 'Remind me…']);
    expect(labels(commentMenuEntries({ mine: false, admin: false, saved: true }, co()))).toContain('Remove from Saved');
    const o = co();
    const menu = commentMenuEntries({ mine: false, admin: false }, o);
    find(menu, 'Remind me…').onSelect();
    find(menu, 'Save comment').onSelect();
    expect(o.remind).toHaveBeenCalledOnce();
    expect(o.save).toHaveBeenCalledOnce();
    expect(items(menu).find((x) => x.label === 'Remind me…')!.id).toBe('remind');
  });

  it('the first post offers Remind me after Mark unread', () => {
    const o = { edit: vi.fn(), markUnread: vi.fn(), copyThreadLink: vi.fn(), copyText: vi.fn(), quote: vi.fn(), remind: vi.fn() };
    expect(labels(threadPostMenuEntries({ author: false }, o))).toEqual(['Quote reply', 'Mark unread', 'Remind me…', 'Copy link to thread', 'Copy text']);
  });

  it('the thread menu offers Remind me about this thread right after Save, with Shift+S', () => {
    const o = { ...ops(), remind: vi.fn() };
    const l = labels(threadMenuEntries(thread(), flags(), o));
    expect(l.slice(l.indexOf('Save thread'), l.indexOf('Save thread') + 2)).toEqual(['Save thread', 'Remind me about this thread…']);
    const entry = find(threadMenuEntries(thread(), flags(), o), 'Remind me about this thread…');
    expect(entry.shortcut).toBe(hotkeyCaps('remindMe'));
    expect(entry.shortcut).toMatch(/S$/);
    entry.onSelect();
    expect(o.remind).toHaveBeenCalledOnce();
  });
});

describe('Thread details in the thread menu', () => {
  it('leads the group that holds Copy link to thread, with the i shortcut, in the thread view only', () => {
    const details = vi.fn();
    const menu = threadMenuEntries(thread(), { ...flags(), pin: true }, { ...ops(), details });
    const seps = menu.map((e, i) => ('separator' in e ? i : -1)).filter((i) => i >= 0);
    const at = menu.findIndex((e) => 'label' in e && e.label === 'Thread details');
    expect(at).toBe(seps[0] + 1);
    expect(menu[at + 1]).toMatchObject({ label: 'Copy link to thread' });
    const entry = find(menu, 'Thread details');
    expect(entry.shortcut).toBe(hotkeyCaps('threadDetails'));
    entry.onSelect();
    expect(details).toHaveBeenCalledOnce();
    expect(labels(threadMenuEntries(thread(), { ...flags(), markDone: true }, ops()))).not.toContain('Thread details');
  });
});
