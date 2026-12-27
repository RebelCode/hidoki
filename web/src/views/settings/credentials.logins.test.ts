import { describe, expect, it } from 'vitest';
import { passwordResetLead } from './credentials.ts';

describe('passwordResetLead', () => {
  it('says the reset disconnected Google and Apple logins', () => {
    expect(passwordResetLead({ ok: true, loginsDisconnected: 1 })).toContain('Google and Apple logins were disconnected');
    expect(passwordResetLead({ ok: true })).not.toContain('logins');
  });
});
