import { describe, expect, it } from 'vitest';
import { noConnection, offlineExplanation } from './offlineText.ts';

describe('offline text', () => {
  it('uses Twist wording for each surface', () => {
    expect(noConnection()).toBe('No connection');
    expect(offlineExplanation('comment')).toBe('You can post comments again once you’re back online.');
    expect(offlineExplanation('thread')).toBe('You can post threads again once you’re back online.');
    expect(offlineExplanation('message')).toBe('You can send messages again once you’re back online.');
    expect(offlineExplanation('search')).toBe('You can search again once you’re back online.');
  });
});
