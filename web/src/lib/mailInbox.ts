import { t } from '../i18n/index.ts';
const WEBMAIL: Record<string, string> = {
  'gmail.com': 'https://mail.google.com/mail/',
  'googlemail.com': 'https://mail.google.com/mail/',
  'outlook.com': 'https://outlook.live.com/mail/',
  'hotmail.com': 'https://outlook.live.com/mail/',
  'live.com': 'https://outlook.live.com/mail/',
  'yahoo.com': 'https://mail.yahoo.com/',
  'icloud.com': 'https://www.icloud.com/mail',
  'me.com': 'https://www.icloud.com/mail',
  'proton.me': 'https://mail.proton.me/',
  'protonmail.com': 'https://mail.proton.me/',
};

// Where "Open email inbox" goes: the person's webmail when we know it, otherwise their mail app.
export function inboxLink(email: string): string {
  const domain = email.trim().toLowerCase().split('@')[1] ?? '';
  return WEBMAIL[domain] ?? 'mailto:';
}

export const CONFIRMATION_TEXT = {
  get resend() { return t('lib.mailInbox.resendEmail'); },
  get open() { return t('lib.mailInbox.openEmailInbox'); },
  get resent() { return t('lib.mailInbox.sentAgain'); },
};
