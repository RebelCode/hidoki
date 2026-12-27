import { t } from '../i18n/index.ts';
export const SAVED_EMPTY = {
  get title() { return t('later.emptyTitle'); },
  get description() { return t('later.emptyBody'); },
  get action() { return t('lib.emptyStates.goToInbox'); },
};

export const CHANNEL_EMPTY = {
  get title() { return t('lib.emptyStates.everyDiscussionIsA'); },
  get description() { return t('lib.emptyStates.threadsKeepDiscussionsOn'); },
};

export type EmptyChannelAction = 'compose' | 'invite' | 'addMembers';

export const EMPTY_CHANNEL_LABEL: Record<EmptyChannelAction, string> = {
  get compose() { return t('lib.emptyStates.composeAThread'); },
  get invite() { return t('lib.emptyStates.inviteMorePeople'); },
  get addMembers() { return t('lib.emptyStates.addChannelMembers'); },
};

export function emptyChannelActions(o: { canPost: boolean; canInvite: boolean; canEdit: boolean; isPublic: boolean }): EmptyChannelAction[] {
  const out: EmptyChannelAction[] = [];
  if (o.canPost) out.push('compose');
  if (o.canInvite) out.push('invite');
  if (o.canEdit && !o.isPublic) out.push('addMembers');
  return out;
}
