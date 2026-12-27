import { z } from 'zod';
import { badRequest } from '../errors.ts';

// The built-in icons a channel can show in place of its #. The order is the picker's grid order
// on every app. Each name maps to a web icon (web/src/ui/Icon.tsx) and an SF Symbol (HidokiKit
// ChannelSymbols.swift). Adding names later is safe: clients that don't know a name draw the #.
export const CHANNEL_ICONS = [
  'bell', 'megaphone', 'chart', 'bug', 'pencil', 'clock', 'bookmark', 'message', 'inbox', 'check',
  'link', 'bolt', 'star', 'flag', 'code', 'sparkle', 'shield', 'coffee', 'sun', 'briefcase',
  'book', 'heart', 'globe', 'calendar', 'lightbulb', 'cart',
] as const;

export type ChannelIconName = (typeof CHANNEL_ICONS)[number];

// The emoji's shape is checked by isOneEmoji after parsing, so a bad emoji is a 400 invalid_symbol
// rather than a generic validation error. The length cap here only stops absurd input early.
export const symbolSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('icon'), name: z.enum(CHANNEL_ICONS) }),
  z.object({ kind: z.literal('emoji'), emoji: z.string().min(1).max(64) }),
]).nullable();

export type ChannelSymbol = z.infer<typeof symbolSchema>;

const EMOJI = /\p{Extended_Pictographic}|\p{Regional_Indicator}{2}|[#*0-9]\uFE0F?\u20E3/u;
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

// One grapheme (so skin tones and ZWJ families count as one), at most 16 UTF-8 bytes, and
// something that is actually an emoji: a pictograph, a flag pair or a keycap.
export function isOneEmoji(value: string): boolean {
  if (Buffer.byteLength(value, 'utf8') > 16) return false;
  if ([...graphemes.segment(value)].length !== 1) return false;
  return EMOJI.test(value);
}

export function assertSymbol(symbol: ChannelSymbol | undefined): void {
  if (symbol?.kind === 'emoji' && !isOneEmoji(symbol.emoji)) throw badRequest('Pick one emoji', 'invalid_symbol');
}

export function symbolColumn(symbol: ChannelSymbol | undefined): string | null {
  return symbol ? JSON.stringify(symbol.kind === 'icon' ? { kind: 'icon', name: symbol.name } : { kind: 'emoji', emoji: symbol.emoji }) : null;
}
