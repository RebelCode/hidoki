import { ApiError } from '../api/client.ts';
import type { Id } from '../api/types.ts';

// What the model drafted for the thread being closed. It is fetched when the close dialog opens and
// fills the box only while the person hasn't typed; skipping it, or a failure, leaves the plain
// conclusion box. 'kept' means the box still holds the draft or the person's edit of it, so it is
// posted as the summary. 'unavailable' is the server saying not now (a summary already running, or
// the butler's budget spent), which isn't a failure of this thread.
export type SummaryPhase = 'off' | 'writing' | 'kept' | 'skipped' | 'failed' | 'unavailable';
export type SummaryDraft = { phase: SummaryPhase; text: string };

export const DRAFT_OFF: SummaryDraft = { phase: 'off', text: '' };
const SKIPPED: SummaryDraft = { phase: 'skipped', text: '' };

// Drafts that came back this session, by thread and the last post they saw, so opening the dialog again
// doesn't spend another ask. A new post in the thread asks afresh.
const arrived = new Map<string, string>();
export const draftKey = (threadId: Id, lastObjIndex: number) => `${threadId}:${lastObjIndex}`;
export const forgetDrafts = () => arrived.clear();

export interface DraftIO {
  typed: () => string;
  fill: (text: string) => void;
  set: (draft: SummaryDraft) => void;
}

export interface DraftRun {
  // The person skipped or started their own conclusion, or the dialog closed: the request is aborted, so
  // the server stops the model and frees the person's turn, and whatever comes back touches nothing.
  cancel: () => void;
}

export function startDraft(key: string, fetchDraft: (signal: AbortSignal) => Promise<string>, io: DraftIO): DraftRun {
  let cancelled = false;
  const land = (text: string) => {
    // A person who started typing their own conclusion keeps it.
    if (io.typed().trim()) io.set(SKIPPED);
    else {
      io.fill(text);
      io.set({ phase: 'kept', text });
    }
  };
  const cached = arrived.get(key);
  if (cached !== undefined) {
    land(cached);
    return { cancel: () => {} };
  }
  const ctrl = new AbortController();
  io.set({ phase: 'writing', text: '' });
  fetchDraft(ctrl.signal).then(
    (text) => {
      arrived.set(key, text);
      if (!cancelled) land(text);
    },
    (err) => {
      if (!cancelled) io.set({ phase: err instanceof ApiError && err.status === 429 ? 'unavailable' : 'failed', text: '' });
    },
  );
  return {
    cancel: () => {
      cancelled = true;
      ctrl.abort();
    },
  };
}

// The text still comes from the draft while it keeps a run of the draft's words; select-all and type,
// or clear the box and write afresh, and it's the person's own conclusion.
const RUN = 12;
export function derivesFrom(draft: string, text: string): boolean {
  if (!text.trim() || !draft) return false;
  const n = Math.min(RUN, draft.length);
  const runs = new Set<string>();
  for (let i = 0; i + n <= draft.length; i++) runs.add(draft.slice(i, i + n));
  for (let i = 0; i + n <= text.length; i++) if (runs.has(text.slice(i, i + n))) return true;
  return false;
}

// What an edit in the box does: typing before the draft arrives cancels it, and text that no longer
// comes from the draft is no longer posted as the summary. Neither comes back.
export function afterEdit(draft: SummaryDraft, text: string): SummaryDraft {
  if (draft.phase === 'writing') return SKIPPED;
  if (draft.phase === 'kept' && !derivesFrom(draft.text, text)) return SKIPPED;
  return draft;
}
