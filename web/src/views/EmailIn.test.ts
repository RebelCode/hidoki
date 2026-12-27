import { describe, expect, it, vi } from 'vitest';
import type { Conversation } from '../api/types.ts';
import { conversationMenuEntries } from './ConversationDialogs.tsx';
import { emailInText } from './EmailInDialog.tsx';
import { threadMenuEntries } from './ThreadDialogs.tsx';

const labels = (items: unknown[]) => (items as { label?: string }[]).map((i) => i.label).filter(Boolean);
const ops = () => ({ edit: vi.fn(), dialog: vi.fn(), save: vi.fn(), unmute: vi.fn(), done: vi.fn(), read: vi.fn(), pin: vi.fn(), copyLink: vi.fn() });
const thread = { pinned: false, closed: false };
const flags = { author: false, admin: false, unread: false, nowSec: 0 };

describe('email-in menu items', () => {
  it('shows Email to thread only when the server has email-in, and opens the email dialog', () => {
    expect(labels(threadMenuEntries(thread, flags, ops()))).not.toContain('Email to thread…');
    const o = ops();
    const items = threadMenuEntries(thread, { ...flags, emailIn: true }, o);
    expect(labels(items)).toContain(emailInText.menuThread);
    (items.find((i) => (i as { label?: string }).label === emailInText.menuThread) as { onSelect(): void }).onSelect();
    expect(o.dialog).toHaveBeenCalledWith('email');
  });

  it('adds Email to message only when given the action', () => {
    const conv = { id: 1, workspaceId: 1, title: null, userIds: [1, 2], lastReadObjIndex: 0, lastObjIndex: 0 } as unknown as Conversation;
    const base = { editTitle: vi.fn(), mute: vi.fn(), people: vi.fn() };
    expect(labels(conversationMenuEntries(conv, 1, 'header', base))).not.toContain(emailInText.menuMessage);
    const emailIn = vi.fn();
    const items = conversationMenuEntries(conv, 1, 'header', { ...base, emailIn });
    (items.find((i) => (i as { label?: string }).label === 'Email to message…') as { onSelect(): void }).onSelect();
    expect(emailIn).toHaveBeenCalledOnce();
  });
});
