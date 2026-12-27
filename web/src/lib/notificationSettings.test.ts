import { describe, expect, it } from 'vitest';
import { delayLabel, NOTIFICATION_TEXT, LEVEL_LABEL, LEVELS, MOBILE_DELAYS } from './notificationSettings.ts';

describe('notification settings text', () => {
  it('words delays as Twist does', () => {
    expect(delayLabel(0)).toBe('Immediately');
    expect(delayLabel(1)).toBe('After 1 minute');
    expect(delayLabel(15)).toBe('After 15 minutes');
    expect(MOBILE_DELAYS.map(delayLabel).slice(0, 3)).toEqual(['Immediately', 'After 1 minute', 'After 5 minutes']);
  });

  it('describes the email digest with the address it goes to', () => {
    expect(NOTIFICATION_TEXT.emailHint('ada@example.com')).toBe('Sent to ada@example.com as one email an hour.');
  });

  it('labels every level, in the order Twist lists them', () => {
    expect(LEVELS).toEqual(['all', 'threads', 'messages', 'privateMessagesAndDirectMentions', 'directMentions', 'privateMessages', 'none']);
    expect(LEVEL_LABEL.privateMessagesAndDirectMentions).toBe('Mentions and 1-on-1 messages only');
  });
});
