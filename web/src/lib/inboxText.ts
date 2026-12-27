import { inboxText } from '../views/channelText.ts';
import { greetingKey, type InboxTab } from './threadGroups.ts';

// Twist: none, 1 to 9 ("Some"), 10 or more ("Lots").
export const DONE_LOTS = 10;
export const MENTIONS_LOTS = 10;

export interface InboxSubtext {
  zero: boolean;
  title: string;
  quote?: string;
}

export function inboxSubtext(tab: InboxTab, count: number, hour: number): InboxSubtext {
  if (tab === 'active') {
    if (count === 0) return { zero: true, title: inboxText.zeroSubtitle, quote: inboxText.defaultInboxZeroQuote };
    const g = greetingKey(hour);
    return { zero: false, title: inboxText[('activeTabSubtext' + g) as 'activeTabSubtextMorning'](count) };
  }
  if (tab === 'done') return { zero: false, title: count === 0 ? inboxText.doneTabSubtextEmpty : count >= DONE_LOTS ? inboxText.doneTabSubtextLots : inboxText.doneTabSubtextSome };
  if (tab === 'mentions') return { zero: false, title: count === 0 ? inboxText.mentionsTabSubtextEmpty : count >= MENTIONS_LOTS ? inboxText.mentionsTabSubtextLots : inboxText.mentionsTabSubtextSome };
  return { zero: false, title: '' };
}
