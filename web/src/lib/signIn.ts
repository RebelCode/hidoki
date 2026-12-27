import { request } from '../api/client.ts';
import { t } from '../i18n/index.ts';

export type Provider = 'google' | 'apple';
export const PROVIDER_NAMES: Record<Provider, string> = { get google() { return t('lib.signIn.google'); }, get apple() { return t('lib.signIn.apple'); } };

export const isProvider = (v: unknown): v is Provider => v === 'google' || v === 'apple';

// A direct address for the reset form, so the native apps and emails can open it without a click on /login.
export const FORGOT_PASSWORD_PATH = '/login?forgot=1';

// The sign-in page opens on the reset form for that address, or when another page navigated here asking for it.
export function opensForgotPassword(search: string, state: unknown): boolean {
  if (new URLSearchParams(search).has('forgot')) return true;
  return !!(state as { forgot?: boolean } | null)?.forgot;
}

// What the server's callback put in the address when a sign-in didn't finish. Twist's wording for
// the general case; the specific reasons say what to do instead.
export function signInErrorText(provider: Provider, code: string): string | null {
  const name = PROVIDER_NAMES[provider];
  switch (code) {
    case 'cancelled':
      return null;
    case 'email_unverified':
      return t('lib.signIn.emailUnverified', { name });
    case 'signup_disabled':
      return t('lib.signIn.thereSNoAccount', { name });
    case 'claim_required':
      return t('lib.signIn.thisEmailAlreadyHas');
    case 'other_login':
      return t('lib.signIn.thisAccountIsAlready', { name });
    case 'invite_invalid':
      return t('lib.signIn.thisInviteIsNo');
    case 'invite_email_mismatch':
      return t('lib.signIn.thisInviteWasSent');
    case 'invite_form_required':
      return t('lib.signIn.yourTeamSImport');
    case 'email_mismatch':
      return t('lib.signIn.thatAccountSEmail', { name });
    case 'connect_required':
      return t('lib.signIn.thereSAlreadyAn', { name });
    case 'already_linked':
      return t('lib.signIn.thatAccountIsAlready', { name });
    default:
      return t('lib.signIn.somethingWentWrongDuring', { name });
  }
}

export function readSignInError(search: string): { provider: Provider; message: string | null } | null {
  const q = new URLSearchParams(search);
  const code = q.get('signin_error');
  const provider = q.get('provider');
  if (!code || !isProvider(provider)) return null;
  return { provider, message: signInErrorText(provider, code) };
}

// The address without the error, so a reload doesn't show it again.
export function withoutSignInError(search: string): string {
  const q = new URLSearchParams(search);
  q.delete('signin_error');
  q.delete('provider');
  const rest = q.toString();
  return rest ? '?' + rest : '';
}

export type Login = { provider: string; email: string; connectedAt: number; lastUsedAt: number | null };
export type Logins = { available: string[]; hasPassword: boolean; logins: Login[] };

// One row per provider to show in settings: each one the server has on, plus any still connected
// after the operator turned it off, so it can be disconnected.
export function loginRows(data: Logins): { provider: Provider; login: Login | null; canConnect: boolean }[] {
  const providers = (['google', 'apple'] as const).filter((p) => data.available.includes(p) || data.logins.some((l) => l.provider === p));
  return providers.map((p) => ({ provider: p, login: data.logins.find((l) => l.provider === p) ?? null, canConnect: data.available.includes(p) }));
}

// An account made with Google or Apple has no password to confirm a deletion with: these are the
// logins it signs in again with instead. Null while unknown or when the account has a password.
export function reconfirmProviders(data: Logins | null | undefined): Provider[] | null {
  if (!data || data.hasPassword) return null;
  return data.logins.map((l) => l.provider).filter(isProvider);
}

// Disconnecting the only way in would leave the account with nothing to log in with.
export const canDisconnect = (data: Logins) => data.hasPassword || data.logins.length > 1;

export type SignInStart = { intent?: 'signin' | 'connect'; next?: string; from?: string; invite?: string };

// The server answers with the provider's address; the page goes there and comes back to the callback.
export async function startSignIn(provider: Provider, opts: SignInStart, go: (url: string) => void = (url) => window.location.assign(url)) {
  const { url } = await request<{ url: string }>('POST', `/auth/oauth/${provider}/start`, opts);
  go(url);
}
