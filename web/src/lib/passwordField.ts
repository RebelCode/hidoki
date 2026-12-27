import { t } from '../i18n/index.ts';
export interface PasswordToggle {
  type: 'text' | 'password';
  label: string;
}

export function passwordToggle(visible: boolean): PasswordToggle {
  return visible ? { type: 'text', label: t('lib.passwordField.hidePassword') } : { type: 'password', label: t('lib.passwordField.showPassword') };
}
