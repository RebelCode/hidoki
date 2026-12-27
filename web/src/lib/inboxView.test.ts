import { describe, expect, it } from 'vitest';
import type { Channel, InboxTriage, Thread } from '../api/types.ts';
import { applyEvent, initialState, isQuiet, upsertThread, type State } from '../store/state.ts';
import { groupInbox, whyParts, whyText } from './inboxView.ts';

const DAY = 86_400;
const NOW = 1_800_000_000;

const triage = (over: Partial<InboxTriage> = {}): InboxTriage => ({ reason: 'channel', bucket: 'skim', signals: ['channel'], why: '', quiet: false, source: 'rules', ...over });
const thread = (over: Partial<Thread> = {}): Thread => ({
  id: 1, workspaceId: 1, channelId: 5, creator: 2, title: 'T', content: 'c', postedAt: NOW - DAY, lastUpdatedAt: NOW - DAY, pinned: false, closed: false,
  commentCount: 0, lastObjIndex: 0, attachments: [], reactions: {}, lastReadObjIndex: 0, inInbox: true, done: false, ...over,
});
const channel = (id: number, name: string) => ({ id, name }) as Channel;

describe('groupInbox', () => {
  const threads: Record<number, Thread> = {
    1: thread({ id: 1, channelId: 6, triage: triage({ bucket: 'low', reason: 'channel' }) }),
    2: thread({ id: 2, channelId: 5, triage: triage({ bucket: 'needs_you', reason: 'mention' }) }),
    3: thread({ id: 3, channelId: 6, triage: triage({ bucket: 'worth_reading', reason: 'approval' }) }),
    4: thread({ id: 4, channelId: 5 }),
  };
  const channels = { 5: channel(5, 'general'), 6: channel(6, 'design') };

  it('puts priority buckets in their fixed order, keeping list order inside each', () => {
    const g = groupInbox([1, 2, 3, 4], threads, 'priority', channels);
    expect(g.map((s) => [s.key, s.label, s.ids])).toEqual([
      ['needs_you', 'Needs you', [2]],
      ['worth_reading', 'Worth reading', [3]],
      ['skim', 'Skim', [4]],
      ['low', 'Low priority', [1]],
    ]);
  });

  it('orders reasons from approval down to channel', () => {
    expect(groupInbox([1, 2, 3, 4], threads, 'reason', channels).map((s) => s.key)).toEqual(['approval', 'mention', 'channel']);
  });

  it('groups by channel in the order channels first appear, under their names', () => {
    const g = groupInbox([1, 2, 3, 4], threads, 'channel', channels);
    expect(g.map((s) => [s.label, s.ids])).toEqual([['design', [1, 3]], ['general', [2, 4]]]);
  });
});

describe('whyText', () => {
  it('names the bucket and each signal, and the AI reason when the model had a say', () => {
    expect(whyText(thread({ triage: triage({ bucket: 'needs_you', signals: ['question', 'direct'], ai: 'asks_you', source: 'model' }) })))
      .toBe('Needs you: Asks you a question · Sent to you · AI: asks you something');
    expect(whyText(thread())).toBeNull();
  });
});

