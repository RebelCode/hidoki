import { describe, expect, it } from 'vitest';
import { CHANNEL_EMPTY, EMPTY_CHANNEL_LABEL, emptyChannelActions, SAVED_EMPTY } from './emptyStates.ts';

describe('empty states', () => {
  it('Saved empty state points back to the inbox in Twist words', () => {
    expect(SAVED_EMPTY).toEqual({ title: 'Nothing saved', description: 'Save threads, comments and messages to come back to them. Add a due date or a reminder to plan when.', action: 'Go to inbox' });
  });

  it('an empty channel says each discussion gets a thread', () => {
    expect(CHANNEL_EMPTY.title).toBe('One thread for each discussion');
  });

  it('offers compose, invite and add members in that order', () => {
    const a = emptyChannelActions({ canPost: true, canInvite: true, canEdit: true, isPublic: false });
    expect(a).toEqual(['compose', 'invite', 'addMembers']);
    expect(a.map((x) => EMPTY_CHANNEL_LABEL[x])).toEqual(['Compose a thread', 'Invite more people', 'Add channel members']);
  });

  it('leaves add members to private channels you can edit', () => {
    expect(emptyChannelActions({ canPost: true, canInvite: true, canEdit: true, isPublic: true })).toEqual(['compose', 'invite']);
    expect(emptyChannelActions({ canPost: true, canInvite: true, canEdit: false, isPublic: false })).toEqual(['compose', 'invite']);
  });

  it('offers nothing to a guest who cannot post', () => {
    expect(emptyChannelActions({ canPost: false, canInvite: false, canEdit: false, isPublic: true })).toEqual([]);
  });
});
