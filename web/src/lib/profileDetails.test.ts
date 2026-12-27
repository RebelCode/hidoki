import { describe, expect, it } from 'vitest';
import { profileDetails } from './profileDetails.ts';

const bo = { id: 2, email: 'bo@example.com', about: '  Runs the docs.  ', contact: 'Phone +356 7900 0000\n\n  Mastodon @bo ', displayEmail: false };

describe('profileDetails', () => {
  it('trims About and splits Contact into non-empty lines', () => {
    const d = profileDetails(bo, 1);
    expect(d.about).toBe('Runs the docs.');
    expect(d.contact).toEqual(['Phone +356 7900 0000', 'Mastodon @bo']);
  });

  it('hides the email from others until Display email is on, and always shows your own', () => {
    expect(profileDetails(bo, 1).email).toBeNull();
    expect(profileDetails({ ...bo, displayEmail: true }, 1).email).toBe('bo@example.com');
    expect(profileDetails(bo, 2).email).toBe('bo@example.com');
  });

  it('never shows an import placeholder address', () => {
    expect(profileDetails({ ...bo, email: 'user-4@import.invalid', displayEmail: true }, 1).email).toBeNull();
  });

  it('copes with a person the server sent without the new fields', () => {
    expect(profileDetails({ id: 3, email: 'x@example.com' }, 1)).toEqual({ about: '', contact: [], email: null });
  });
});
