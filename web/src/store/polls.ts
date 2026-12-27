import { api, ApiError } from '../api/client.ts';
import type { Id, Poll } from '../api/types.ts';
import { t as tr } from '../i18n/index.ts';
import { nextChoice, withMyVote } from '../lib/polls.ts';
import { errorMessage, toast } from './actions.ts';
import { getState, setState } from './store.ts';

// Polls on cards. Votes show at once and are rolled back if the server refuses them; the counts
// everyone sees come back on poll.updated.

const put = (p: Poll) => setState((s) => ({ ...s, polls: { ...s.polls, [p.id]: p } }));

const loading = new Map<Id, Promise<Poll | null>>();

export function loadPoll(id: Id, force = false): Promise<Poll | null> {
  const held = getState().polls[id];
  if (held && held.myOptionIds !== undefined && !force) return Promise.resolve(held);
  const running = loading.get(id);
  if (running) return running;
  const p = api.poll(id).then((poll) => {
    put(poll);
    return poll;
  }).finally(() => loading.delete(id));
  loading.set(id, p);
  return p;
}

// A tap on an option.
export async function vote(pollId: Id, optionId: Id): Promise<boolean> {
  const s = getState();
  const before = s.polls[pollId];
  const me = s.me?.id;
  if (!before || me === undefined || before.closed) return false;
  const next = nextChoice(before, before.myOptionIds ?? [], optionId);
  put(withMyVote(before, me, next));
  try {
    put(await api.votePoll(pollId, next));
    return true;
  } catch (e) {
    if (e instanceof ApiError && e.status === 409) {
      toast({ tone: 'info', message: tr('polls.hasClosed') });
      void loadPoll(pollId, true).catch(() => put({ ...before, closed: true }));
      return false;
    }
    put(before);
    toast({ tone: 'error', message: tr('polls.couldntSaveVote') });
    return false;
  }
}

export async function closePoll(pollId: Id): Promise<void> {
  try {
    put(await api.closePoll(pollId));
  } catch (e) {
    toast({ tone: 'error', message: errorMessage(e) });
  }
}
