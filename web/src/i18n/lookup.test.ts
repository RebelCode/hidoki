import { afterEach, describe, expect, it, vi } from 'vitest';
import { getLocale, setLocale, t } from './index.ts';

// French loads at once and German only after a pause, so overlapping choices finish out of order.
// The French catalog has the gaps a translation can have: a bare string where English has plural
// forms, and empty strings.
vi.mock('./locales/fr.ts', () => ({
  default: {
    'members.count': 'Membres',
    'followers.count_one': '',
    'settings.language': '',
    'settings.languageAndTime': 'Langue et heure',
  },
}));
vi.mock('./locales/de.ts', async () => {
  await new Promise((r) => setTimeout(r, 30));
  return { default: { 'settings.languageAndTime': 'Sprache und Zeit' } };
});

afterEach(async () => {
  await setLocale('en');
});

describe('lookup', () => {
  it('uses English plural forms when a translation has only a bare or empty string', async () => {
    await setLocale('fr');
    expect(t('members.count', { count: 1 })).toBe('1 member');
    expect(t('members.count', { count: 2 })).toBe('2 members');
    expect(t('followers.count', { count: 1 })).toBe('1 follower');
    expect(t('settings.language')).toBe('Language');
    expect(t('settings.languageAndTime')).toBe('Langue et heure');
  });
});

describe('setLocale', () => {
  it('ends on the last language chosen, even when an earlier one loads later', async () => {
    const slow = setLocale('de');
    const fast = setLocale('fr');
    await Promise.all([slow, fast]);
    expect(getLocale()).toBe('fr');
    expect(t('settings.languageAndTime')).toBe('Langue et heure');
  });
});
