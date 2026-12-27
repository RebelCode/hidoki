import { describe, expect, it } from 'vitest';
import { avatarActions, avatarFileError } from './avatarActions.ts';

describe('avatarFileError', () => {
  it('takes the image types the server takes, up to 5 MB', () => {
    for (const type of ['image/png', 'image/jpeg', 'image/gif', 'image/webp']) expect(avatarFileError({ type, size: 5 * 1024 * 1024 }), type).toBeNull();
    expect(avatarFileError({ type: 'image/svg+xml', size: 10 })).toBe('Pick a PNG, JPEG, GIF or WebP image.');
    expect(avatarFileError({ type: 'image/png', size: 5 * 1024 * 1024 + 1 })).toBe('That image is over 5 MB. Pick a smaller one.');
  });
});

describe('avatarActions', () => {
  it('offers Upload photo and nothing to remove when there is no photo', () => {
    expect(avatarActions({})).toEqual({ uploadLabel: 'Upload photo', canRemove: false });
    expect(avatarActions({ avatarUrl: null })).toEqual({ uploadLabel: 'Upload photo', canRemove: false });
  });

  it('offers Change photo and Remove photo once there is one', () => {
    expect(avatarActions({ avatarUrl: '/api/v1/files/x' })).toEqual({ uploadLabel: 'Change photo', canRemove: true });
  });
});
