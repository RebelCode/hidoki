import { describe, expect, it } from 'vitest';
import { parseEmails } from './inviteEmails.ts';

describe('parseEmails', () => {
  it('splits on commas, spaces, semicolons and new lines', () => {
    expect(parseEmails('a@example.com, b@example.com;c@example.com\nd@example.com e@example.com').emails)
      .toEqual(['a@example.com', 'b@example.com', 'c@example.com', 'd@example.com', 'e@example.com']);
  });

  it('counts a repeated address once, ignoring case', () => {
    expect(parseEmails('A@example.com, a@example.com').emails).toEqual(['A@example.com']);
  });

  it('sets aside what is not an address, so the rest can still go out', () => {
    expect(parseEmails('a@example.com, nope, b@, @c.com')).toEqual({ emails: ['a@example.com'], invalid: ['nope', 'b@', '@c.com'] });
  });

  it('is empty for an empty box', () => {
    expect(parseEmails('  ,, ')).toEqual({ emails: [], invalid: [] });
  });
});
