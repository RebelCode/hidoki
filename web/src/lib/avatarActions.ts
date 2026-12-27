import { t } from '../i18n/index.ts';

export const AVATAR_ACCEPT = 'image/png,image/jpeg,image/gif,image/webp';
const AVATAR_MAX = 5 * 1024 * 1024;

// Why a picked file can't be a profile photo, or null when it can.
export function avatarFileError(file: Pick<File, 'type' | 'size'>): string | null {
  if (!/^image\/(png|jpe?g|gif|webp)$/.test(file.type)) return t('settings.account.pickAPngJpeg');
  if (file.size > AVATAR_MAX) return t('settings.account.thatImageIsOver');
  return null;
}

export interface AvatarActions {
  uploadLabel: string;
  canRemove: boolean;
}

export function avatarActions(me: { avatarUrl?: string | null }): AvatarActions {
  const has = !!me.avatarUrl;
  return { uploadLabel: has ? t('lib.avatarActions.changePhoto') : t('lib.avatarActions.uploadPhoto'), canRemove: has };
}
