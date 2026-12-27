import { describe, expect, it } from 'vitest';
import { brokenBackPath, brokenText } from './brokenLinks.ts';

describe('broken link text', () => {
  it('matches Twist for a thread', () => {
    expect(brokenText('thread')).toEqual({ title: 'Hmm, that thread couldn’t be found', description: 'It might have been deleted, or the link is broken.', action: 'Back to inbox' });
  });

  it('matches Twist for a channel', () => {
    expect(brokenText('channel').title).toBe('Hmm, that channel couldn’t be found');
  });

  it('goes back to the workspace inbox', () => {
    expect(brokenBackPath(7)).toBe('/w/7/inbox');
  });
});
