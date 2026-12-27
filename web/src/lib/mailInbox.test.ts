import { describe, expect, it } from 'vitest';
import { CONFIRMATION_TEXT, inboxLink } from './mailInbox.ts';

describe('inboxLink', () => {
  it('opens known webmail providers, whatever the case', () => {
    expect(inboxLink('sam@Gmail.com')).toBe('https://mail.google.com/mail/');
    expect(inboxLink(' sam@proton.me ')).toBe('https://mail.proton.me/');
  });

  it('opens the mail app for any other domain or a malformed address', () => {
    expect(inboxLink('sam@acme.example')).toBe('mailto:');
    expect(inboxLink('nonsense')).toBe('mailto:');
  });

  it('uses Twist wording for the buttons', () => {
    expect(CONFIRMATION_TEXT.resend).toBe('Resend email');
    expect(CONFIRMATION_TEXT.open).toBe('Open email inbox');
  });
});
