import { useCallback, useState } from 'react';
import type { Channel } from '../api/types.ts';
import { t } from '../i18n/index.ts';
import { symbolEmoji, symbolIcon } from '../lib/channelSymbols.ts';

const PATHS: Record<string, string> = {
  inbox: 'M3 13h5l1.5 3h5L16 13h5M5 5h14l2 8v6H3v-6z',
  get at() { return t('ui.icon.m1612a440'); },
  bookmark: 'M6 3h12v18l-6-4-6 4z',
  hash: 'M9 3 7 21M17 3l-2 18M4 8h17M3 16h17',
  get lock() { return t('ui.icon.m611h12v10h6zm811v7a44'); },
  plus: 'M12 5v14M5 12h14',
  flag: 'M5.5 20.5v-16M5.5 4.5h12l-2.5 4 2.5 4h-12',
  block: 'M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17zM6 6l12 12',
  get search() { return t('ui.icon.m1118a770'); },
  check: 'M5 12.5 10 17 19 7',
  // Thin 24px glyphs in the weight of Twist's menus (menus draw them at stroke 1.2).
  markAllDone: 'M3.5 12.5l2.5 3 4.5-8M13 8.5h7.5M13 12h7.5M13 15.5h7.5',
  markAllRead: 'M12 21a9 9 0 110-18 9 9 0 010 18zm0-1a8 8 0 100-16 8 8 0 000 16zm0-4a4 4 0 100-8 4 4 0 000 8z',
  // Filled "•••" for the sidebar.
  dotsFilled: 'M3.75 9.75a2.25 2.25 0 1 1 0 4.5 2.25 2.25 0 0 1 0-4.5zm8.25 0a2.25 2.25 0 1 1 0 4.5 2.25 2.25 0 0 1 0-4.5zm8.25 0a2.25 2.25 0 1 1 0 4.5 2.25 2.25 0 0 1 0-4.5z',
  user: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM5 20a7 7 0 0 1 14 0',
  keyboard: 'M3.5 6.5h17v11h-17zM7 10h.01M10 10h.01M13 10h.01M16 10h.01M7 13.5h.01M17 13.5h.01M9.5 13.5h5',
  card: 'M3.5 6h17v12h-17zM3.5 10h17M7 14.5h3.5',
  contrast: 'M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17zM12 3.5v17',
  logout: 'M10 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h4M15 8l4 4-4 4M19 12H9',
  pencil: 'M4.5 19.5l.6-3.4L16 5.2a1.9 1.9 0 0 1 2.8 2.7L7.9 18.9zM14.3 7l2.7 2.7M10 19.5h9.5',
  addMember: 'M10 11.5a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7zM3.5 19.5c0-3.3 2.9-5.5 6.5-5.5s6.5 2.2 6.5 5.5zM19.5 6.5v6M16.5 9.5h6',
  link: 'M10.3 13.7a3.6 3.6 0 0 0 5.1 0l3.1-3.1a3.6 3.6 0 0 0-5.1-5.1l-1.2 1.2M13.7 10.3a3.6 3.6 0 0 0-5.1 0l-3.1 3.1a3.6 3.6 0 0 0 5.1 5.1l1.2-1.2',
  envelope: 'M4.5 5.5h15a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1h-15a1 1 0 0 1-1-1v-11a1 1 0 0 1 1-1zM6 8l6 4.5L18 8',
  bin: 'M4.5 6h15M9 6V4.5h6V6M6.5 6v12.5a1 1 0 0 0 1 1h9a1 1 0 0 0 1-1V6M10.5 9v7.5M13.5 9v7.5',
  addIntegration: 'M8.5 4.5h9a1.5 1.5 0 0 1 1.5 1.5v9M5.5 7.5h9.5a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H5.5a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1zM10.3 10.5v6M7.3 13.5h6',
  leave: 'M7 8.5V4.5h10.5v15H7v-4M3.5 12h9M10 9l3 3-3 3',
  archive: 'M4 4.5h16a.5.5 0 0 1 .5.5v3.5h-17V5a.5.5 0 0 1 .5-.5zM5 8.5v10a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-10M9.5 12h5',
  moveThread: 'M12 3.5a8.5 8.5 0 1 1 0 17 8.5 8.5 0 0 1 0-17zM7.5 12h8.5M13 8.8l3.2 3.2-3.2 3.2',
  bellOff: 'M9 5.2A5.5 5.5 0 0 1 17.5 10v3.5l1.5 2.5H9M6.6 8.3A5.6 5.6 0 0 0 6.5 10v3.5L5 16h3M10 19a2 2 0 0 0 4 0M4 4l16 16',
  image: 'M4.5 5.5h15v13h-15zM4.5 15.5l4-4 3.5 3.5 2.5-2.5 5 5M15 9.5a1.2 1.2 0 1 0 0-.01',
  quote: 'M5 17.5c2.5-.5 4-2.5 4-5.5V7.5H5V12h3M14 17.5c2.5-.5 4-2.5 4-5.5V7.5h-4V12h3',
  code: 'M8.5 7.5 4 12l4.5 4.5M15.5 7.5 20 12l-4.5 4.5M13.5 5l-3 14',
  codeFrame: 'M3.5 11v7a1 1 0 0 0 1 1h15a1 1 0 0 0 1-1v-7M3.5 8V6.5a1 1 0 0 1 1-1M7.5 7 6 8.5 7.5 10M12.5 7 14 8.5 12.5 10M11.2 6.5 8.8 10.5',
  threadStack: 'M9.5 7.5v-2a1 1 0 0 1 1-1h8a1 1 0 0 1 1 1v6.5a1 1 0 0 1-1 1h-1.5M4.5 8.5h9a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H9l-3 2.5V16.5h-1.5a1 1 0 0 1-1-1v-6a1 1 0 0 1 1-1z',
  bolt: 'M13.5 3.5 6 13.2h5.5l-1 7.3 7.5-9.7h-5.5z',
  // Three result bars of a poll.
  poll: 'M4.5 6.5h11M4.5 12h15M4.5 17.5h7.5',
  sparkle: 'M10.5 4.5l1.8 4.7 4.7 1.8-4.7 1.8-1.8 4.7-1.8-4.7L4 11l4.7-1.8zM17.5 14.5l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8z',
  chevronDown: 'M7 10l5 5 5-5',
  closeThread: 'M16.5 2.5a4.5 4.5 0 1 1 0 9 4.5 4.5 0 0 1 0-9zM9 6.5H4.5v10.5h6.5l4 3v-3h3v-2.5',
  save: 'M7.5 4.5h9a1 1 0 0 1 1 1V19.5L12 15.5l-5.5 4V5.5a1 1 0 0 1 1-1z',
  pinThread: 'M9.5 4h5v6.3l2.8 3.7H6.7l2.8-3.7zM12 14v6.5',
  newThread: 'M12.5 6.5H7.5a1 1 0 0 0-1 1v9a1 1 0 0 0 1 1h9a1 1 0 0 0 1-1v-4.5M11 13.2l.7-2.2 7-7 1.5 1.5-7 7z',
  coffee: 'M5.5 9.5h12v6.5a3 3 0 0 1-3 3h-6a3 3 0 0 1-3-3zM17.5 11h1.5a2 2 0 0 1 0 4h-1.5M10 4v3M13.5 4v3',
  clock: 'M12 3.5a8.5 8.5 0 1 1 0 17 8.5 8.5 0 0 1 0-17zM12 7v5.2l3.6 2.3',
  sun: 'M12 8a4 4 0 1 1 0 8 4 4 0 0 1 0-8zM12 3v2.2M12 18.8V21M3 12h2.2M18.8 12H21M5.6 5.6l1.6 1.6M16.8 16.8l1.6 1.6M5.6 18.4l1.6-1.6M16.8 7.2l1.6-1.6',
  moon: 'M19.5 14.2A7.8 7.8 0 0 1 9.8 4.5a7.8 7.8 0 1 0 9.7 9.7z',
  // Settings navigation glyphs, drawn thin like Twist's.
  sliders: 'M4 7h8M16 7h4M4 12h2M10 12h10M4 17h10M18 17h2M14 5v4M8 10v4M16 15v4',
  userCircle: 'M12 3.5a8.5 8.5 0 1 1 0 17 8.5 8.5 0 0 1 0-17zM12 12.5a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM6.6 18.2a6.5 6.5 0 0 1 10.8 0',
  shield: 'M12 3.5 19 6v5.5c0 4.4-3 7.6-7 9-4-1.4-7-4.6-7-9V6zM9 12l2.2 2.2L15.5 10',
  key: 'M14.5 4a5.5 5.5 0 1 1-4.9 8L4 17.5V20h2.5v-2h2v-2h2l1.5-1.5A5.5 5.5 0 0 1 14.5 4zM16 8h.01',
  robot: 'M8 8h8a3 3 0 0 1 3 3v5a3 3 0 0 1-3 3H8a3 3 0 0 1-3-3v-5a3 3 0 0 1 3-3zM12 8V4.5M9.5 13h.01M14.5 13h.01',
  sync: 'M4.5 12a7.5 7.5 0 0 1 13.2-4.9M19.5 12a7.5 7.5 0 0 1-13.2 4.9M18 3.5v4h-4M6 20.5v-4h4',
  markUnread: 'M3 12a9 9 0 1018 0 9 9 0 00-18 0zm17 0a8 8 0 11-16 0 8 8 0 0116 0z',
  doneCircle: 'M12 3.5a8.5 8.5 0 1 1 0 17 8.5 8.5 0 0 1 0-17zM8.3 12.3l2.5 2.5 4.9-5',
  // A completed follow-up: the circle filled, the check cut out of it.
  doneCircleFilled: 'M12 3.5a8.5 8.5 0 1 1 0 17 8.5 8.5 0 0 1 0-17zM7.6 12.2l1.2-1.2 2 2 4.4-4.4 1.2 1.2-5.6 5.6z',
  undo: 'M9 14 4 9l5-5M4 9h10.5a5.5 5.5 0 0 1 0 11H11',
  star: 'm12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2L12 17.3 6.4 20.2l1.1-6.2L3 9.6l6.2-.9z',
  back: 'M15 5l-7 7 7 7',
  menu: 'M4 6h16M4 12h16M4 18h16',
  help: 'M12 3.5a8.5 8.5 0 1 1 0 17 8.5 8.5 0 0 1 0-17zM9.6 9.6a2.4 2.4 0 1 1 3.4 2.2c-.6.3-1 .8-1 1.4v.6M12 16.5h.01',
  paperclip: 'm20 11.5-8.2 8.2a5 5 0 0 1-7.1-7.1l8.5-8.5a3.3 3.3 0 0 1 4.7 4.7l-8.5 8.5a1.7 1.7 0 0 1-2.4-2.4l7.8-7.8',
  get smile() { return t('ui.icon.m1221a990'); },
  send: 'M4 12 20 4l-6 16-3-7z',
  more: 'M5 12h.01M12 12h.01M19 12h.01',
  compose: 'M11 4H5a1 1 0 0 0-1 1v14a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-6M17.6 3.4a2 2 0 0 1 2.9 2.9L12 14.8l-3.8.9.9-3.8z',
  get edit() { return t('ui.icon.m420h4l199l4'); },
  trash: 'M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13',
  close: 'M6 6l12 12M18 6 6 18',
  get pin() { return t('ui.icon.m94h6l16'); },
  message: 'M4 5h16v11H9l-5 4z',
  messages: 'M12 4.5c4.7 0 8.5 3.1 8.5 7s-3.8 7-8.5 7c-1 0-1.9-.1-2.8-.4L4.5 19.5l1.2-3.6c-1.3-1-2.2-2.4-2.2-4.4 0-3.9 3.8-7 8.5-7zM8.5 11.5h.01M12 11.5h.01M15.5 11.5h.01',
  mute: 'M4 9.5h3l4.5-3.5v12L7 14.5H4zM4 4l16 16',
  speakerOff: 'M4 9.5h3l4.5-3.5v12L7 14.5H4zM15.5 9.5a3.5 3.5 0 0 1 .7 4.2M18.5 7a7 7 0 0 1 1.4 7.5M4 4l16 16',
  copyText: 'M5.5 9.5h9a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1v-8a1 1 0 0 1 1-1zM7.5 14.5h.01M10 14.5h.01M12.5 14.5h.01M8 6.5h9.5a1 1 0 0 1 1 1V16',
  smilePlus: 'M20.5 12.5A8.5 8.5 0 1 1 11.5 3.5M8.5 14.5a4.5 4.5 0 0 0 7 0M9 10h.01M15 10h.01M18.5 2.5v6M15.5 5.5h6',
  get unread() { return t('ui.icon.m20125v18h4v6h95m18'); },
  get bell() { return t('ui.icon.m616v11a660'); },
  get file() { return t('ui.icon.m63h8l44v14h6zm143v4h4'); },
  get settings() { return t('ui.icon.m1215a330'); },
  arrowDown: 'M12 5v14M6 13l6 6 6-6',
  chevron: 'm9 6 6 6-6 6',
  get copy() { return t('ui.icon.m99h11v11h9zm515h4v4h11v1'); },
  get users() { return t('ui.icon.m1619v1a44'); },
  get mail() { return t('ui.icon.m36h18v12h3zm37l96'); },
  get plug() { return t('ui.icon.m92v5m152v5m67h12v4a6'); },
  download: 'M12 4v11M7 10l5 5 5-5M5 20h14',
  get alert() { return t('ui.icon.m12425'); },
  get info() { return t('ui.icon.m1221a9902'); },
  get stop() { return t('ui.icon.m833h74l21'); },
  get eye() { return t('ui.icon.m212s367'); },
  // Channel icons (lib/channelSymbols.ts) that had no glyph yet, in the same 24px, 1.8 stroke style.
  megaphone: 'M4 10v4h3l8.5 4.5v-13L7 10zM7 14l1.5 5.5H11L10 15M18.5 9.5a3 3 0 0 1 0 5',
  chart: 'M4 20h16M7 16.5v-5M12 16.5v-10M17 16.5v-7.5',
  bug: 'M12 7.5a4.5 4.5 0 0 1 4.5 4.5v3a4.5 4.5 0 0 1-9 0v-3A4.5 4.5 0 0 1 12 7.5zM9.8 8 8 5M14.2 8 16 5M12 10v9.5M7.5 12H4M20 12h-3.5M7.5 16h-3M19.5 16h-3',
  briefcase: 'M4 8h16v11H4zM9 8V5.5h6V8M4 13h16',
  book: 'M5 18.5v-13a1 1 0 0 1 1-1h12v12.5H6.5A1.5 1.5 0 0 0 5 18.5 1.5 1.5 0 0 0 6.5 20H18v-3',
  heart: 'M12 19.5s-7.5-4.5-7.5-10A4.2 4.2 0 0 1 12 7a4.2 4.2 0 0 1 7.5 2.5c0 5.5-7.5 10-7.5 10z',
  globe: 'M12 3.5a8.5 8.5 0 1 1 0 17 8.5 8.5 0 0 1 0-17zM3.5 12h17M12 3.5c2.3 2.3 3.5 5.2 3.5 8.5s-1.2 6.2-3.5 8.5c-2.3-2.3-3.5-5.2-3.5-8.5s1.2-6.2 3.5-8.5z',
  calendar: 'M4.5 6h15v14h-15zM4.5 10.5h15M8.5 3.5v4M15.5 3.5v4',
  lightbulb: 'M9.5 17.5h5M10 20.5h4M12 3.5a5.5 5.5 0 0 0-3.2 10c.6.5.7 1.2.7 2h5c0-.8.1-1.5.7-2A5.5 5.5 0 0 0 12 3.5z',
  cart: 'M3.5 4.5H6l2 10.5h10l2-7.5H7M9.5 19.5h.01M17 19.5h.01',
  eyeOff: 'M3 3l18 18M10.6 5.1A9.7 9.7 0 0 1 12 5c6.4 0 10 7 10 7a17 17 0 0 1-3.2 4M6.5 6.6C3.6 8.5 2 12 2 12s3.6 7 10 7a9.6 9.6 0 0 0 4-.9M9.9 9.9a3 3 0 0 0 4.2 4.2',
  palette: 'M12 3.5a8.5 8.5 0 0 0 0 17c1 0 1.7-.7 1.7-1.6 0-.4-.2-.8-.5-1.1-.3-.3-.5-.7-.5-1.1 0-.9.7-1.6 1.6-1.6h2a4.2 4.2 0 0 0 4.2-4.2c0-4.1-3.8-7.4-8.5-7.4zM7.5 12h.01M9 8h.01M13.5 7h.01M17 10h.01',
};

