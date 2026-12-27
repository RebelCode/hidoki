import { api, ApiError } from '../api/client.ts';
import type { Id, RealtimeEvent, ScheduledInput, ScheduledPatch, ScheduledPost } from '../api/types.ts';
import { t as tr } from '../i18n/index.ts';
import { laterLabel } from '../lib/laterTimes.ts';
import { errorMessage, toast, undoToast } from './actions.ts';
import { upsertThread, type State } from './state.ts';
import { getState, setState } from './store.ts';

// Send later: the person's scheduled posts. The server is the source of truth and tells every
// device about each change (scheduled_post.updated and .deleted), so these only call it and fold
// the answer in at once.

const put = (p: ScheduledPost) => setState((s) => (s.wsId !== null && p.workspaceId !== s.wsId ? s : { ...s, scheduled: { ...s.scheduled, items: { ...s.scheduled.items, [p.id]: p } } }));
const drop = (id: Id) => setState((s) => {
  if (!s.scheduled.items[id]) return s;
  const items = { ...s.scheduled.items };
  delete items[id];
  return { ...s, scheduled: { ...s.scheduled, items } };
});

let loading: Promise<void> | null = null;

export function loadScheduled(ws: Id, force = false): Promise<void> {
  const s = getState().scheduled;
  if (!force && (s.status === 'ready' || loading)) return loading ?? Promise.resolve();
  setState((st) => ({ ...st, scheduled: { ...st.scheduled, status: st.scheduled.status === 'ready' ? 'ready' : 'loading', error: undefined } }));
  loading = (async () => {
    try {
      const items: Record<Id, ScheduledPost> = {};
      let cursor: string | undefined;
      do {
        const page = await api.scheduledPosts(ws, cursor);
        for (const p of page.data) items[p.id] = p;
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
      if (getState().wsId !== ws) return;
      setState((st) => ({ ...st, scheduled: { items, status: 'ready' } }));
    } catch (e) {
      if (e instanceof ApiError && e.code === 'aborted') return;
      setState((st) => ({ ...st, scheduled: { ...st.scheduled, status: st.scheduled.status === 'ready' ? 'ready' : 'error', error: errorMessage(e) } }));
    } finally {
      loading = null;
    }
  })();
  return loading;
}

export function resetScheduled(): void {
  loading = null;
  setState((s) => ({ ...s, scheduled: { items: {}, status: 'idle' } }));
}

// Schedules from a composer. The toast's Undo deletes it and gives the text back (restore).
export async function schedulePost(ws: Id, input: ScheduledInput, restore: () => void): Promise<ScheduledPost> {
  const p = await api.createScheduledPost(ws, input);
  put(p);
  undoToast(tr('scheduled.scheduledFor', { time: laterLabel(p.sendAt) }), () => {
    void api.deleteScheduledPost(p.id).then(() => {
      drop(p.id);
      restore();
    }).catch((e) => toast({ tone: 'error', message: alreadyGone(e) ? tr('scheduled.alreadySent') : errorMessage(e) }));
  });
  return p;
}

const alreadyGone = (e: unknown) => e instanceof ApiError && e.status === 404;

export async function updateScheduled(id: Id, patch: ScheduledPatch): Promise<ScheduledPost> {
  try {
    const p = await api.updateScheduledPost(id, patch);
    put(p);
    return p;
  } catch (e) {
    if (!alreadyGone(e)) throw e;
    // It went out (or was deleted elsewhere) before the change arrived.
    drop(id);
    throw new Error(tr('scheduled.alreadySent'));
  }
}

export async function deleteScheduled(id: Id): Promise<boolean> {
  try {
    await api.deleteScheduledPost(id);
    drop(id);
    return true;
  } catch (e) {
    if (alreadyGone(e)) {
      drop(id);
      toast({ message: tr('scheduled.alreadySent') });
      return true;
    }
    toast({ tone: 'error', message: errorMessage(e) });
    return false;
  }
}

// Send now answers here, so the event that follows a refusal shouldn't toast a second time.
const sendingNow = new Set<Id>();

export async function sendScheduledNow(id: Id): Promise<boolean> {
  sendingNow.add(id);
  try {
    await api.sendScheduledPostNow(id);
    drop(id);
    toast({ message: tr('scheduled.sent') });
    return true;
  } catch (e) {
    if (alreadyGone(e)) {
      drop(id);
      toast({ message: tr('scheduled.alreadySent') });
      return true;
    }
    toast({ tone: 'error', message: tr('scheduled.notSentToast', { reason: errorMessage(e) }) });
    return false;
  } finally {
    setTimeout(() => sendingNow.delete(id), 2000);
  }
}

// From handleEvent, before the event is applied: a post that just failed is worth a toast.
export function noteScheduledEvent(before: State, ev: RealtimeEvent): void {
  if (ev.type !== 'scheduled_post.updated') return;
  const p = (ev.data as { scheduledPost?: ScheduledPost }).scheduledPost;
  if (!p || p.status !== 'failed' || before.scheduled.items[p.id]?.status === 'failed' || sendingNow.has(p.id)) return;
  toast({ tone: 'error', message: tr('scheduled.notSentToast', { reason: p.error?.message ?? '' }) });
}

// A scheduled comment names its thread; the list needs its title and channel even when no list
// has loaded it yet.
const fetching = new Set<Id>();
export function ensureThread(id: Id): void {
  if (getState().threads[id] || fetching.has(id)) return;
  fetching.add(id);
  void api.thread(id).then((t) => setState((s) => upsertThread(s, t))).catch(() => undefined).finally(() => fetching.delete(id));
}
