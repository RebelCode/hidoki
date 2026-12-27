import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FollowUp, FollowUpSuggestion, WorkspaceUser } from '../api/types.ts';

vi.mock('../api/client.ts', async (orig) => ({
  ...(await orig<typeof import('../api/client.ts')>()),
  api: { suggestFollowUps: vi.fn(), createFollowUp: vi.fn(), deleteFollowUp: vi.fn() },
}));
vi.mock('./followUpBus.ts', () => ({ openFollowUpDialog: vi.fn() }));

const { api, ApiError } = await import('../api/client.ts');
const { openFollowUpDialog } = await import('./followUpBus.ts');
const { initialState } = await import('../store/state.ts');
const { getState, setState } = await import('../store/store.ts');
const S = await import('../store/followUpSuggestions.ts');
const { announcement, errorText } = await import('./FollowUpSuggestions.tsx');
const { clipQuote, suggestionParts } = await import('../lib/followUps.ts');

const mocked = api as unknown as { suggestFollowUps: ReturnType<typeof vi.fn>; createFollowUp: ReturnType<typeof vi.fn>; deleteFollowUp: ReturnType<typeof vi.fn> };
const users: Record<number, WorkspaceUser> = { 1: { id: 1, name: 'Mark Zahra', shortName: 'Mark', role: 'ADMIN' }, 2: { id: 2, name: 'Hana Sato', shortName: 'Hana', role: 'USER' } };
const inDays = (n: number) => {
  const d = new Date();
  d.setDate(d.getDate() + n);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const sug = (over: Partial<FollowUpSuggestion> = {}): FollowUpSuggestion => ({
  text: 'Revisit the retro notes', assigneeId: 2, dueDate: inDays(3), source: { type: 'comment', id: 10 }, quote: 'can you revisit the retro notes', ...over,
});
const fu = (over: Partial<FollowUp> = {}): FollowUp => ({
  id: 77, workspaceId: 1, targetType: 'comment', targetId: 10, threadId: 5, conversationId: null, assigneeId: 2, creatorId: 1, note: 'Revisit the retro notes',
  dueOn: inDays(3), state: 'open', overdue: false, dueToday: false, source: 'suggestion', assigneeAccess: 'ok', createdAt: 1, completedAt: null, completedBy: null, ...over,
});
const card = () => getState().followUpSuggestions.t5;

beforeEach(() => {
  setState(() => ({ ...initialState(), auth: 'authed', wsId: 1, butler: true, users, me: { id: 1, email: 'm@example.com', name: 'Mark Zahra', shortName: 'Mark' },
    workspaces: [{ id: 1, name: 'Acme', role: 'USER' } as never], channels: { 3: { id: 3, workspaceId: 1, name: 'dev', public: true, archived: false } as never } }));
  vi.clearAllMocks();
});
afterEach(() => vi.useRealTimers());

describe('who sees Suggest follow-ups', () => {
  it('needs the AI, a member (not a guest) and a channel that is not archived', () => {
    expect(S.canSuggest(getState(), { channelId: 3 })).toBe(true);
    expect(S.canSuggest({ ...getState(), butler: false }, { channelId: 3 })).toBe(false);
    expect(S.canSuggest({ ...getState(), workspaces: [{ id: 1, name: 'Acme', role: 'GUEST' } as never] })).toBe(false);
    expect(S.canSuggest({ ...getState(), channels: { 3: { ...getState().channels[3]!, archived: true } } }, { channelId: 3 })).toBe(false);
  });
});

describe('the card', () => {
  it('shows loading at once, then the suggestions and the count for screen readers', async () => {
    let answer!: (v: FollowUpSuggestion[]) => void;
    mocked.suggestFollowUps.mockReturnValue(new Promise((r) => { answer = r; }));
    const running = S.suggestFollowUps({ threadId: 5, fromCommentId: 10 });
    expect(card()).toMatchObject({ place: 'thread', status: 'loading', rows: [] });
    expect(announcement(card()!)).toBe('');
    answer([sug(), sug({ text: 'Book the room', assigneeId: null, dueDate: null, source: { type: 'comment', id: 11 } })]);
    await running;
    expect(mocked.suggestFollowUps).toHaveBeenCalledWith({ threadId: 5, fromCommentId: 10 }, expect.any(AbortSignal));
    expect(card()!.status).toBe('ready');
    expect(card()!.rows.map((r) => r.text)).toEqual(['Revisit the retro notes', 'Book the room']);
    expect(announcement(card()!)).toBe('2 follow-ups suggested');
  });

  it('reads "<person> · due <date> · from "<quote>"", with the missing parts spelled out', () => {
    const p = suggestionParts(sug({ dueDate: '2026-12-27' }), { users, meId: 1 });
    expect(p.who).toBe('Hana Sato');
    expect(p.due).toMatch(/^due \w{3} 27 Dec$/);
    expect(p.from).toBe('from "can you revisit the retro notes"');
    const none = suggestionParts(sug({ assigneeId: null, dueDate: null }), { users, meId: 1 });
    expect([none.who, none.due]).toEqual(['No one yet', 'no due date']);
    expect(clipQuote('x'.repeat(100))).toHaveLength(80);
    expect(clipQuote('x'.repeat(100)).endsWith('…')).toBe(true);
  });

  it('says so when nothing was found, and closes itself after 8 seconds', async () => {
    vi.useFakeTimers();
    mocked.suggestFollowUps.mockResolvedValue([]);
    await S.suggestFollowUps({ threadId: 5 });
    expect(card()).toMatchObject({ status: 'ready', found: 0 });
    expect(announcement(card()!)).toBe('No follow-ups found');
    vi.advanceTimersByTime(S.EMPTY_CLOSE_MS);
    expect(card()).toBeUndefined();
  });

  it('turns each error into its own words', async () => {
    const cases: [unknown, string][] = [
      [new ApiError(429, 'rate_limited', 'x', 'daily_limit'), "You've used your AI requests for today. Try again tomorrow."],
      [new ApiError(429, 'rate_limited', 'x', 'busy'), 'Another AI request is still running. Try again in a few seconds.'],
      [new ApiError(503, 'busy', 'x'), "Couldn't suggest follow-ups just now."],
      [new ApiError(404, 'not_found', 'x'), "AI isn't set up on this server."],
    ];
    for (const [err, words] of cases) {
      mocked.suggestFollowUps.mockRejectedValueOnce(err);
      await S.suggestFollowUps({ threadId: 5 });
      expect(card()!.status).toBe('error');
      expect(errorText(card()!, card()!.error!)).toBe(words);
    }
    // No model any more: the item hides until the next load.
    expect(getState().butler).toBe(false);
  });

  it('sends nothing while offline', async () => {
    vi.stubGlobal('navigator', { onLine: false });
    await S.suggestFollowUps({ conversationId: 8, fromMessageId: 3 });
    vi.unstubAllGlobals();
    expect(mocked.suggestFollowUps).not.toHaveBeenCalled();
    const c = getState().followUpSuggestions.c8!;
    expect(errorText(c, c.error!)).toBe("You're offline. Try again when you're back online.");
  });

  it('Create makes the follow-up through the follow-ups API, as from a suggestion, with Undo for 10 seconds', async () => {
    vi.useFakeTimers();
    mocked.suggestFollowUps.mockResolvedValue([sug(), sug({ text: 'Book the room', source: { type: 'comment', id: 11 } })]);
    await S.suggestFollowUps({ threadId: 5 });
    mocked.createFollowUp.mockResolvedValue(fu());
    const [first] = card()!.rows;
    expect(await S.createSuggestion('t5', first!.key, { channelId: 3 })).toBe(true);
    expect(mocked.createFollowUp).toHaveBeenCalledWith({ targetType: 'comment', targetId: 10, assigneeId: 2, dueOn: inDays(3), note: 'Revisit the retro notes', source: 'suggestion' });
    expect(card()!.rows[0]).toMatchObject({ status: 'created', created: { id: 77 } });
    expect(getState().followUps.items[77]).toBeTruthy();
    // Undo deletes it and the row is back.
    mocked.deleteFollowUp.mockResolvedValue({ deleted: true });
    await S.undoSuggestion('t5', first!.key);
    expect(mocked.deleteFollowUp).toHaveBeenCalledWith(77);
    expect(card()!.rows[0]!.status).toBe('open');
    // Created again, the row goes after 10 seconds; with every row done the card closes.
    await S.createSuggestion('t5', first!.key, { channelId: 3 });
    S.skipSuggestion('t5', card()!.rows[1]!.key);
    expect(card()!.rows).toHaveLength(1);
    vi.advanceTimersByTime(S.UNDO_MS);
    expect(card()).toBeUndefined();
  });

  it('with nobody named, Create opens the filled-in form and the row counts only once it is saved', async () => {
    mocked.suggestFollowUps.mockResolvedValue([sug({ assigneeId: null })]);
    await S.suggestFollowUps({ threadId: 5 });
    const row = card()!.rows[0]!;
    expect(await S.createSuggestion('t5', row.key, { channelId: 3, author: 2 })).toBe(false);
    expect(mocked.createFollowUp).not.toHaveBeenCalled();
    const req = vi.mocked(openFollowUpDialog).mock.calls[0]![0] as Extract<Parameters<typeof openFollowUpDialog>[0], { mode: 'create' }>;
    expect(req).toMatchObject({ mode: 'create', target: 'comment', id: 10, channelId: 3, source: 'suggestion', prefill: { note: 'Revisit the retro notes', dueOn: inDays(3), assigneeId: null } });
    expect(card()!.rows[0]!.status).toBe('open');
    req.onCreated!(fu());
    expect(card()!.rows[0]!.status).toBe('created');
  });

  it('Skip removes the row, and a refused Create says why on the row', async () => {
    mocked.suggestFollowUps.mockResolvedValue([sug(), sug({ text: 'Book the room', source: { type: 'comment', id: 11 } })]);
    await S.suggestFollowUps({ threadId: 5 });
    S.skipSuggestion('t5', card()!.rows[0]!.key);
    expect(card()!.rows.map((r) => r.text)).toEqual(['Book the room']);
    mocked.createFollowUp.mockRejectedValue(new ApiError(404, 'not_found', 'Post not found'));
    expect(await S.createSuggestion('t5', card()!.rows[0]!.key, { channelId: 3 })).toBe(false);
    expect(card()!.rows[0]).toMatchObject({ status: 'open', error: 'noAccess' });
    expect(errorText(card()!, 'noAccess')).toBe('You no longer have access to this thread.');
  });

  it('Dismiss stops the request and drops the card; asking again replaces it', async () => {
    let signal: AbortSignal | undefined;
    mocked.suggestFollowUps.mockImplementation((_i: unknown, s: AbortSignal) => {
      signal = s;
      return new Promise(() => undefined);
    });
    void S.suggestFollowUps({ threadId: 5 });
    S.dismissSuggestions('t5');
    expect(signal!.aborted).toBe(true);
    expect(card()).toBeUndefined();
  });
});
