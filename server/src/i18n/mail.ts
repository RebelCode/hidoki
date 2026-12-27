import { BRAND } from '../brand.ts';
import { one, type DB } from '../db/db.ts';
import type { Mail } from '../mailer.ts';
import { isLocale, LOCALES, type Locale } from './locales.ts';

// Every email the server sends. English is the source; a language without a catalog (all of them,
// for now) falls back to English per key, so adding a translation never needs a code change.
export const emailEn = {
  'invite.subject': '{inviter} invited you to {workspace} on {brand}',
  'invite.text': '{inviter} invited you to join {workspace} on {brand}.\n\nAccept the invite: {link}\n\nThe link expires in 7 days.',
  'joinLink.subject': 'Your invite to {workspace} on {brand}',
  'joinLink.text': 'Open this link to join {workspace} on {brand}.\n\n{link}\n\nThe link expires in 7 days.',
  'loginConnected.subject': '{provider} login connected to your {brand} account',
  'loginConnected.text': 'Your {brand} account on {url} can now be signed in to with the {provider} account {providerEmail}.\n\nIf this wasn\'t you, reset your password from the sign-in page with "Forgot password?". That disconnects every Google and Apple login and signs you out everywhere.',
  'confirmNewEmail.subject': 'Confirm your new {brand} email',
  'confirmNewEmail.text': 'Open this link to use this address for your account. It expires in 24 hours.\n\n{link}\n\nIf you didn\'t ask for this, ignore this email.',
  'emailChangeRequested.subject': 'Email change requested for your {brand} account',
  'emailChangeRequested.text': 'Someone asked to move your account to {newEmail}. Nothing changes until that address confirms.\n\nIf this wasn\'t you, cancel it here and then change your password:\n\n{link}',
  'confirmAddedEmail.subject': 'Confirm this email for your {brand} account',
  'confirmAddedEmail.text': 'Open this link to add this address to your account. It expires in 24 hours.\n\n{link}\n\nIf you didn\'t ask for this, ignore this email.',
  'signupExists.subject': 'Your {brand} account on {host}',
  'signupExists.text': 'Someone tried to sign up on {host} with this email, but you already have an account. Log in at {loginUrl}, or reset your password there.\n\nIf this wasn\'t you, ignore this email.',
  'signupConfirm.subject': 'Confirm your email for {brand} on {host}',
  'signupConfirm.text': 'Open this link to confirm your email and finish creating your account. It expires in 24 hours.\n\n{link}\n\nIf you didn\'t sign up, ignore this email.',
  'passwordReset.subject': 'Reset your {brand} password',
  'passwordReset.text': 'Open this link to set a new password. It expires in one hour.\n\n{link}\n\nIf you didn\'t ask for this, ignore this email.',
  'claimAccount.subject': 'Claim your imported {brand} account',
  'claimAccount.text': 'A workspace on {url} imported your Twist history under this email. Each link below claims the account that workspace made for you: it sets your password and makes you a member of that workspace. The links expire in one hour.\n\n{links}\n\nOnly open a link for a workspace you know. If you didn\'t ask for this, ignore this email.',
  'cliReset.subject': 'Reset your password',
  'digest.subject_one': '{brand}: {count} unread notification',
  'digest.subject_other': '{brand}: {count} unread notifications',
  'digest.heading_one': '{count} unread notification in {workspace}:',
  'digest.heading_other': '{count} unread notifications in {workspace}:',
  'digest.more': 'and {count} more',
  'digest.settings': 'Choose what you\'re emailed in Settings > Notifications: {url}',
  'report.subject': '{brand} report: {reason}',
  'report.text': 'Report {id} in workspace {workspaceId} ({workspace})\nTarget type: {target}\nReason: {reason}\n\nReview it: {link}',
  'noWorkspace': 'No workspace',
} as const;

export type MailKey = keyof typeof emailEn;
type BaseKey = MailKey extends infer K ? (K extends `${infer B}_${'one' | 'other'}` ? B : K) : never;
export type Params = Record<string, string | number>;

export const emailCatalogs: Record<Locale, Partial<Record<MailKey, string>>> = Object.fromEntries(LOCALES.map((l) => [l, l === 'en' ? emailEn : {}])) as never;

// The language an email to this address goes out in: the account's own, else English.
export function recipientLocale(db: DB, email: string): Locale {
  const row = one<{ lang: string }>(db,
    `SELECT lang FROM users WHERE email = ? COLLATE NOCASE
     UNION ALL SELECT u.lang FROM user_emails e JOIN users u ON u.id = e.user_id WHERE e.email = ? COLLATE NOCASE LIMIT 1`, email, email);
  return isLocale(row?.lang) ? row.lang : 'en';
}

function lookup(lang: Locale, key: string, count: number | undefined): string {
  const catalog = emailCatalogs[lang] as Record<string, string | undefined>;
  const forms = count === undefined ? [key] : [`${key}_${new Intl.PluralRules(lang).select(count)}`, `${key}_other`, key];
  for (const k of forms) if (catalog[k] !== undefined) return catalog[k]!;
  const english = emailEn as Record<string, string>;
  const en = count === undefined ? [key] : [`${key}_${new Intl.PluralRules('en').select(count)}`, `${key}_other`, key];
  for (const k of en) if (english[k] !== undefined) return english[k]!;
  return key;
}

// One message in a language, {name} placeholders filled. Pass `count` for a plural form.
export function mailText(lang: Locale, key: BaseKey, params: Params = {}): string {
  const text = lookup(lang, key, typeof params.count === 'number' ? params.count : undefined);
  return text.replace(/\{(\w+)\}/g, (whole, name: string) => (Object.hasOwn(params, name) ? String(params[name]) : whole));
}

// The subject and body of a template, in the recipient's language. Pass `lang` when the address
// has no account yet but the person asking does.
export function composeMail(db: DB, to: string, template: string, params: Params = {}, lang?: string): Mail {
  const locale = isLocale(lang) ? lang : recipientLocale(db, to);
  const all = { brand: BRAND.name, ...params };
  return { to, subject: mailText(locale, `${template}.subject` as BaseKey, all), text: mailText(locale, `${template}.text` as BaseKey, all) };
}
