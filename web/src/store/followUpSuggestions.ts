import { api, ApiError } from '../api/client.ts';
import type { FollowUp, FollowUpSuggestion, FollowUpSuggestionInput, Id } from '../api/types.ts';
import { butlerOn } from '../lib/ai.ts';
import { localDay } from '../lib/laterTimes.ts';
import { openFollowUpDialog } from '../ui/followUpBus.ts';
import { errorMessage } from './actions.ts';
import { putFollowUp, removeFollowUp } from './followUps.ts';
import type { State, SuggestionError, SuggestionRow, SuggestionsCard } from './state.ts';
import { getState, setState } from './store.ts';

// Suggested follow-ups (POST /follow-up-suggestions). The AI only suggests: each row becomes a
// follow-up when the person chooses Create, through the same API as "Create follow-up…". The card
// lives in memory for its thread or conversation; nothing here is persisted or synced.

export const UNDO_MS = 10_000;
export const EMPTY_CLOSE_MS = 8_000;

export const cardKey = (input: FollowUpSuggestionInput) => (input.threadId != null ? 't' + input.threadId : 'c' + input.conversationId);

// Who sees "Suggest follow-ups": the server offers the AI to this person, the workspace has it on, they're a member (not a
// guest), and for a thread its channel isn't archived. The same rules the server checks.
export function canSuggest(s: Pick<State, 'butler' | 'workspaces' | 'wsId' | 'channels'>, place: { channelId?: Id | null } = {}): boolean {
  if (!butlerOn(s)) return false;
  const role = s.workspaces.find((w) => w.id === s.wsId)?.role;
  if (!role || role === 'GUEST') return false;
  if (place.channelId != null && s.channels[place.channelId]?.archived) return false;
  return true;
}

const running = new Map<string, AbortController>();
const timers = new Map<string, ReturnType<typeof setTimeout>>();

function setCard(key: string, fn: (c: SuggestionsCard | undefined) => SuggestionsCard | undefined): void {
  setState((s) => {
    const next = fn(s.followUpSuggestions[key]);
    const all = { ...s.followUpSuggestions };
    if (next) all[key] = next;
    else delete all[key];
    return { ...s, followUpSuggestions: all };
  });
}

function setRow(key: string, rowKey: string, fn: (r: SuggestionRow) => SuggestionRow | null): void {
  setCard(key, (c) => {
    if (!c) return c;
    const rows = c.rows.flatMap((r) => (r.key === rowKey ? (fn(r) ?? []) : [r]));
    // Every row created or skipped: the card closes itself.
    return c.status === 'ready' && c.found && rows.length === 0 ? undefined : { ...c, rows };
  });
}

function later(id: string, ms: number, fn: () => void): void {
  clearTimeout(timers.get(id));
  timers.set(id, setTimeout(() => {
    timers.delete(id);
    fn();
  }, ms));
}

function clearTimers(key: string): void {
  for (const [id, timer] of timers) {
    if (id === key || id.startsWith(key + ':')) {
      clearTimeout(timer);
      timers.delete(id);
    }
  }
}

export function errorKind(e: unknown): SuggestionError {
  if (e instanceof ApiError) {
    if (e.code === 'network' || e.status === 0) return 'offline';
    if (e.code === 'ai_off') return 'aiOff';
    if (e.status === 404) return 'noModel';
    if (e.status === 429) return e.reason === 'daily_limit' ? 'limit' : 'busy';
    if (e.status === 403) return 'noAccess';
  }
  return 'failed';
}

const isOffline = () => typeof navigator !== 'undefined' && navigator.onLine === false;

// Asks for suggestions. The card shows at once in its loading state; a new ask replaces the card.
export async function suggestFollowUps(input: FollowUpSuggestionInput): Promise<void> {
  const key = cardKey(input);
  running.get(key)?.abort();
  clearTimers(key);
  const place = input.threadId != null ? 'thread' : 'conversation';
  if (isOffline()) {
    setCard(key, () => ({ place, status: 'error', rows: [], found: null, error: 'offline', input }));
    return;
  }
  const ctrl = new AbortController();
  running.set(key, ctrl);
  setCard(key, () => ({ place, status: 'loading', rows: [], found: null, input }));
  try {
    const found = await api.suggestFollowUps(input, ctrl.signal);
    if (ctrl.signal.aborted) return;
    const rows: SuggestionRow[] = found.map((f, i) => ({ ...f, key: `${f.source.type}:${f.source.id}:${i}`, status: 'open' }));
    setCard(key, () => ({ place, status: 'ready', rows, found: rows.length, input }));
    if (!rows.length) later(key, EMPTY_CLOSE_MS, () => setCard(key, (c) => (c?.status === 'ready' && !c.rows.length ? undefined : c)));
  } catch (e) {
    if (ctrl.signal.aborted || (e instanceof ApiError && e.code === 'aborted')) return;
    const kind = errorKind(e);
    // The server has no model any more: hide the item until the next load.
    if (kind === 'noModel') setState((s) => ({ ...s, butler: false }));
    setCard(key, () => ({ place, status: 'error', rows: [], found: null, error: kind, input }));
  } finally {
    if (running.get(key) === ctrl) running.delete(key);
  }
}

