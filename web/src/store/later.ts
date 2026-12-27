import { api, ApiError } from '../api/client.ts';
import type { Id, SavedItem, SavedPatch, SavedState, SavedTargetType } from '../api/types.ts';
import { t as tr } from '../i18n/index.ts';
import { laterLabel } from '../lib/laterTimes.ts';
import { errorMessage, toast, undoToast } from './actions.ts';
import { savedKey, upsertThread, type State } from './state.ts';
import { getState, setState } from './store.ts';

// Saved as a Later list, and Remind me. The server is the source of truth and tells every device
// about each change (saved_item.updated and .deleted). These change the list at once, call the
// server, and put back what was there if it refuses.

export interface SavedTarget {
  type: SavedTargetType;
  id: Id;
  threadId?: Id | null;
  conversationId?: Id | null;
}

const keyOf = (t: SavedTarget) => savedKey(t.type, t.id);

export const savedItemOf = (s: State, t: SavedTarget): SavedItem | undefined => {
  const item = s.savedItems.items[keyOf(t)];
  if (item) return item;
  // A thread starred before Saved had details, or before Saved has loaded, is still saved.
  const thread = t.type === 'thread' ? s.threads[t.id] : undefined;
  if (thread?.starred) {
    return { targetType: 'thread', targetId: t.id, threadId: t.id, conversationId: null, state: 'open', dueAt: null, remindAt: null, savedAt: thread.lastUpdatedAt, completedAt: null, thread };
  }
  return undefined;
};

// What the list shows while the server answers: the post from what this device already has.
function draftItem(s: State, t: SavedTarget): SavedItem {
  const threadId = t.type === 'thread' ? t.id : t.threadId ?? null;
  const conversationId = t.type === 'message' ? t.conversationId ?? null : null;
  const comment = t.type === 'comment' && threadId != null ? s.comments[threadId]?.items.find((c) => c.id === t.id) : undefined;
  const message = t.type === 'message' && conversationId != null ? s.messages[conversationId]?.items.find((m) => m.id === t.id) : undefined;
  return {
    targetType: t.type, targetId: t.id, threadId, conversationId, state: 'open', dueAt: null, remindAt: null, remindedAt: null,
    savedAt: Math.floor(Date.now() / 1000), completedAt: null,
    ...(threadId != null && s.threads[threadId] ? { thread: s.threads[threadId] } : {}),
    ...(comment ? { comment } : {}),
    ...(message ? { message } : {}),
    ...(conversationId != null && s.conversations[conversationId] ? { conversation: s.conversations[conversationId] } : {}),
  };
}

function put(item: SavedItem): void {
  setState((s) => {
    const key = savedKey(item.targetType, item.targetId);
    let next: State = { ...s, savedItems: { ...s.savedItems, items: { ...s.savedItems.items, [key]: { ...s.savedItems.items[key], ...item } } } };
    const th = item.targetType === 'thread' ? next.threads[item.targetId] : undefined;
    if (th && !th.starred) next = upsertThread(next, { ...th, starred: true });
    return next;
  });
}

function drop(t: SavedTarget): void {
  setState((s) => {
    const key = keyOf(t);
    let next = s;
    if (s.savedItems.items[key]) {
      const items = { ...s.savedItems.items };
      delete items[key];
      next = { ...s, savedItems: { ...s.savedItems, items } };
    }
    const th = t.type === 'thread' ? next.threads[t.id] : undefined;
    if (th?.starred) next = upsertThread(next, { ...th, starred: false });
    return next;
  });
}

const loading: Partial<Record<SavedState, Promise<void>>> = {};

