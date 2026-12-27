import type { NotificationLevel } from '../api/types.ts';
import { t } from '../i18n/index.ts';

// Twist's wording (settings.notifications.*).
export const NOTIFICATION_TEXT = {
  get title() { return t('lib.notificationSettings.notifications'); },
  help: (team: string) => t('lib.notificationSettings.personalizeYourNotificationsFor', { team }),
  get desktop() { return t('lib.notificationSettings.desktop'); },
  get mobile() { return t('lib.notificationSettings.mobile'); },
  get email() { return t('lib.notificationSettings.email'); },
  emailHint: (address: string) => t('lib.notificationSettings.bundledIntoAnHourly', { address }),
  get mobileDelay() { return t('lib.notificationSettings.whenInactiveOnDesktop'); },
  get immediately() { return t('lib.notificationSettings.immediately'); },
  after: (minutes: number) => t('lib.notificationSettings.afterMinutes', { count: minutes }),
};

export const LEVEL_LABEL: Record<NotificationLevel, string> = {
  get all() { return t('lib.notificationSettings.allThreadsAndMessages'); },
  get threads() { return t('lib.notificationSettings.threadsOnly'); },
  get messages() { return t('lib.notificationSettings.messagesOnly'); },
  get privateMessagesAndDirectMentions() { return t('lib.notificationSettings.mentionsAnd1On'); },
  get directMentions() { return t('lib.notificationSettings.mentionsOnly'); },
  get privateMessages() { return t('lib.notificationSettings.oneOnOneOnly'); },
  get none() { return t('lib.notificationSettings.nothing'); },
};

export const LEVELS = Object.keys(LEVEL_LABEL) as NotificationLevel[];

export const MOBILE_DELAYS = [0, 1, 5, 10, 15, 30, 60];

export const delayLabel = (minutes: number) => (minutes === 0 ? NOTIFICATION_TEXT.immediately : NOTIFICATION_TEXT.after(minutes));