describe('quiet threads', () => {
  it('counts a thread quiet only when it is read and untouched for the whole window', () => {
    expect(isQuiet(thread({ lastUpdatedAt: NOW - 4 * DAY }), 3, NOW)).toBe(true);
    expect(isQuiet(thread({ lastUpdatedAt: NOW - 2 * DAY }), 3, NOW)).toBe(false);
    expect(isQuiet(thread({ lastUpdatedAt: NOW - 4 * DAY, lastObjIndex: 2, lastReadObjIndex: 1 }), 3, NOW)).toBe(false);
    expect(isQuiet(thread({ lastUpdatedAt: NOW - 40 * DAY }), 0, NOW)).toBe(false);
  });

  function withQuiet(): State {
    const old = Math.floor(Date.now() / 1000) - 10 * DAY;
    let s: State = { ...initialState(), wsId: 1, me: { id: 9, email: 'me@example.com', name: 'Me', shortName: 'Me' } };
    s = { ...s, inbox: { active: { ids: [], status: 'ready' }, done: { ids: [], status: 'ready' } }, inboxQuiet: { ids: [7], status: 'ready' } };
    return { ...s, threads: { 7: thread({ id: 7, lastUpdatedAt: old, postedAt: old }) } };
  }

  it('keeps a quiet thread out of the active list while nothing happens in it', () => {
    const s = upsertThread(withQuiet(), { ...withQuiet().threads[7], starred: true });
    expect(s.inboxQuiet.ids).toEqual([7]);
    expect(s.inbox.active.ids).toEqual([]);
  });

  it('brings a quiet thread back to the active list on a new comment, and lets it go when done', () => {
    const now = Math.floor(Date.now() / 1000);
    const back = applyEvent(withQuiet(), { type: 'comment.created', workspaceId: 1, data: { id: 70, threadId: 7, channelId: 5, workspaceId: 1, creator: 2, content: 'news', postedAt: now, objIndex: 1, attachments: [], reactions: {} } });
    expect(back.inboxQuiet.ids).toEqual([]);
    expect(back.inbox.active.ids).toEqual([7]);
    const done = upsertThread(withQuiet(), { ...withQuiet().threads[7], done: true });
    expect(done.inboxQuiet.ids).toEqual([]);
    expect(done.inbox.done.ids).toEqual([7]);
  });

  it('takes the triage from an inbox.updated event', () => {
    let s = withQuiet();
    s = { ...s, inbox: { ...s.inbox, active: { ids: [8], status: 'ready' } }, threads: { ...s.threads, 8: thread({ id: 8, lastObjIndex: 1 }) } };
    s = applyEvent(s, { type: 'inbox.updated', workspaceId: 1, data: { threadId: 8, state: {}, triage: triage({ bucket: 'needs_you', source: 'model', ai: 'decision' }) } });
    expect(s.threads[8].triage?.bucket).toBe('needs_you');
  });
});

describe('reminders (entry 22)', () => {
  it('groups Reminders right after approvals and explains why', () => {
    const threads: Record<number, Thread> = {
      1: thread({ id: 1, triage: triage({ reason: 'mention', bucket: 'needs_you' }) }),
      2: thread({ id: 2, triage: triage({ reason: 'reminder', bucket: 'needs_you', signals: ['reminder'] }), reminderAt: NOW }),
      3: thread({ id: 3, triage: triage({ reason: 'approval', bucket: 'needs_you' }) }),
    };
    const g = groupInbox([1, 2, 3], threads, 'reason', { 5: channel(5, 'general') });
    expect(g.map((s) => [s.key, s.label])).toEqual([['approval', 'Waiting for your approval'], ['reminder', 'Reminders'], ['mention', 'Mentions you']]);
    expect(whyText(threads[2]!)).toBe('Needs you: You asked to be reminded');
  });
});

describe('assigned follow-ups', () => {
  it('group first after approvals, as "Assigned to you", and explain themselves', () => {
    const threads: Record<number, Thread> = {
      1: thread({ id: 1, triage: triage({ bucket: 'needs_you', reason: 'mention' }) }),
      2: thread({ id: 2, triage: triage({ bucket: 'needs_you', reason: 'assigned', signals: ['assigned'] }) }),
      3: thread({ id: 3, triage: triage({ bucket: 'needs_you', reason: 'approval', signals: ['approval'] }) }),
    };
    const g = groupInbox([1, 2, 3], threads, 'reason', {});
    expect(g.map((s) => [s.key, s.label])).toEqual([['approval', 'Waiting for your approval'], ['assigned', 'Assigned to you'], ['mention', 'Mentions you']]);
    expect(whyText(threads[2]!)).toBe('Needs you: Assigned to you');
  });
});

describe('whyParts', () => {
  it('gives each reason on its own, the AI reason last, matching the hover text', () => {
    const tr = triage({ bucket: 'needs_you', signals: ['question', 'direct'], ai: 'asks_you', source: 'model' });
    expect(whyParts(tr)).toEqual(['Asks you a question', 'Sent to you', 'AI: asks you something']);
    expect(whyText(thread({ triage: tr }))).toBe(`Needs you: ${whyParts(tr).join(' · ')}`);
    expect(whyParts(triage({ signals: ['channel'], source: 'rules' }))).toHaveLength(1);
  });
});