export type IconName = keyof typeof PATHS;

// For markup built outside React (reference cards in rendered posts).
export const iconPath = (name: IconName): string | undefined => PATHS[name];

const FILLED = new Set(['markAllRead', 'markUnread', 'dotsFilled', 'doneCircleFilled']);

export function Icon({ name, label, color }: { name: IconName; label?: string; color?: string }) {
  return (
    <svg className="icon" style={color ? { color } : undefined} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden={label ? undefined : true} role={label ? 'img' : undefined} aria-label={label}>
      {FILLED.has(name) ? <path d={PATHS[name]} fill="currentColor" stroke="none" fillRule="evenodd" /> : <path d={PATHS[name]} />}
      {name === 'closeThread' && <><circle cx="16.5" cy="7" r="4.5" fill="currentColor" stroke="none" /><path d="M14.6 7l1.4 1.4 2.6-2.7" stroke="var(--bg-menu, var(--bg))" /></>}
    </svg>
  );
}

// Twist's show/hide sidebar glyph: a rounded window with its left column shaded.
export function SidebarGlyph() {
  return (
    <svg className="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" aria-hidden="true">
      <rect x="3.5" y="4.5" width="17" height="15" rx="2.5" />
      <path d="M6 4.5h3.5v15H6A2.5 2.5 0 0 1 3.5 17V7A2.5 2.5 0 0 1 6 4.5z" fill="currentColor" fillOpacity="0.35" />
    </svg>
  );
}

