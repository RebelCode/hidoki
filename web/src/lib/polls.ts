import type { Id, Part, Poll, PollInput } from '../api/types.ts';

// Polls: what the builder checks, what a vote does to the card before the server answers, and the
// small sums the card shows. Pure, so the same rules are tested once.

export const MAX_QUESTION = 300;
export const MAX_OPTION = 100;
export const MIN_OPTIONS = 2;
export const MAX_OPTIONS = 10;
export const MIN_CLOSE_LEAD_SEC = 5 * 60;
const DAY = 86_400;

export type ClosePreset = 'tomorrow' | 'threeDays' | 'week' | 'never';
export const CLOSE_PRESETS: ClosePreset[] = ['tomorrow', 'threeDays', 'week', 'never'];

// The same time of day, a number of days ahead; null for Never.
export function presetCloses(preset: ClosePreset, nowSec = Math.floor(Date.now() / 1000)): number | null {
  if (preset === 'never') return null;
  return nowSec + (preset === 'tomorrow' ? 1 : preset === 'threeDays' ? 3 : 7) * DAY;
}

// What the builder holds while it's open, and what the composer keeps in the draft.
export interface PollDraft {
  question: string;
  options: string[];
  multiple: boolean;
  anonymous: boolean;
  closesAt: number | null;
  addToSummary: boolean;
}

export const emptyPoll = (nowSec = Math.floor(Date.now() / 1000)): PollDraft => ({
  question: '', options: ['', ''], multiple: false, anonymous: false, closesAt: presetCloses('threeDays', nowSec), addToSummary: true,
});

// A poll already handed to Send later, back as a draft. Its window is measured from now again.
export const pollDraftOf = (p: PollInput, nowSec = Math.floor(Date.now() / 1000)): PollDraft => ({
  question: p.question, options: p.options, multiple: !!p.multiple, anonymous: !!p.anonymous,
  closesAt: p.closesIn ? nowSec + p.closesIn : p.closesAt ?? null, addToSummary: p.addToSummary ?? true,
});

export const pollChanged = (from: PollDraft, to: PollDraft): boolean => (Object.keys(to) as (keyof PollDraft)[]).some((k) => String(from[k]) !== String(to[k]));

export type PollErrors = { question?: 'required' | 'tooLong'; options: ('required' | 'tooLong' | 'duplicate' | undefined)[]; closes?: 'tooSoon' };

const same = (s: string) => s.trim().toLocaleLowerCase();

export function pollErrors(d: PollDraft, nowSec = Math.floor(Date.now() / 1000)): PollErrors {
  const q = d.question.trim();
  const seen = new Map<string, number>();
  const options = d.options.map((o, i) => {
    const t = o.trim();
    if (!t) return 'required' as const;
    if (t.length > MAX_OPTION) return 'tooLong' as const;
    const key = same(t);
    if (seen.has(key)) return 'duplicate' as const;
    seen.set(key, i);
    return undefined;
  });
  return {
    question: !q ? 'required' : q.length > MAX_QUESTION ? 'tooLong' : undefined,
    options,
    closes: d.closesAt !== null && d.closesAt < nowSec + MIN_CLOSE_LEAD_SEC ? 'tooSoon' : undefined,
  };
}

export const pollValid = (e: PollErrors) => !e.question && !e.closes && e.options.every((o) => !o);

// The poll field of a post. A scheduled post sends closesIn, measured from now, so the window
// the person picked starts when the post goes out.
export function pollInput(d: PollDraft, opts: { scheduled?: boolean; dm?: boolean; nowSec?: number } = {}): PollInput {
  const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000);
  const base: PollInput = {
    question: d.question.trim(),
    options: d.options.map((o) => o.trim()),
    multiple: d.multiple,
    anonymous: d.anonymous,
    ...(opts.dm ? {} : { addToSummary: d.addToSummary }),
  };
  if (d.closesAt === null) return { ...base, closesAt: null };
  if (opts.scheduled) return { ...base, closesIn: Math.max(MIN_CLOSE_LEAD_SEC, d.closesAt - nowSec) };
  return { ...base, closesAt: d.closesAt };
}

// The options a tap leaves you with. One choice: picking another moves the vote, picking yours again
// removes it. Several: each tap toggles.
export function nextChoice(poll: Pick<Poll, 'multiple'>, mine: Id[], optionId: Id): Id[] {
  const has = mine.includes(optionId);
  if (!poll.multiple) return has ? [] : [optionId];
  return has ? mine.filter((id) => id !== optionId) : [...mine, optionId];
}

// The card as it will be once the server takes your vote.
export function withMyVote(poll: Poll, meId: Id, next: Id[]): Poll {
  const before = new Set(poll.myOptionIds ?? []);
  const after = new Set(next);
  const options = poll.options.map((o) => {
    const delta = (after.has(o.id) ? 1 : 0) - (before.has(o.id) ? 1 : 0);
    if (!delta) return o;
    const voterIds = o.voterIds && (delta > 0 ? [...o.voterIds.filter((v) => v !== meId), meId] : o.voterIds.filter((v) => v !== meId));
    return { ...o, count: Math.max(0, o.count + delta), ...(voterIds ? { voterIds } : {}) };
  });
  const voters = poll.voters + (after.size > 0 ? 1 : 0) - (before.size > 0 ? 1 : 0);
  return { ...poll, options, voters: Math.max(0, voters), myOptionIds: [...next].sort((a, b) => a - b) };
}

// A copy from an event has no myOptionIds; the one we hold keeps ours.
export function mergePoll(prev: Poll | undefined, next: Poll): Poll {
  return next.myOptionIds === undefined && prev?.myOptionIds !== undefined ? { ...next, myOptionIds: prev.myOptionIds } : next;
}

// Share of the people who voted, rounded.
export const percent = (count: number, voters: number) => (voters > 0 ? Math.round((count / voters) * 100) : 0);

export type Outcome = 'winner' | 'tie' | 'none';
export function outcome(poll: Pick<Poll, 'winners' | 'closed' | 'voters'>): Outcome | null {
  if (!poll.closed) return null;
  if (!poll.winners.length) return 'none';
  return poll.winners.length > 1 ? 'tie' : 'winner';
}

// Voters shown as avatars under an option: up to five, then "+n".
export function voterFaces(ids: Id[] | undefined, max = 5): { shown: Id[]; more: number } {
  const all = ids ?? [];
  return { shown: all.slice(0, max), more: Math.max(0, all.length - max) };
}

// What an edit starts from: the words of a post whose content also has its poll as text. A post with
// only a poll can be saved with no words.
export function editableText(p: { content: string; parts?: Part[] }): { initialContent: string; canSubmitEmpty?: boolean } {
  const [part, ...more] = p.parts ?? [];
  return part?.type === 'poll' && !more.length ? { initialContent: part.text ?? '', canSubmitEmpty: true } : { initialContent: p.content };
}

// The poll a post's menu can close: open, and yours or you're an admin.
export function closablePoll(parts: readonly { type: string; pollId?: Id }[] | undefined, polls: Record<Id, Poll>, meId: Id | undefined, admin: boolean): Id | null {
  const id = parts?.find((p) => p.type === 'poll')?.pollId;
  const poll = id === undefined ? undefined : polls[id];
  if (!poll || poll.closed || meId === undefined) return null;
  return poll.creator === meId || admin ? poll.id : null;
}
