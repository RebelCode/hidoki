import { describe, expect, it } from 'vitest';
import { systemMessageText } from './SystemMessage.tsx';

describe('systemMessageText', () => {
  it('uses the Twist strings', () => {
    expect(systemMessageText({ type: 'THREAD_CLOSED', initiator_name: 'Ada Admin' })).toBe('Ada Admin closed this thread.');
    expect(systemMessageText({ type: 'THREAD_MOVED', initiator_name: 'Ada', channel_name: 'Design' })).toBe('Ada moved this thread to #Design.');
    expect(systemMessageText({ type: 'CONVERSATION_USER_LEFT', initiator_name: 'Sam' })).toBe('Sam left the conversation.');
  });
  it('drops a channel the reader cannot see from pin, unpin and move rows', () => {
    expect(systemMessageText({ type: 'THREAD_PINNED', initiatorName: 'Ada', redacted: true })).toBe('Ada pinned this thread.');
    expect(systemMessageText({ type: 'THREAD_UNPINNED', initiatorName: 'Ada', redacted: true })).toBe('Ada unpinned this thread.');
    expect(systemMessageText({ type: 'THREAD_MOVED', initiatorName: 'Ada', redacted: true })).toBe('Ada moved this thread.');
    expect(systemMessageText({ type: 'THREAD_PINNED', initiatorName: 'Ada', channelName: 'Dev' })).toBe('Ada pinned this thread to #Dev.');
  });
  it('names nobody when a redacted row carries no author', () => {
    expect(systemMessageText({ type: 'REFERENCE', redacted: true })).toBe('Someone referenced this in another thread.');
    expect(systemMessageText({ type: 'THREAD_PINNED', redacted: true })).toBe('Someone pinned this thread.');
  });
  it('still says what happened when an erased row has only its type', () => {
    expect(systemMessageText({ type: 'THREAD_CLOSED', native: true })).toBe('Someone closed this thread.');
    for (const type of ['THREAD_REOPENED', 'THREAD_MOVED', 'THREAD_TITLE_UPDATED', 'THREAD_PINNED', 'THREAD_UNPINNED', 'TITLE_SET', 'TITLE_CHANGED', 'TITLE_REMOVED',
      'USER_ADDED', 'USER_REMOVED', 'USER_LEFT', 'USER_NOT_FOUND', 'REFERENCE', 'THREAD_REFERENCE', 'AGENT_DISPATCH_STOPPED', 'GITHUB_ISSUE', 'NOTION_SAVED', 'INTEGRATION_INSTALLED', 'GENERAL_THREAD_CREATED']) {
      expect(systemMessageText({ type, native: true }), type).toMatch(/^[^{}]*\w[^{}]*$/);
      expect(systemMessageText({ type, native: true }), type).not.toMatch(/undefined|null/);
    }
  });
  it('ignores mask rows and unknown types', () => {
    expect(systemMessageText({ type: 'USER_MASK', mask_type: 'integration' })).toBeNull();
    expect(systemMessageText(null)).toBeNull();
  });
});