const CHANNEL_COLORS = 12;

export function channelColor(channel: Pick<Channel, 'id' | 'color'>): string {
  return `var(--ch-${(((channel.color ?? channel.id) % CHANNEL_COLORS) + CHANNEL_COLORS) % CHANNEL_COLORS})`;
}

type GlyphChannel = Pick<Channel, 'id' | 'color' | 'public' | 'symbol'> & Partial<Pick<Channel, 'logoUrl' | 'alerts'>>;

// Every channel glyph: its logo, else its icon in the channel colour or its emoji, else a lock when
// private, a bell for an alerts channel, or the #. A private channel with a logo or symbol adds a small lock at its bottom right.
export function ChannelIcon({ channel, label }: { channel?: GlyphChannel; label?: string }) {
  if (channel?.logoUrl) return <ChannelLogo key={channel.logoUrl} channel={channel} url={channel.logoUrl} label={label} />;
  return <SymbolGlyph channel={channel} label={label} />;
}

function SymbolGlyph({ channel, label }: { channel?: GlyphChannel; label?: string }) {
  const color = channel ? channelColor(channel) : undefined;
  const icon = symbolIcon(channel?.symbol);
  const emoji = icon ? null : symbolEmoji(channel?.symbol);
  if (!icon && !emoji) return <Icon name={channel?.public === false ? 'lock' : channel?.alerts ? 'bell' : 'hash'} color={color} label={label} />;
  const glyph = icon ? <Icon name={icon} color={color} /> : <span className="icon ch-emoji" aria-hidden="true">{emoji}</span>;
  if (channel?.public !== false) return label ? <span className="icon ch-glyph" role="img" aria-label={label}>{glyph}</span> : glyph;
  return (
    <span className="icon ch-glyph" role={label ? 'img' : undefined} aria-label={label} aria-hidden={label ? undefined : true}>
      {glyph}
      <LockBadge color={color} />
    </span>
  );
}

