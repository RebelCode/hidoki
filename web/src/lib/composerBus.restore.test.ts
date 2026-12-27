import { beforeEach, describe, expect, it } from 'vitest';
import type { Attachment, PostInput } from '../api/types.ts';
import { hasDraft, mergeRestored, onRestore, resetComposerBus, restoreDraft, restoredFrom, type RestoredDraft } from './composerBus.ts';
import { loadDraftExtras, loadPollDraft } from './drafts.ts';
import { DEFAULT_NOTIFY } from './notify.ts';
import { pollDraftOf, type PollDraft } from './polls.ts';

const store = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k),
};

const file = (n: string): Attachment => ({ url: '/api/v1/files/' + n, fileName: n, mime: 'text/plain', size: 3 });
const input: PostInput = { content: 'Hello', attachments: [file('a.txt')], poll: { question: 'Lunch?', options: ['Yes', 'No'], closesIn: 3600 }, recipients: [2, 3], groups: [4] };
const poll = (question: string): PollDraft => ({ question, options: ['Yes', 'No'], multiple: false, anonymous: false, closesAt: null, addToSummary: true });

beforeEach(() => {
  resetComposerBus();
  store.clear();
});

describe('Undo of Send later', () => {
  it('turns the whole post back into a draft', () => {
    const back = restoredFrom(input, 1, 5);
    expect(back).toMatchObject({ text: 'Hello', attachments: [file('a.txt')], notify: { mode: 'custom', userIds: [2, 3], groupIds: [4] }, channelId: 5 });
    expect(back.poll!.question).toBe('Lunch?');
    expect(restoredFrom({ content: 'x' }, 1)).toMatchObject({ attachments: [], poll: null, notify: DEFAULT_NOTIFY });
    expect(restoredFrom({ content: 'x', recipients: [1] }, 1).notify.mode).toBe('nobody');
  });

  it('measures the poll window from now', () => {
    expect(pollDraftOf(input.poll!, 1000)).toEqual({ question: 'Lunch?', options: ['Yes', 'No'], multiple: false, anonymous: false, closesAt: 4600, addToSummary: true });
    expect(pollDraftOf({ question: 'q', options: [], closesAt: null }, 1000).closesAt).toBeNull();
  });

  it('hands all of it to the open composer', () => {
    const got: RestoredDraft[] = [];
    onRestore('t1', (d) => got.push(d));
    const back = restoredFrom(input, 1);
    restoreDraft('t1', back);
    expect(got).toEqual([back]);
    expect(store.size).toBe(0);
  });

  it('keeps all of it for a composer that is closed', () => {
    restoreDraft('t1', restoredFrom(input, 1, 5));
    expect(store.get('hidoki-draft:t1')).toBe('Hello');
    expect(loadPollDraft<PollDraft>('t1')!.question).toBe('Lunch?');
    expect(loadDraftExtras('t1')).toEqual({ attachments: [file('a.txt')], notify: { mode: 'custom', userIds: [2, 3], groupIds: [4] }, channelId: 5 });
  });

  it('adds to what is waiting there already', () => {
    restoreDraft('t1', restoredFrom({ content: 'one', attachments: [file('a.txt')] }, 1));
    restoreDraft('t1', restoredFrom({ content: 'two', attachments: [file('b.txt')] }, 1));
    expect(store.get('hidoki-draft:t1')).toBe('one\n\ntwo');
    expect(loadDraftExtras('t1')!.attachments.map((a) => a.fileName)).toEqual(['a.txt', 'b.txt']);
  });

  it('counts a restored poll or file as a draft, without any text', () => {
    restoreDraft('p', restoredFrom({ content: '', poll: input.poll }, 1));
    restoreDraft('f', restoredFrom({ content: '', attachments: [file('a.txt')] }, 1));
    restoreDraft('n', restoredFrom({ content: '' }, 1));
    expect([hasDraft('p'), hasDraft('f'), hasDraft('n')]).toEqual([true, true, false]);
  });

  it('keeps the poll being written, and brings the other back as text', () => {
    const back = { ...restoredFrom(input, 1), poll: poll('Old?') };
    expect(mergeRestored('Hi', poll('New?'), back)).toEqual({ text: 'Hi\n\nHello\n\nPoll: Old?\n- Yes\n- No', poll: poll('New?') });
    expect(mergeRestored('', null, back)).toEqual({ text: 'Hello', poll: poll('Old?') });
  });
});
