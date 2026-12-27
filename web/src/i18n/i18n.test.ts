import { afterEach, describe, expect, it, vi } from 'vitest';
import { browserLocale, formatDate, formatNumber, getLocale, intlLocale, matchLocale, setLocale, startingLocale, t } from './index.ts';

// Test-only catalogs stand in for German and Polish, so these tests check the lookup rules and
// keep passing whatever the real translations say.
vi.mock('./locales/de.ts', () => ({
  default: {
    'settings.language': 'Sprache',
    'settings.languageAndTime': 'Sprache und Zeit',
    'members.count_one': '{count} Mitglied',
    'members.count_other': '{count} Mitglieder',
  },
}));
vi.mock('./locales/pl.ts', () => ({
  default: {
    'members.count_one': '{count} członek',
    'members.count_few': '{count} członków (few)',
    'members.count_other': '{count} członka',
  },
}));

afterEach(async () => {
  await setLocale('en');
});

describe('t', () => {
  it('returns the English text and fills placeholders', () => {
    expect(t('settings.language')).toBe('Language');
    expect(t('auth.setUp', { name: 'Hidoki' })).toBe('Set up Hidoki');
  });

  it('picks plural forms with Intl.PluralRules', () => {
    expect(t('members.count', { count: 1 })).toBe('1 member');
    expect(t('members.count', { count: 3 })).toBe('3 members');
    expect(t('members.count', { count: 0 })).toBe('0 members');
  });

  it('formats number parameters for the chosen language', async () => {
    expect(t('members.count', { count: 1234 })).toBe('1,234 members');
    await setLocale('de');
    expect(t('members.count', { count: 1234 })).toBe('1.234 Mitglieder');
    expect(t('followers.count', { count: 1234 })).toBe('1.234 followers');
  });

  it('picks the CLDR form a language uses, and its _other when that form is missing', async () => {
    await setLocale('pl');
    expect(t('members.count', { count: 1 })).toBe('1 członek');
    expect(t('members.count', { count: 3 })).toBe('3 członków (few)');
    expect(t('members.count', { count: 5 })).toBe('5 członka');
  });

  it('leaves an unknown placeholder visible rather than printing undefined', () => {
    expect(t('auth.setUp')).toBe('Set up {name}');
  });
});

describe('locales', () => {
  it('lazy-loads a catalog and uses it', async () => {
    expect(t('settings.language')).toBe('Language');
    await setLocale('de');
    expect(getLocale()).toBe('de');
    expect(t('settings.language')).toBe('Sprache');
    expect(t('settings.languageAndTime')).toBe('Sprache und Zeit');
  });

  it('falls back to English for each missing key', async () => {
    await setLocale('de');
    expect(t('settings.language')).toBe('Sprache');
    expect(t('settings.account.timeFormat')).toBe('Time format');
    await setLocale('pl');
    expect(t('settings.language')).toBe('Language');
  });

  it('maps browser tags to offered languages', () => {
    expect(matchLocale('de-AT')).toBe('de');
    expect(matchLocale('pt-PT')).toBe('pt-PT');
    expect(matchLocale('pt')).toBe('pt-PT');
    expect(matchLocale('pt-AO')).toBe('pt-PT');
    expect(matchLocale('PT_br')).toBe('pt-BR');
    expect(matchLocale('pt-BR-u-nu-latn')).toBe('pt-BR');
    expect(matchLocale('pt_BR_u_nu_latn')).toBe('pt-BR');
    expect(matchLocale('pt-Latn-BR')).toBe('pt-BR');
    expect(matchLocale('pt-PT-x-private')).toBe('pt-PT');
    expect(matchLocale('de-Latn-CH-u-co-phonebk')).toBe('de');
    expect(matchLocale('ja-JP-u-ca-japanese')).toBe('ja');
    expect(browserLocale(['pt-BR-u-fw-mon', 'pt-PT'])).toBe('pt-BR');
    expect(matchLocale('ja')).toBe('ja');
    expect(matchLocale('sv-SE')).toBeNull();
    expect(matchLocale('')).toBeNull();
    expect(browserLocale(['sv', 'fr-CA', 'en'])).toBe('fr');
    expect(browserLocale(['sv'])).toBeNull();
    expect(startingLocale()).toBeTruthy();
  });
});

describe('Intl helpers', () => {
  it('follow the chosen language', async () => {
    const day = Date.UTC(2026, 10, 29, 12);
    expect(formatDate(day, { dateStyle: 'long', timeZone: 'UTC' })).toBe('November 29, 2026');
    expect(formatNumber(1234.5)).toBe('1,234.5');
    await setLocale('de');
    expect(intlLocale()).toBe('de');
    expect(formatDate(day, { dateStyle: 'long', timeZone: 'UTC' })).toBe('29. November 2026');
    expect(formatNumber(1234.5)).toBe('1.234,5');
  });
});
