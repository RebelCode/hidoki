import { describe, expect, it } from 'vitest';
import { shortForm } from './names.ts';

describe('shortForm', () => {
  it('keeps the first name and the initial of the last', () => {
    expect(shortForm('Maren Quill')).toBe('Maren Q.');
    expect(shortForm('Ana de la Cruz')).toBe('Ana C.');
  });
  it('leaves a single name alone', () => {
    expect(shortForm(' Priya ')).toBe('Priya');
  });
});
