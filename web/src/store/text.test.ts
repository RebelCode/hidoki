import { describe, expect, it } from 'vitest';
import { isMuted, MUTE_INDEFINITELY, muteUntil, typingLine, undoText } from './text.ts';

describe('undo text', () => {
  it('uses the Twist wording for threads and conversations', () => {
    expect(undoText.save(true)).toBe('Thread saved');
    expect(undoText.save(false)).toBe('Thread unsaved');
    expect(undoText.read('thread', true)).toBe('Thread marked read');
    expect(undoText.read('conversation', false)).toBe('Message marked unread');
    expect(undoText.unmute('thread')).toBe('Thread unmuted');
    expect(undoText.done(false)).toBe('Thread marked not done');
  });

  it('describes mute lengths', () => {
    const now = 1_000_000;
    expect(undoText.mute('thread', muteUntil('30min', now), now)).toBe('Thread muted for 30 minutes');
    expect(undoText.mute('thread', muteUntil({ hours: 1 }, now), now)).toBe('Thread muted for 1 hour');
    expect(undoText.mute('conversation', muteUntil({ hours: 8 }, now), now)).toBe('Message muted for 8 hours');
    expect(undoText.mute('thread', muteUntil('indefinitely', now), now)).toBe('Thread muted indefinitely');
  });

  it('knows when a mute has lapsed', () => {
    expect(isMuted(MUTE_INDEFINITELY, 5)).toBe(true);
    expect(isMuted(4, 5)).toBe(false);
    expect(isMuted(null, 5)).toBe(false);
  });
});

describe('typing line', () => {
  it('names one or two people and counts the rest', () => {
    expect(typingLine([])).toBe('');
    expect(typingLine(['Ada'])).toBe('Ada is typing');
    expect(typingLine(['Ada', 'Bo'])).toBe('Ada and Bo are typing');
    expect(typingLine(['Ada', 'Bo', 'Cy'])).toBe('3 people are typing');
  });
});
