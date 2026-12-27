import { joinList, t } from '../i18n/index.ts';
export interface GuestChannel {
  id: number;
  name: string;
  public: boolean;
}

// Twist's wording for a guest's channel list: how many channels they are in, and how many of them are
// public or private.
export function guestChannelText(name: string, channels: GuestChannel[]) {
  const pub = channels.filter((c) => c.public).length;
  const priv = channels.length - pub;
  return {
    summary: t(channels.length ? 'lib.guestChannels.summaryList' : 'lib.guestChannels.summaryNone', { name, count: channels.length }),
    detail: joinList([pub ? t('lib.guestChannels.publicCount', { count: pub }) : '', priv ? t('lib.guestChannels.privateCount', { count: priv }) : ''].filter(Boolean)),
    confirm: t('lib.guestChannels.removeFromChannels', { count: channels.length }),
  };
}
