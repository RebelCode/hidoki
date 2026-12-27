import { api, ApiError } from '../api/client.ts';
import type { FollowUp, FollowUpInput, FollowUpPatch, Id } from '../api/types.ts';
import { t as tr } from '../i18n/index.ts';
import { errorMessage, toast, undoToast } from './actions.ts';
import type { FollowUpListKey } from './state.ts';
import { getState, setState } from './store.ts';

// Follow-ups. The server is the source of truth and tells everyone who can see the post about each
// change (follow_up.updated and .deleted), so these call it and fold the answer in at once.

export function putFollowUp(f: FollowUp): void {
  setState((s) => {
    if (s.wsId !== null && f.workspaceId !== s.wsId) return s;
    const gone = { ...s.followUps.gone };
    delete gone[f.id];
    return { ...s, followUps: { ...s.followUps, items: { ...s.followUps.items, [f.id]: { ...s.followUps.items[f.id], ...f } }, gone } };
  });
}

function dropFollowUp(id: Id): void {
  setState((s) => {
    const items = { ...s.followUps.items };
    delete items[id];
    return { ...s, followUps: { ...s.followUps, items, gone: { ...s.followUps.gone, [id]: true } } };
  });
}

const loading = new Map<FollowUpListKey, Promise<void>>();

// One list (assigned to me or by me, open or completed), every page of it.
export function loadFollowUps(ws: Id, key: FollowUpListKey, force = false): Promise<void> {
  const status = getState().followUps.lists[key];
  const running = loading.get(key);
  if (running) return running;
  if (!force && status === 'ready') return Promise.resolve();
  const [role, state] = key.split(':') as ['assignee' | 'creator', 'open' | 'done'];
  setState((s) => ({ ...s, followUps: { ...s.followUps, lists: { ...s.followUps.lists, [key]: s.followUps.lists[key] === 'ready' ? 'ready' : 'loading' }, error: undefined } }));
  const p = (async () => {
    try {
      const found: FollowUp[] = [];
      let cursor: string | undefined;
      do {
        const page = await api.followUps(ws, { role, state, cursor });
        found.push(...page.data);
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
      if (getState().wsId !== ws) return;
      setState((s) => {
        const items = { ...s.followUps.items };
        // A refresh drops what this list held and no longer does (completed elsewhere, access lost).
        const meId = s.me?.id;
        for (const f of Object.values(items)) {
          if (f.state === state && (role === 'assignee' ? f.assigneeId === meId : f.creatorId === meId)) delete items[f.id];
        }
        for (const f of found) items[f.id] = f;
        return { ...s, followUps: { ...s.followUps, items, lists: { ...s.followUps.lists, [key]: 'ready' } } };
      });
    } catch (e) {
      if (e instanceof ApiError && e.code === 'aborted') return;
      setState((s) => ({ ...s, followUps: { ...s.followUps, lists: { ...s.followUps.lists, [key]: s.followUps.lists[key] === 'ready' ? 'ready' : 'error' }, error: errorMessage(e) } }));
    } finally {
      loading.delete(key);
    }
  })();
  loading.set(key, p);
  return p;
}

// The open lists, which the side menu's count and the Inbox read. Called on entering a workspace.
export function loadOpenFollowUps(ws: Id, force = false): Promise<unknown> {
  return Promise.all([loadFollowUps(ws, 'assignee:open', force), loadFollowUps(ws, 'creator:open', force)]);
}

export function resetFollowUps(): void {
  loading.clear();
  setState((s) => ({ ...s, followUps: { items: {}, gone: {}, lists: {} } }));
}

// Creates one, then says so with Undo, which removes it again. A suggestion's card offers its own
// Undo on the row, so it passes toast: false.
export async function createFollowUp(input: FollowUpInput, assigneeName: string, opts: { toast?: boolean } = {}): Promise<FollowUp> {
  const f = await api.createFollowUp(input);
  putFollowUp(f);
  if (opts.toast === false) return f;
  undoToast(tr('followUps.created', { name: assigneeName }), () => {
    void api.deleteFollowUp(f.id).then(() => dropFollowUp(f.id)).catch((e) => toast({ tone: 'error', message: errorMessage(e) }));
  });
  return f;
}

export async function updateFollowUp(f: FollowUp, patch: FollowUpPatch): Promise<FollowUp | null> {
  // Shown at once; the server's answer (or the error) settles it.
  putFollowUp({ ...f, ...patch, ...(patch.state === 'done' ? { completedAt: Math.floor(Date.now() / 1000), overdue: false, dueToday: false } : {}) });
  try {
    const next = await api.updateFollowUp(f.id, patch);
    putFollowUp(next);
    return next;
  } catch (e) {
    putFollowUp(f);
    toast({ tone: 'error', message: errorMessage(e) });
    return null;
  }
}

export const completeFollowUp = (f: FollowUp, done: boolean) => updateFollowUp(f, { state: done ? 'done' : 'open' });

export async function removeFollowUp(f: FollowUp): Promise<boolean> {
  try {
    await api.deleteFollowUp(f.id);
    dropFollowUp(f.id);
    return true;
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) {
      dropFollowUp(f.id);
      return true;
    }
    toast({ tone: 'error', message: errorMessage(e) });
    return false;
  }
}

// What the side menu counts: my open follow-ups.
export const openAssignedCount = (items: Record<Id, FollowUp>, meId: Id | undefined) =>
  Object.values(items).filter((f) => f.state === 'open' && f.assigneeId === meId && f.assigneeAccess !== 'no_access').length;

// Every follow-up in a thread, open and completed, whoever it's for (the Thread details panel).
// They join the pool, so the realtime events that keep chips current keep the panel current too.
export async function loadThreadFollowUps(ws: Id, threadId: Id): Promise<void> {
  const found: FollowUp[] = [];
  let cursor: string | undefined;
  do {
    const page = await api.threadFollowUps(ws, threadId, cursor);
    found.push(...page.data);
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  if (getState().wsId !== ws) return;
  setState((s) => {
    const items = { ...s.followUps.items };
    const gone = { ...s.followUps.gone };
    // One the server no longer lists here was removed, or its post was.
    const listed = new Set(found.map((f) => f.id));
    for (const f of Object.values(items)) if (f.threadId === threadId && !listed.has(f.id)) (delete items[f.id], (gone[f.id] = true));
    for (const f of found) {
      items[f.id] = { ...items[f.id], ...f };
      delete gone[f.id];
    }
    return { ...s, followUps: { ...s.followUps, items, gone } };
  });
}
