import { describe, expect, it } from 'vitest';
import { FORGOT_PASSWORD_PATH, opensForgotPassword } from './signIn.ts';

describe('opensForgotPassword', () => {
  it('opens the reset form from the direct address', () => {
    const search = FORGOT_PASSWORD_PATH.slice(FORGOT_PASSWORD_PATH.indexOf('?'));
    expect(FORGOT_PASSWORD_PATH.startsWith('/login?')).toBe(true);
    expect(opensForgotPassword(search, null)).toBe(true);
  });
  it('still opens it when another page asks through navigation state', () => {
    expect(opensForgotPassword('', { forgot: true, email: 'a@example.com' })).toBe(true);
  });
  it('leaves plain /login on the sign-in form', () => {
    expect(opensForgotPassword('', null)).toBe(false);
    expect(opensForgotPassword('?next=%2Fw%2F1', { email: 'a@example.com' })).toBe(false);
    expect(opensForgotPassword('', undefined)).toBe(false);
  });
});