const LockBadge = ({ color }: { color?: string }) => <span className="ch-lock-badge" style={color ? { color } : undefined}><Icon name="lock" /></span>;

// The logo is a square tile the size of the glyph. Until it loads, or if it fails, the symbol (or
// the # or lock) shows in its place, so the box is never empty. The image is decorative.
function ChannelLogo({ channel, url, label }: { channel: GlyphChannel; url: string; label?: string }) {
  const [state, setState] = useState<'loading' | 'ready' | 'failed'>('loading');
  const ref = useCallback((img: HTMLImageElement | null) => {
    // A cached image can finish before React attaches onLoad.
    if (img?.complete && img.naturalWidth > 0) setState('ready');
  }, []);
  if (state === 'failed') return <SymbolGlyph channel={channel} label={label} />;
  const color = channelColor(channel);
  return (
    <span className="icon ch-glyph" role={label ? 'img' : undefined} aria-label={label} aria-hidden={label ? undefined : true}>
      {state === 'loading' && <SymbolGlyph channel={channel} />}
      <span className={'ch-logo' + (state === 'ready' ? ' is-ready' : '')}>
        <img ref={ref} src={url} alt="" loading="lazy" decoding="async" onLoad={() => setState('ready')} onError={() => setState('failed')} />
      </span>
      {state === 'ready' && channel.public === false && <LockBadge color={color} />}
    </span>
  );
}
