import { describe, expect, it } from 'vitest';
import { isNewVersion, swVersion, UPDATE_TEXT } from './updateCheck.ts';

describe('swVersion', () => {
  it('reads the build hash out of the generated service worker', () => {
    expect(swVersion("const PRECACHE = [];\nconst CACHE = 'shell-' + \"3f9c1a2b7d10\";\n")).toBe('3f9c1a2b7d10');
  });

  it('returns null when the file is not a service worker', () => {
    expect(swVersion('<!doctype html>')).toBeNull();
    expect(swVersion('')).toBeNull();
  });
});

describe('isNewVersion', () => {
  it('announces only when both versions are known and differ', () => {
    expect(isNewVersion('a', 'b')).toBe(true);
    expect(isNewVersion('a', 'a')).toBe(false);
    expect(isNewVersion(null, 'b')).toBe(false);
    expect(isNewVersion('a', null)).toBe(false);
  });
});

describe('banner text', () => {
  it('uses Twist wording', () => {
    expect(UPDATE_TEXT).toEqual({ title: 'New version available', action: 'Refresh' });
  });
});
