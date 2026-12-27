import { describe, expect, it } from 'vitest';
import { passwordToggle } from './passwordField.ts';

describe('passwordToggle', () => {
  it('masks by default and offers to show', () => {
    expect(passwordToggle(false)).toEqual({ type: 'password', label: 'Show password' });
  });

  it('reveals the text and offers to hide', () => {
    expect(passwordToggle(true)).toEqual({ type: 'text', label: 'Hide password' });
  });
});
