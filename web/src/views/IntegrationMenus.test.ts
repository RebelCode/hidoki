import { describe, expect, it, vi } from 'vitest';
import type { MenuEntry, MenuItem } from '../ui/Menu.tsx';
import { commentMenuEntries, threadMenuEntries, type ThreadMenuOps } from './ThreadDialogs.tsx';
import { systemMessageText } from '../ui/SystemMessage.tsx';

const items = (e: MenuEntry[]) => e.filter((x): x is MenuItem => !('separator' in x));
const labels = (e: MenuEntry[]) => items(e).map((x) => x.label);
const thread = { starred: false, mutedUntil: null, done: false, pinned: false, closed: false };
const flags = { author: false, admin: false, unread: false, nowSec: 1000 };
const ops = (): ThreadMenuOps => ({ dialog: vi.fn(), save: vi.fn(), unmute: vi.fn(), done: vi.fn(), read: vi.fn(), pin: vi.fn(), copyLink: vi.fn() });
const co = () => ({ edit: vi.fn(), markUnread: vi.fn(), copyThreadLink: vi.fn(), copyLink: vi.fn(), copyText: vi.fn(), quote: vi.fn(), remove: vi.fn(), issue: vi.fn() });

describe('GitHub and Notion in the thread menus', () => {
  it('offers Create GitHub issue and Save to Notion after the link items, only when set up', () => {
    expect(labels(threadMenuEntries(thread, flags, ops()))).not.toContain('Create GitHub issue');
    expect(labels(threadMenuEntries(thread, flags, ops()))).not.toContain('Save to Notion');
    const o = ops();
    const menu = threadMenuEntries(thread, { ...flags, github: true, notion: true }, o);
    expect(labels(menu)).toEqual(['Save thread', 'Mute thread…', 'Mark unread', 'Copy link to thread', 'Create GitHub issue', 'Save to Notion', 'Move thread…', 'Close thread…']);
    items(menu).find((x) => x.label === 'Create GitHub issue')!.onSelect();
    items(menu).find((x) => x.label === 'Save to Notion')!.onSelect();
    expect(o.dialog).toHaveBeenNthCalledWith(1, 'github');
    expect(o.dialog).toHaveBeenNthCalledWith(2, 'notion');
  });

  it('offers Create GitHub issue on a comment when GitHub is connected', () => {
    expect(labels(commentMenuEntries({ mine: false, admin: false }, co()))).not.toContain('Create GitHub issue');
    const o = co();
    const menu = commentMenuEntries({ mine: false, admin: false, github: true }, o);
    expect(labels(menu)).toEqual(['Quote reply', 'Copy link to comment', 'Copy text', 'Mark unread', 'Create GitHub issue']);
    items(menu).at(-1)!.onSelect();
    expect(o.issue).toHaveBeenCalledOnce();
  });

  it('describes the thread lines in text, for snippets and notifications', () => {
    expect(systemMessageText({ type: 'GITHUB_ISSUE', initiatorName: 'Ada', repo: 'acme/web', number: 42 })).toBe('Ada created GitHub issue acme/web#42');
    expect(systemMessageText({ type: 'NOTION_SAVED', initiatorName: 'Ada' })).toBe('Ada saved notes on this thread to Notion');
  });
});