// Cancel while loading, × or Escape: the request stops and the card goes.
export function dismissSuggestions(key: string): void {
  running.get(key)?.abort();
  running.delete(key);
  clearTimers(key);
  setCard(key, () => undefined);
}

export function skipSuggestion(key: string, rowKey: string): void {
  setRow(key, rowKey, () => null);
}

// A suggestion with a person and a usable due day is created at once. One with nobody to assign, or
// a due day that has gone by, opens the "Create follow-up" form filled in, and counts only once saved.
export function needsForm(row: FollowUpSuggestion, today = localDay(Date.now() / 1000)): boolean {
  return row.assigneeId == null || (row.dueDate != null && row.dueDate < today);
}

function created(key: string, rowKey: string, f: FollowUp): void {
  setRow(key, rowKey, (r) => ({ ...r, status: 'created', created: f, error: undefined }));
  // Undo is offered for 10 seconds, then the row goes.
  later(`${key}:${rowKey}`, UNDO_MS, () => setRow(key, rowKey, (r) => (r.status === 'created' ? null : r)));
}

export function editSuggestion(key: string, rowKey: string, place: { channelId?: Id; conversationId?: Id; author?: Id | null }): void {
  const row = getState().followUpSuggestions[key]?.rows.find((r) => r.key === rowKey);
  if (!row || row.sourceGone) return;
  openFollowUpDialog({
    mode: 'create', target: row.source.type, id: row.source.id, author: place.author ?? null, channelId: place.channelId, conversationId: place.conversationId,
    prefill: { note: row.text, dueOn: row.dueDate && row.dueDate >= localDay(Date.now() / 1000) ? row.dueDate : null, assigneeId: row.assigneeId },
    source: 'suggestion',
    onCreated: (f) => created(key, rowKey, f),
  });
}

export async function createSuggestion(key: string, rowKey: string, place: { channelId?: Id; conversationId?: Id; author?: Id | null }): Promise<boolean> {
  const row = getState().followUpSuggestions[key]?.rows.find((r) => r.key === rowKey);
  if (!row || row.status !== 'open' || row.sourceGone) return false;
  if (needsForm(row)) {
    editSuggestion(key, rowKey, place);
    return false;
  }
  setRow(key, rowKey, (r) => ({ ...r, status: 'creating', error: undefined }));
  try {
    const f = await api.createFollowUp({
      targetType: row.source.type, targetId: row.source.id, assigneeId: row.assigneeId!, dueOn: row.dueDate, note: row.text, source: 'suggestion',
    });
    putFollowUp(f);
    created(key, rowKey, f);
    return true;
  } catch (e) {
    const gone = e instanceof ApiError && e.status === 404;
    const deleted = gone && sourceDeleted(row);
    setRow(key, rowKey, (r) => ({
      ...r, status: 'open', sourceGone: deleted,
      error: deleted ? undefined : gone ? 'noAccess' : errorMessage(e),
    }));
    return false;
  }
}

// The post is known to be deleted when the open thread or conversation shows it deleted (or not at all).
function sourceDeleted(row: FollowUpSuggestion): boolean {
  const s = getState();
  if (row.source.type === 'thread') return !s.threads[row.source.id];
  const lists = row.source.type === 'comment' ? Object.values(s.comments) : Object.values(s.messages);
  for (const list of lists) {
    const found = list.items.find((p) => p.id === row.source.id);
    if (found) return !!found.deleted;
  }
  return false;
}

export async function undoSuggestion(key: string, rowKey: string): Promise<void> {
  const row = getState().followUpSuggestions[key]?.rows.find((r) => r.key === rowKey);
  if (!row?.created) return;
  clearTimeout(timers.get(`${key}:${rowKey}`));
  timers.delete(`${key}:${rowKey}`);
  const done = await removeFollowUp(row.created);
  if (done) setRow(key, rowKey, (r) => ({ ...r, status: 'open', created: undefined }));
}

export function retrySuggestions(key: string): void {
  const card = getState().followUpSuggestions[key];
  if (card) void suggestFollowUps(card.input);
}
