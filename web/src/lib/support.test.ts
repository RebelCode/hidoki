import { afterEach, describe, expect, it } from 'vitest';
import { getSupportEmail, setSupportEmail } from './support.ts';

describe('support email', () => {
  afterEach(() => setSupportEmail(null));
  it('is empty until the server sends one', () => {
    expect(getSupportEmail()).toBeNull();
    setSupportEmail('help@example.org');
    expect(getSupportEmail()).toBe('help@example.org');
  });
  it('treats null and an empty string as unset', () => {
    setSupportEmail('help@example.org');
    setSupportEmail(null);
    expect(getSupportEmail()).toBeNull();
    setSupportEmail('');
    expect(getSupportEmail()).toBeNull();
  });
});
