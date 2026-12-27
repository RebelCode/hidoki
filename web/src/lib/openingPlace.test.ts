import { describe, expect, it } from 'vitest';
import { openingPlace } from './unread.ts';

describe('openingPlace', () => {
  it('opens a fully read thread at the latest comment', () => {
    expect(openingPlace({ hash: false, firstUnread: null, spot: false })).toBe('bottom');
  });
  it('opens at the first unread comment', () => {
    expect(openingPlace({ hash: false, firstUnread: 12, spot: true })).toBe('unread');
  });
  it('returns to where the reader left a read thread', () => {
    expect(openingPlace({ hash: false, firstUnread: null, spot: true })).toBe('spot');
  });
  it('opens a thread nobody has read at the top', () => {
    expect(openingPlace({ hash: false, firstUnread: 0, spot: false })).toBe('top');
  });
  it('a link to a comment wins', () => {
    expect(openingPlace({ hash: true, firstUnread: null, spot: false })).toBe('hash');
  });
});
