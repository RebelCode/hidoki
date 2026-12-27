import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api/client.ts';
import { afterEdit, derivesFrom, draftKey, forgetDrafts, startDraft, type SummaryDraft } from './summaryDraft.ts';

const DRAFT = 'The team picked Friday for the release. Dana owns the changelog.';

function deferred() {
  let resolve!: (v: string) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<string>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// The close dialog's box: what the person typed, what the draft put there, and the phases it went through.
function box(initial = '') {
  const state = { text: initial, phases: [] as string[], draft: { phase: 'off', text: '' } as SummaryDraft };
  const io = {
    typed: () => state.text,
    fill: vi.fn((t: string) => void (state.text = t)),
    set: vi.fn((d: SummaryDraft) => {
      state.draft = d;
      state.phases.push(d.phase);
    }),
  };
  return { state, io };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => forgetDrafts());

describe('close dialog summary draft', () => {
  it('fills the box when the draft arrives and nobody has typed', async () => {
    const d = deferred();
    const { state, io } = box();
    startDraft(draftKey(1, 5), () => d.promise, io);
    expect(state.draft.phase).toBe('writing');
    d.resolve(DRAFT);
    await flush();
    expect(state.text).toBe(DRAFT);
    expect(state.draft).toEqual({ phase: 'kept', text: DRAFT });
  });

  it('a skip while the draft is on its way sticks: the draft that arrives later fills nothing', async () => {
    const d = deferred();
    const { state, io } = box();
    const run = startDraft(draftKey(1, 5), () => d.promise, io);
    run.cancel();
    d.resolve(DRAFT);
    await flush();
    expect(io.fill).not.toHaveBeenCalled();
    expect(state.text).toBe('');
    expect(state.phases).toEqual(['writing']);
  });

  it('typing and then clearing the box before the draft arrives still cancels it', async () => {
    const d = deferred();
    const { state, io } = box();
    const run = startDraft(draftKey(1, 5), () => d.promise, io);
    // What the dialog does on each keystroke while writing: cancel the run and drop the draft.
    let draft = state.draft;
    draft = afterEdit(draft, 'x');
    run.cancel();
    draft = afterEdit(draft, '');
    expect(draft.phase).toBe('skipped');
    state.text = '';
    d.resolve(DRAFT);
    await flush();
    expect(io.fill).not.toHaveBeenCalled();
    expect(state.text).toBe('');
  });

  it('closing the dialog aborts the request, so the server can stop the model and free the turn', async () => {
    const d = deferred();
    let seen: AbortSignal | undefined;
    const { io } = box();
    const run = startDraft(draftKey(1, 5), (signal) => {
      seen = signal;
      return d.promise;
    }, io);
    expect(seen?.aborted).toBe(false);
    run.cancel();
    expect(seen?.aborted).toBe(true);
    d.reject(new ApiError(0, 'aborted', 'Cancelled'));
    await flush();
    expect(io.set).toHaveBeenCalledTimes(1);
  });

  it('reopening the dialog on the same thread uses the draft that already arrived instead of asking again', async () => {
    const fetchDraft = vi.fn(async () => DRAFT);
    const first = box();
    startDraft(draftKey(1, 5), fetchDraft, first.io);
    await flush();
    const again = box();
    startDraft(draftKey(1, 5), fetchDraft, again.io);
    expect(fetchDraft).toHaveBeenCalledTimes(1);
    expect(again.state.text).toBe(DRAFT);
    expect(again.state.draft).toEqual({ phase: 'kept', text: DRAFT });
    startDraft(draftKey(1, 6), fetchDraft, box().io);
    expect(fetchDraft, 'a new post in the thread asks afresh').toHaveBeenCalledTimes(2);
    startDraft(draftKey(2, 5), fetchDraft, box().io);
    expect(fetchDraft, 'another thread asks for its own').toHaveBeenCalledTimes(3);
  });

  it('a draft that was cancelled is not cached, so the next open asks again', async () => {
    const d = deferred();
    const fetchDraft = vi.fn(() => d.promise);
    startDraft(draftKey(1, 5), fetchDraft, box().io).cancel();
    d.reject(new ApiError(0, 'aborted', 'Cancelled'));
    await flush();
    startDraft(draftKey(1, 5), fetchDraft, box().io);
    expect(fetchDraft).toHaveBeenCalledTimes(2);
  });

  it('a 429 reads as unavailable right now, not as a failure', async () => {
    const busy = box();
    startDraft(draftKey(1, 5), async () => {
      throw new ApiError(429, 'rate_limited', 'A summary or butler request is still running');
    }, busy.io);
    await flush();
    expect(busy.state.draft.phase).toBe('unavailable');
    const broken = box();
    startDraft(draftKey(2, 5), async () => {
      throw new ApiError(503, 'busy', "The summary couldn't be written");
    }, broken.io);
    await flush();
    expect(broken.state.draft.phase).toBe('failed');
  });

  it('a draft that lands after the person typed leaves their text alone', async () => {
    const d = deferred();
    const { state, io } = box();
    startDraft(draftKey(1, 5), () => d.promise, io);
    state.text = 'We decided Friday';
    d.resolve(DRAFT);
    await flush();
    expect(io.fill).not.toHaveBeenCalled();
    expect(state.draft.phase).toBe('skipped');
  });
});

describe('posting as the summary', () => {
  const kept: SummaryDraft = { phase: 'kept', text: DRAFT };

  it('an edit of the draft is still the summary', () => {
    expect(afterEdit(kept, `${DRAFT} Lee books the window.`)).toBe(kept);
    expect(afterEdit(kept, DRAFT.replace('Friday', 'Monday'))).toBe(kept);
  });

  it('emptying the box makes what is written next the person\'s own conclusion', () => {
    const emptied = afterEdit(kept, '');
    expect(emptied.phase).toBe('skipped');
    expect(afterEdit(emptied, 'We shipped it.').phase).toBe('skipped');
    expect(afterEdit(emptied, DRAFT).phase, 'it does not come back').toBe('skipped');
  });

  it('replacing the whole draft in one go drops the summary mark', () => {
    expect(afterEdit(kept, 'W').phase).toBe('skipped');
    expect(afterEdit(kept, 'We are shipping on Monday instead.').phase).toBe('skipped');
  });

  it('derivesFrom wants a run of the draft, not a stray word', () => {
    expect(derivesFrom(DRAFT, 'Dana owns')).toBe(false);
    expect(derivesFrom(DRAFT, 'Note: Dana owns the changelog.')).toBe(true);
    expect(derivesFrom('Ship it.', 'Ship it. Today.')).toBe(true);
    expect(derivesFrom(DRAFT, '   ')).toBe(false);
  });
});
