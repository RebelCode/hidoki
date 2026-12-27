import { t } from '../i18n/index.ts';
export type OfflineKind = 'comment' | 'thread' | 'message' | 'search';

export const noConnection = (): string => t('lib.offlineText.noConnection');

const EXPLANATION: Record<OfflineKind, string> = {
  get comment() { return t('lib.offlineText.youLlBeAble'); },
  get thread() { return t('lib.offlineText.youLlBeAble2'); },
  get message() { return t('lib.offlineText.youLlBeAble3'); },
  get search() { return t('lib.offlineText.youLlBeAble4'); },
};

export function offlineExplanation(kind: OfflineKind): string {
  return EXPLANATION[kind];
}
