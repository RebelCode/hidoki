import { describe, expect, it } from 'vitest';
import { applicable } from './useHotkeys.ts';
import { isTypingTarget } from '../ui/nav.ts';

const none = { thread: false, conversation: false, listNav: false, post: false };

describe('which hotkeys apply where', () => {
  it('limits thread actions to an open thread', () => {
    for (const id of ['replyReopen', 'toggleSave', 'toggleRead', 'toggleMute', 'close', 'move', 'togglePin', 'done', 'notDone', 'doneNext'] as const) {
      expect(applicable(id, none)).toBe(false);
      expect(applicable(id, { ...none, thread: true })).toBe(true);
      expect(applicable(id, { ...none, conversation: true })).toBe(false);
    }
  });

  it('limits DM actions to an open conversation, so r never means both', () => {
    for (const id of ['dmReply', 'dmToggleRead', 'dmToggleMute'] as const) {
      expect(applicable(id, { ...none, thread: true })).toBe(false);
      expect(applicable(id, { ...none, conversation: true })).toBe(true);
    }
  });

  it('needs a focused comment before comment actions fire', () => {
    for (const id of ['commentUnread', 'commentReact', 'commentEdit', 'commentDelete', 'commentCopyText', 'commentQuote', 'copyMarkdown'] as const) {
      expect(applicable(id, { ...none, thread: true })).toBe(false);
      expect(applicable(id, { ...none, thread: true, post: true })).toBe(true);
    }
  });

  it('moves between threads only when a list is on screen', () => {
    expect(applicable('nextThread', none)).toBe(false);
    expect(applicable('nextThread', { ...none, listNav: true })).toBe(true);
    expect(applicable('nextComment', none)).toBe(false);
    expect(applicable('nextComment', { ...none, conversation: true })).toBe(true);
  });

  it('keeps navigation and the overview available everywhere', () => {
    for (const id of ['inbox', 'search', 'overview', 'undo', 'compose', 'channelBrowser', 'toggleSidebar'] as const) expect(applicable(id, none)).toBe(true);
  });

  it('only goes back from a thread or conversation', () => {
    expect(applicable('back', none)).toBe(false);
    expect(applicable('back', { ...none, thread: true })).toBe(true);
  });
});

describe('thread details key', () => {
  it('works only with a thread open', () => {
    expect(applicable('threadDetails', none)).toBe(false);
    expect(applicable('threadDetails', { ...none, conversation: true })).toBe(false);
    expect(applicable('threadDetails', { ...none, thread: true })).toBe(true);
  });

  it('is ignored while typing in a text field', () => {
    class FakeElement { constructor(readonly tagName: string, readonly isContentEditable = false) {} }
    const saved = (globalThis as { HTMLElement?: unknown }).HTMLElement;
    (globalThis as { HTMLElement?: unknown }).HTMLElement = FakeElement;
    try {
      expect(isTypingTarget(new FakeElement('INPUT') as unknown as EventTarget)).toBe(true);
      expect(isTypingTarget(new FakeElement('TEXTAREA') as unknown as EventTarget)).toBe(true);
      expect(isTypingTarget(new FakeElement('DIV', true) as unknown as EventTarget)).toBe(true);
      expect(isTypingTarget(new FakeElement('BUTTON') as unknown as EventTarget)).toBe(false);
    } finally {
      (globalThis as { HTMLElement?: unknown }).HTMLElement = saved;
    }
  });
});
