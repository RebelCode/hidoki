import type { Channel, ChannelSymbol } from '../api/types.ts';
import { t } from '../i18n/index.ts';

// The icons a channel can show in place of its #, in the picker's grid order. A copy of
// CHANNEL_ICONS in server/src/services/channel-symbols.ts (the web build can't reach the server
// folder); channelSymbols.test.ts keeps the two the same. Each name is also a web Icon name.
export const CHANNEL_ICONS = [
  'bell', 'megaphone', 'chart', 'bug', 'pencil', 'clock', 'bookmark', 'message', 'inbox', 'check',
  'link', 'bolt', 'star', 'flag', 'code', 'sparkle', 'shield', 'coffee', 'sun', 'briefcase',
  'book', 'heart', 'globe', 'calendar', 'lightbulb', 'cart',
] as const;

export type ChannelIconName = (typeof CHANNEL_ICONS)[number];

const KNOWN = new Set<string>(CHANNEL_ICONS);

export const isChannelIcon = (name: string): name is ChannelIconName => KNOWN.has(name);

// The allowlisted icon to draw, or null for an emoji, no symbol, or a name from a newer server.
export function symbolIcon(symbol: ChannelSymbol | null | undefined): ChannelIconName | null {
  return symbol?.kind === 'icon' && isChannelIcon(symbol.name) ? symbol.name : null;
}

export function symbolEmoji(symbol: ChannelSymbol | null | undefined): string | null {
  return symbol?.kind === 'emoji' && symbol.emoji ? symbol.emoji : null;
}

// Whether the channel draws something other than its # or lock.
export const hasSymbol = (channel: Pick<Channel, 'symbol'> | undefined) => !!(symbolIcon(channel?.symbol) || symbolEmoji(channel?.symbol));

export const ICON_LABEL: Record<ChannelIconName, string> = {
  get bell() { return t('channelSymbol.icon.bell'); },
  get megaphone() { return t('channelSymbol.icon.megaphone'); },
  get chart() { return t('channelSymbol.icon.chart'); },
  get bug() { return t('channelSymbol.icon.bug'); },
  get pencil() { return t('channelSymbol.icon.pencil'); },
  get clock() { return t('channelSymbol.icon.clock'); },
  get bookmark() { return t('channelSymbol.icon.bookmark'); },
  get message() { return t('channelSymbol.icon.message'); },
  get inbox() { return t('channelSymbol.icon.inbox'); },
  get check() { return t('channelSymbol.icon.check'); },
  get link() { return t('channelSymbol.icon.link'); },
  get bolt() { return t('channelSymbol.icon.bolt'); },
  get star() { return t('channelSymbol.icon.star'); },
  get flag() { return t('channelSymbol.icon.flag'); },
  get code() { return t('channelSymbol.icon.code'); },
  get sparkle() { return t('channelSymbol.icon.sparkle'); },
  get shield() { return t('channelSymbol.icon.shield'); },
  get coffee() { return t('channelSymbol.icon.coffee'); },
  get sun() { return t('channelSymbol.icon.sun'); },
  get briefcase() { return t('channelSymbol.icon.briefcase'); },
  get book() { return t('channelSymbol.icon.book'); },
  get heart() { return t('channelSymbol.icon.heart'); },
  get globe() { return t('channelSymbol.icon.globe'); },
  get calendar() { return t('channelSymbol.icon.calendar'); },
  get lightbulb() { return t('channelSymbol.icon.lightbulb'); },
  get cart() { return t('channelSymbol.icon.cart'); },
};

export const symbolText = {
  get title() { return t('channelSymbol.channelIcon'); },
  get icons() { return t('channelSymbol.icons'); },
  get emoji() { return t('channelSymbol.emoji'); },
  get noIcon() { return t('channelSymbol.noIcon'); },
  get colour() { return t('channelSymbol.colour'); },
  get uploadLogo() { return t('channelSymbol.uploadLogo'); },
  get replaceLogo() { return t('channelSymbol.replaceLogo'); },
  get removeLogo() { return t('channelSymbol.removeLogo'); },
  get uploading() { return t('channelSymbol.uploading'); },
  get removing() { return t('channelSymbol.removing'); },
  get logoHint() { return t('channelSymbol.logoHint'); },
  get logoWrongType() { return t('channelSymbol.logoWrongType'); },
  get logoTooBig() { return t('channelSymbol.logoTooBig'); },
  get logoFailed() { return t('channelSymbol.logoFailed'); },
  trigger: (symbol: ChannelSymbol | null | undefined) => {
    const icon = symbolIcon(symbol);
    const current = icon ? ICON_LABEL[icon] : symbolEmoji(symbol) ?? t('channelSymbol.numberSign');
    return t('channelSymbol.trigger', { current });
  },
};
