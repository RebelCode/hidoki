import type { Id } from '../api/types.ts';
import { t } from '../i18n/index.ts';

export type BrokenKind = 'thread' | 'channel';

export interface BrokenText {
  title: string;
  description: string;
  action: string;
}

const DESCRIPTION = () => t('lib.brokenLinks.description');

export function brokenText(kind: BrokenKind): BrokenText {
  return {
    title: kind === 'thread' ? t('lib.brokenLinks.hmmThatThreadCouldn') : t('lib.brokenLinks.hmmThatChannelCouldn'),
    description: DESCRIPTION(),
    action: t('lib.brokenLinks.backToInbox'),
  };
}

export function brokenBackPath(ws: Id): string {
  return `/w/${ws}/inbox`;
}
