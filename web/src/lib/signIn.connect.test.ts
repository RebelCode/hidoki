import { describe, expect, it } from 'vitest';
import { signInErrorText } from './signIn.ts';

describe('signInErrorText', () => {
  it('sends someone whose account has a password to connect the login from Settings', () => {
    expect(signInErrorText('google', 'connect_required')).toBe("There's already an account with this email. Log in with your email and password, then connect Google under Settings > Password.");
    expect(signInErrorText('apple', 'connect_required')).toContain('connect Apple');
  });
});
