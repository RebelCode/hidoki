import { afterEach, describe, expect, it, vi } from 'vitest';
import { commentMenuEntries, threadPostMenuEntries } from '../views/ThreadDialogs.tsx';
import { messageMenuEntries } from '../views/ConversationView.tsx';
import type { Message } from '../api/types.ts';
import type { MenuEntry, MenuItem } from '../ui/Menu.tsx';
import { openReport, setReportOpener } from './safety.ts';

const labels = (e: MenuEntry[]) => e.filter((x): x is MenuItem => 'label' in x).map((x) => x.label);
const noop = () => undefined;
const commentOps = { edit: noop, markUnread: noop, copyThreadLink: noop, copyLink: noop, copyText: noop, quote: noop, remove: noop };

describe('report and block in menus', () => {
  it('offers them on other people\'s comments only', () => {
    const ops = { ...commentOps, report: noop, block: noop };
    expect(labels(commentMenuEntries({ mine: false, admin: false }, ops))).toEqual(expect.arrayContaining(['Report', 'Block']));
    expect(labels(commentMenuEntries({ mine: false, admin: false, blocked: true }, ops))).toContain('Unblock');
    expect(labels(commentMenuEntries({ mine: true, admin: false }, ops))).not.toContain('Report');
    expect(labels(commentMenuEntries({ mine: false, admin: false }, commentOps))).not.toContain('Report');
  });

  it('offers them on other people\'s thread posts and messages', () => {
    const ops = { edit: noop, markUnread: noop, copyThreadLink: noop, copyText: noop, quote: noop, report: noop, block: noop };
    expect(labels(threadPostMenuEntries({ author: false }, ops))).toEqual(expect.arrayContaining(['Report', 'Block']));
    expect(labels(threadPostMenuEntries({ author: true }, ops))).not.toContain('Report');
    const m = { id: 1, conversationId: 1, content: 'x' } as Message;
    const a = { edit: noop, remove: noop, markUnread: noop, quote: noop, report: noop, block: noop };
    expect(labels(messageMenuEntries(m, false, a))).toEqual(expect.arrayContaining(['Report', 'Block']));
    expect(labels(messageMenuEntries(m, true, a))).not.toContain('Report');
  });
});

describe('report bus', () => {
  afterEach(() => setReportOpener(null));
  it('hands the target to the dialog', () => {
    const open = vi.fn();
    setReportOpener(open);
    openReport({ targetType: 'user', targetId: 7 });
    expect(open).toHaveBeenCalledWith({ targetType: 'user', targetId: 7 });
  });
});
