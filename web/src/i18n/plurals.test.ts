import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Away } from '../api/types.ts';
import { backIn } from '../lib/away.ts';
import { sharedLabel, type FileRef } from '../lib/files.ts';
import { guestChannelText } from '../lib/guestChannels.ts';
import { inboxSubtext } from '../lib/inboxText.ts';
import { delayLabel } from '../lib/notificationSettings.ts';
import { manyBody, manyTitle } from '../lib/notify.ts';
import { describeShortcut, type ShortcutTarget } from '../lib/shortcuts.ts';
import { typingLine } from '../store/text.ts';
import { setLocale } from './index.ts';

// A test-only Russian catalog that marks each CLDR form, so a count reaching the catalog shows its
// form, and English words or suffixes built in code show up as English.
const forms = (key: string) => Object.fromEntries((['one', 'few', 'many', 'other'] as const).map((f) => [key + '_' + f, f.toUpperCase() + ' {count}']));
vi.mock('./locales/ru.ts', () => ({
  default: {
    ...forms('lib.notificationSettings.afterMinutes'),
    ...forms('channelText.goodMorning'),
    ...forms('lib.shortcuts.runChanges'),
    ...forms('lib.files.sharedFiles'),
    ...forms('lib.guestChannels.removeFromChannels'),
    ...forms('lib.away.backInDays'),
    ...forms('lib.notify.notifyPeople'),
    ...forms('lib.notify.usingEveryoneInChannel'),
    ...forms('store.text.typingMany'),
  },
}));

afterEach(async () => {
  await setLocale('en');
});

const DAY = 86400;
const files = (n: number) => Array.from({ length: n }, (_, i) => ({ fileName: 'f' + i, mime: 'text/plain' })) as FileRef[];
const routine = (n: number): ShortcutTarget => ({ kind: 'routine', target: { steps: Array.from({ length: n }, () => ({})) } }) as ShortcutTarget;
const noNames = { channel: () => undefined, conversation: () => undefined };

describe('counts reach the catalog as counts', () => {
  it('keeps the English wording', () => {
    expect(delayLabel(1)).toBe('After 1 minute');
    expect(inboxSubtext('active', 1, 9).title).toBe('Good morning! 1 thread to Inbox Zero.');
    expect(inboxSubtext('active', 4, 9).title).toBe('Good morning! 4 threads to Inbox Zero.');
    expect(describeShortcut(routine(1), noNames)).toBe('Run 1 change');
    expect(guestChannelText('Ada', [{ id: 1, name: 'dev', public: true }]).confirm).toBe('Are you sure you want to remove this guest from 1 channel?');
  });

  it('lets Russian pick one, few and many', async () => {
    await setLocale('ru');
    expect([1, 3, 5, 21].map(delayLabel)).toEqual(['ONE 1', 'FEW 3', 'MANY 5', 'ONE 21']);
    expect(inboxSubtext('active', 3, 9).title).toBe('FEW 3');
    expect(inboxSubtext('active', 21, 9).title).toBe('ONE 21');
    expect(describeShortcut(routine(5), noNames)).toBe('MANY 5');
    expect(sharedLabel(files(3))).toBe('FEW 3');
    expect(guestChannelText('Ada', [{ id: 1, name: 'dev', public: true }, { id: 2, name: 'ops', public: false }]).confirm).toBe('FEW 2');
    expect(backIn({ type: 'vacation', to: 5 * DAY } as Away, 0)).toBe('MANY 5');
    expect(manyTitle(22)).toBe('FEW 22');
    expect(manyBody(25)).toBe('MANY 25');
    expect(typingLine(['a', 'b', 'c'])).toBe('FEW 3');
  });
});