async function allSaved(ws: Id, state: SavedState): Promise<SavedItem[]> {
  const got: SavedItem[] = [];
  let cursor: string | undefined;
  do {
    const page = await api.savedItems(ws, state, cursor);
    got.push(...page.data);
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  return got;
}

// The due dates, reminders and state of saved items, for putting them back later. Until Saved has been
// opened this device doesn't have them, so they're read from the server. complete is false when that failed.
export async function savedDetails(s: State, keys: string[]): Promise<{ found: Map<string, SavedItem>; complete: boolean }> {
  const found = new Map<string, SavedItem>();
  for (const k of keys) if (s.savedItems.items[k]) found.set(k, s.savedItems.items[k]);
  if (found.size === keys.length) return { found, complete: true };
  const ws = s.wsId;
  if (ws === null) return { found, complete: false };
  try {
    const wanted = new Set(keys);
    for (const i of (await Promise.all([allSaved(ws, 'open'), allSaved(ws, 'completed')])).flat()) {
      const k = savedKey(i.targetType, i.targetId);
      if (wanted.has(k) && !found.has(k)) found.set(k, i);
    }
    return { found, complete: true };
  } catch {
    return { found, complete: false };
  }
}

// What puts a saved item back. The server refuses a reminder that isn't in the future.
export const savedPatchOf = (i: SavedItem): SavedPatch => ({
  state: i.state, dueAt: i.dueAt, remindAt: i.remindAt && i.remindAt > Date.now() / 1000 + 60 ? i.remindAt : null,
});

export function loadSavedItems(ws: Id, state: SavedState = 'open', force = false): Promise<void> {
  const st = getState().savedItems;
  if (!force && (st[state] === 'ready' || loading[state])) return loading[state] ?? Promise.resolve();
  setState((s) => ({ ...s, savedItems: { ...s.savedItems, [state]: s.savedItems[state] === 'ready' ? 'ready' : 'loading', error: undefined } }));
  const run = (async () => {
    try {
      const got = await allSaved(ws, state);
      if (getState().wsId !== ws) return;
      setState((s) => {
        // This state's items are replaced; the other tab's stay as they are.
        const items = Object.fromEntries(Object.entries(s.savedItems.items).filter(([, i]) => i.state !== state));
        for (const i of got) items[savedKey(i.targetType, i.targetId)] = i;
        let next: State = { ...s, savedItems: { ...s.savedItems, items, [state]: 'ready' } };
        for (const i of got) if (i.thread) next = upsertThread(next, { ...next.threads[i.thread.id], ...i.thread });
        return next;
      });
    } catch (e) {
      if (e instanceof ApiError && e.code === 'aborted') return;
      setState((s) => ({ ...s, savedItems: { ...s.savedItems, [state]: s.savedItems[state] === 'ready' ? 'ready' : 'error', error: errorMessage(e) } }));
    } finally {
      delete loading[state];
    }
  })();
  loading[state] = run;
  return run;
}

// Puts the item back as it was before a change: saved with the same details, or not saved.
async function restore(t: SavedTarget, before: SavedItem | undefined): Promise<void> {
  try {
    if (!before) {
      drop(t);
      await api.unsaveItem(t.type, t.id);
      return;
    }
    put(before);
    const patch = { state: before.state, dueAt: before.dueAt, remindAt: before.remindAt };
    put(await api.saveItem(t.type, t.id, patch).catch((e) => {
      // The old reminder's time has passed, by the server's clock: the rest still goes back.
      if (e instanceof ApiError && (e.status === 422 || e.status === 400) && patch.remindAt !== null) return api.saveItem(t.type, t.id, { ...patch, remindAt: null });
      throw e;
    }));
  } catch (e) {
    toast({ tone: 'error', message: errorMessage(e) });
  }
}

// Leaves the item as this device had it in `s`, after a change the server refused.
function putBack(s: State, t: SavedTarget): void {
  const item = s.savedItems.items[keyOf(t)];
  if (item) return put(item);
  drop(t);
  const thread = t.type === 'thread' ? s.threads[t.id] : undefined;
  if (thread?.starred) setState((now) => upsertThread(now, { ...now.threads[t.id]!, starred: true }));
}

// Whether the item can be saved without this device having its details.
const mayBeSaved = (s: State, t: SavedTarget) => {
  const thread = t.type === 'thread' ? s.threads[t.id] : undefined;
  return thread ? !!thread.starred : s.savedItems.open !== 'ready' || s.savedItems.completed !== 'ready';
};

// `before` is what Undo puts back: the item as it was, undefined when it wasn't saved.
async function change(t: SavedTarget, patch: SavedPatch, local: Partial<SavedItem>): Promise<{ before: SavedItem | undefined } | null> {
  const s = getState();
  const key = keyOf(t);
  let before = savedItemOf(s, t);
  put({ ...(before ?? draftItem(s, t)), ...local });
  try {
    let complete = true;
    if (!s.savedItems.items[key] && mayBeSaved(s, t)) {
      const details = await savedDetails(s, [key]);
      before = details.found.get(key) ?? before;
      complete = details.complete;
    }
    const saved = await api.saveItem(t.type, t.id, patch);
    put(saved);
    // The details couldn't be read first, but the answer has everything this change left alone.
    if (!complete && (before || saved.dueAt !== null)) before = { ...saved, remindAt: null, ...(patch.state ? { state: 'open' } : {}) };
    return { before };
  } catch (e) {
    putBack(s, t);
    toast({ tone: 'error', message: errorMessage(e) });
    return null;
  }
}

// Remind me: sets the reminder (saving the item if it wasn't), with Undo.
export async function setReminder(t: SavedTarget, at: number | null): Promise<void> {
  const done = await change(t, { remindAt: at }, { remindAt: at, remindedAt: null });
  if (!done) return;
  if (at === null) {
    toast({ message: tr('later.reminderRemoved') });
    return;
  }
  undoToast(tr('later.reminderSet', { time: laterLabel(at) }), () => void restore(t, done.before));
}

// A due date is a day: 23:59 on it, on this device.
export async function setDueDate(t: SavedTarget, dueAt: number | null): Promise<void> {
  await change(t, { dueAt }, { dueAt });
}

export async function setCompleted(t: SavedTarget, completed: boolean): Promise<void> {
  const at = Math.floor(Date.now() / 1000);
  const done = await change(t, { state: completed ? 'completed' : 'open' },
    completed ? { state: 'completed', completedAt: at, remindAt: null, remindedAt: null } : { state: 'open', completedAt: null });
  if (!done) return;
  if (completed) undoToast(tr('later.markedComplete'), () => void restore(t, done.before));
  else toast({ message: tr('later.markedInProgress') });
}

// Save comment / Save message (threads keep Save thread, which stars them).
export async function saveItem(t: SavedTarget, withUndo = true): Promise<void> {
  const done = await change(t, {}, {});
  if (!done || !withUndo) return;
  // Already saved, from another device: there's nothing to undo.
  if (done.before) toast({ message: tr('later.saved') });
  else undoToast(tr('later.saved'), () => void unsaveItem(t, false));
}

export async function unsaveItem(t: SavedTarget, withUndo = true): Promise<void> {
  const before = savedItemOf(getState(), t);
  drop(t);
  try {
    await api.unsaveItem(t.type, t.id);
    if (withUndo && before) undoToast(tr('later.removed'), () => void restore(t, before));
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) return;
    if (before) put(before);
    toast({ tone: 'error', message: errorMessage(e) });
  }
}

export function resetSavedItems(): void {
  for (const k of Object.keys(loading) as SavedState[]) delete loading[k];
}