import { abortSession, api, ApiError, onPaymentRequired, websocketUrl, type ChannelInput } from '../api/client.ts';
import type { Away, Channel, ChannelNotify, Comment, Conversation, DoNotDisturb, Id, InboxFilter, InboxTriage, Message, NewThreadInput, PostInput, ReactionTarget, Reactions, RealtimeEvent, SavedItem, Thread, User, Workspace } from '../api/types.ts';
import { reopenedConversation } from '../lib/directChat.ts';
import { RealtimeClient, type SocketLike } from '../realtime/client.ts';
import { handleRunEvent } from '../ui/RunChip.tsx';
import { disablePush, pushSupported } from '../lib/push.ts';
import { clearLocalDrafts } from '../lib/drafts.ts';
import { nativeNotify } from '../lib/native.ts';
import { failedFor, forgetFailed, newFailedKey, rememberFailed } from '../lib/failedPosts.ts';
import { integrationsApi } from '../lib/integrations.ts';
import { applyEvent, byLastUpdated, emptyFollowUps, emptyList, emptySaved, initialState, savedKey, sortConversations, upsertThread, type InboxView, type ListState, type State, type Toast } from './state.ts';
import { getState, setState } from './store.ts';
import { muteDuration, undoText } from './text.ts';

export { muteDuration };
import { reconcileIds, reconcileWindow, type Touch, type TouchedSince } from './sync.ts';
import { emitApprovalEvent } from '../lib/approvalBus.ts';
import { emitInteractionEvent } from '../lib/interactions.ts';
import { resetLocale, t as tr, type MessageKey } from '../i18n/index.ts';
import { syncReadOnly } from './billing.ts';
import { setSupportEmail } from '../lib/support.ts';
import { localStore, rememberTourDone } from '../lib/tour.ts';
import { loadScheduled, noteScheduledEvent } from './scheduled.ts';
import { loadSavedItems, savedDetails, savedPatchOf } from './later.ts';
import { loadOpenFollowUps } from './followUps.ts';
import { forgetShownOnce } from './shownOnce.ts';

onPaymentRequired(() => void syncReadOnly());

let epoch = 0;
let seq = 0;
const touches = new Map<string, Touch>();
const localReads = new Map<string, number>();

function touch(key: string, deleted = false): void {
  touches.set(key, { seq: ++seq, deleted });
}

function touchedSince(prefix: string, since: number): TouchedSince {
  return (id) => {
    const t = touches.get(prefix + id);
    return t && t.seq > since ? t : undefined;
  };
}

function commit(ep: number, update: (s: State) => State): boolean {
  if (ep !== epoch) return false;
  setState(update);
  return true;
}

export function resetSession(auth: State['auth'] = 'anon'): void {
  epoch++;
  abortSession();
  stopRealtime();
  touches.clear();
  localReads.clear();
  keptUnread.clear();
  starChanges.clear();
  failedInputs.clear();
  forgetShownOnce();
  setState(() => ({ ...initialState(), auth }));
}

let toastSeq = 1;
let tempSeq = -1;

export function toast(t: Omit<Toast, 'id'>): number {
  const id = toastSeq++;
  setState((s) => ({ ...s, toasts: [...s.toasts.filter((x) => x.message !== t.message).slice(-2), { ...t, id }] }));
  return id;
}

export function dismissToast(id: number): void {
  setState((s) => ({ ...s, toasts: s.toasts.filter((t) => t.id !== id) }));
}

export function errorMessage(e: unknown): string {
  if (e instanceof ApiError && e.code === 'ai_off') return tr('lib.ai.off');
  return e instanceof ApiError ? e.message : tr('store.actions.somethingWentWrong');
}

export function signedOut(): void {
  resetSession('anon');
  void resetLocale();
}

function aborted(e: unknown): boolean {
  return e instanceof ApiError && e.code === 'aborted';
}

function denied(e: unknown): boolean {
  return e instanceof ApiError && (e.status === 403 || e.status === 404);
}

function fail(prefix: string, e: unknown, retry?: () => void): void {
  if (aborted(e)) return;
  if (e instanceof ApiError && e.isAuth) {
    signedOut();
    return;
  }
  toast({ tone: 'error', message: prefix + ' ' + errorMessage(e), actionLabel: retry ? tr('store.actions.retry') : undefined, action: retry });
}

export async function boot(): Promise<void> {
  try {
    const { needsSetup, supportEmail } = await api.setupStatus();
    setSupportEmail(supportEmail);
    if (needsSetup) {
      setState((s) => ({ ...s, auth: 'needsSetup' }));
      return;
    }
    const me = await api.me();
    setState((s) => ({ ...s, auth: 'authed', me: me.user, butler: !!me.capabilities?.butler, summaries: !!me.capabilities?.summaries, workspaces: me.workspaces }));
  } catch (e) {
    if (e instanceof ApiError && e.isAuth) setState((s) => ({ ...s, auth: 'anon' }));
    else setState((s) => ({ ...s, auth: 'error', bootError: errorMessage(e) }));
  }
}

export async function login(email: string, password: string): Promise<void> {
  resetSession('anon');
  const ep = epoch;
  await api.login(email, password);
  const me = await api.me();
  commit(ep, (s) => ({ ...s, auth: 'authed', me: me.user, butler: !!me.capabilities?.butler, summaries: !!me.capabilities?.summaries, workspaces: me.workspaces }));
}

export async function setup(input: { name: string; email: string; password: string; workspaceName: string }): Promise<void> {
  resetSession('needsSetup');
  const ep = epoch;
  await api.setup(input);
  const me = await api.me();
  commit(ep, (s) => ({ ...s, auth: 'authed', me: me.user, butler: !!me.capabilities?.butler, summaries: !!me.capabilities?.summaries, workspaces: me.workspaces }));
}

// A language save answering late: take only its language, so it can't put back a name or anything
// else changed since it was sent, and only while the same person is signed in.
export function setMyLanguage(saved: Pick<User, 'id' | 'lang' | 'langSet'>): void {
  setState((s) => (s.me?.id === saved.id ? { ...s, me: { ...s.me, lang: saved.lang, langSet: saved.langSet } } : s));
}

export function setMe(user: User): void {
  setState((s) => ({
    ...s,
    me: s.me ? { ...s.me, ...user } : user,
    users: s.users[user.id] ? { ...s.users, [user.id]: { ...s.users[user.id], ...user } } : s.users,
  }));
}

export async function logout(): Promise<void> {
  stopRealtime();
  if (pushSupported()) await disablePush().catch((e) => toast({ tone: 'error', message: tr('store.actions.couldnTTurnOff', { errorMessage: errorMessage(e) }) }));
  try {
    await api.logout();
  } finally {
    clearLocalDrafts();
    resetSession('anon');
    void resetLocale();
  }
}

export async function enterWorkspace(ws: Id): Promise<void> {
  const s0 = getState();
  if (s0.wsId === ws && (s0.channelsStatus === 'ready' || s0.channelsStatus === 'loading')) return;
  const switched = s0.wsId !== ws;
  setState((s) => ({ ...s, wsId: ws, channelsStatus: 'loading', ...(switched ? { scheduled: { items: {}, status: 'idle' as const }, savedItems: emptySaved(), followUps: emptyFollowUps() } : {}) }));
  void loadScheduled(ws, true);
  void loadOpenFollowUps(ws, true);
  const ep = epoch;
  const since = seq;
  try {
    const [users, groups, channels, unread, conversations] = await Promise.all([
      api.users(ws),
      api.groups(ws),
      api.channels(ws),
      api.unread(ws).catch(() => null),
      api.conversations(ws),
    ]);
    commit(ep, (s) => {
      const convs: Record<Id, Conversation> = { ...s.conversations };
      conversations.forEach((c) => (convs[c.id] = fromServer(s.conversations[c.id], c, since, 'v' + c.id)));
      return {
        ...s,
        users: Object.fromEntries(users.map((u) => [u.id, u])),
        groups,
        channels: Object.fromEntries(channels.map((c) => [c.id, c])),
        channelsStatus: 'ready',
        unread,
        conversations: convs,
        conversationList: { ids: sortConversations(reconcileIds(conversations.map((c) => c.id), s.conversationList.ids, touchedSince('v', since)), convs), status: 'ready' },
      };
    });
  } catch (e) {
    if (aborted(e)) return;
    commit(ep, (s) => ({ ...s, channelsStatus: 'error' }));
    fail(tr('store.actions.couldnTLoadThe'), e, () => void enterWorkspace(ws));
  }
}

export function reloadWorkspace(ws: Id): Promise<void> {
  setState((s) => ({ ...s, channelsStatus: 'idle' }));
  return enterWorkspace(ws);
}

function fromServer<T extends { lastReadObjIndex?: number }>(prev: T | undefined, server: T, since: number, key: string): T {
  if (!prev) return server;
  const ev = touches.get(key);
  if (ev && ev.seq > since) return { ...server, ...prev };
  if ((localReads.get(key) ?? -1) > since) return { ...prev, ...server, lastReadObjIndex: prev.lastReadObjIndex };
  return { ...prev, ...server };
}

function mergeThreads(s: State, threads: Thread[], since: number): Record<Id, Thread> {
  const next = { ...s.threads };
  threads.forEach((t) => (next[t.id] = fromServer(next[t.id], t, since, 't' + t.id)));
  return next;
}

function evictThread(s: State, id: Id): State {
  const threads = { ...s.threads };
  delete threads[id];
  const comments = { ...s.comments };
  delete comments[id];
  const drop = (l: ListState): ListState => ({ ...l, ids: l.ids.filter((x) => x !== id) });
  const channelThreads = Object.fromEntries(Object.entries(s.channelThreads).map(([k, l]) => [k, drop(l)]));
  const channelClosed = Object.fromEntries(Object.entries(s.channelClosed).map(([k, l]) => [k, drop(l)]));
  return { ...s, threads, comments, channelThreads, channelClosed, inboxFavorites: drop(s.inboxFavorites), inbox: { active: drop(s.inbox.active), done: drop(s.inbox.done) }, inboxQuiet: drop(s.inboxQuiet), saved: drop(s.saved), alerts: drop(s.alerts) };
}

function evictConversation(s: State, id: Id): State {
  const conversations = { ...s.conversations };
  delete conversations[id];
  const messages = { ...s.messages };
  delete messages[id];
  return { ...s, conversations, messages, conversationList: { ...s.conversationList, ids: s.conversationList.ids.filter((x) => x !== id) } };
}

type ListPath = 'saved' | 'alerts' | 'inboxActive' | 'inboxDone' | 'inboxQuiet' | 'inboxFavorites';

function setList(s: State, path: ListPath, list: ListState): State {
  if (path === 'inboxActive') return { ...s, inbox: { ...s.inbox, active: list } };
  if (path === 'inboxDone') return { ...s, inbox: { ...s.inbox, done: list } };
  return { ...s, [path]: list };
}

async function loadThreadList(path: ListPath, fetcher: () => Promise<{ threads: Thread[]; hasMore?: boolean; next?: ListState['next'] }>, quiet = false) {
  if (!quiet) setState((s) => setList(s, path, { ...getList(s, path), status: getList(s, path).ids.length ? 'ready' : 'loading', error: undefined, hasMore: false, next: undefined }));
  const ep = epoch;
  const since = seq;
  try {
    const { threads, hasMore, next } = await fetcher();
    commit(ep, (s) => {
      const merged = mergeThreads(s, threads, since);
      const ids = reconcileIds(threads.map((t) => t.id), getList(s, path).ids, touchedSince('t', since));
      return setList({ ...s, threads: merged }, path, { ids: ids.sort(byLastUpdated(merged)), status: 'ready', hasMore: !!hasMore, ...(hasMore && next ? { next } : {}) });
    });
  } catch (e) {
    if (aborted(e)) return;
    commit(ep, (s) => setList(s, path, { ...getList(s, path), status: 'error', error: errorMessage(e) }));
  }
}

function getList(s: State, path: ListPath): ListState {
  if (path === 'inboxActive') return s.inbox.active;
  if (path === 'inboxDone') return s.inbox.done;
  return s[path];
}

// What the active list asks the server for: the session's filters, and with none on, everything not quiet.
function activeQuery(view: InboxView): Parameters<typeof api.inbox>[2] {
  const filtered = view.unreadOnly || view.mentionsOnly;
  return {
    unreadOnly: view.unreadOnly || undefined,
    mentionsOnly: view.mentionsOnly || undefined,
    quiet: !filtered && view.quietDays > 0 ? 'exclude' : undefined,
  };
}

// Quiet is its own section only while no filter is on; a filter shows everything that matches.
export const showsQuiet = (view: InboxView) => view.quietDays > 0 && !view.unreadOnly && !view.mentionsOnly;

export function loadInbox(filter: Exclude<InboxFilter, 'all'>, quiet = false, ws: Id = getState().wsId!) {
  if (filter === 'done') return loadThreadList('inboxDone', () => api.inbox(ws, filter), quiet);
  const view = getState().inboxView;
  return Promise.all([
    loadThreadList('inboxActive', () => api.inbox(ws, filter, activeQuery(view)), quiet),
    showsQuiet(view) ? loadInboxQuiet(ws, quiet) : undefined,
  ]).then(() => undefined);
}

export const loadInboxQuiet = (ws: Id = getState().wsId!, quiet = false) =>
  loadThreadList('inboxQuiet', () => api.inbox(ws, 'active', { quiet: 'only' }), quiet);

export async function loadInboxSettings(ws: Id = getState().wsId!): Promise<void> {
  try {
    const s = await api.inboxSettings(ws);
    const before = getState().inboxView;
    setState((st) => ({ ...st, inboxView: { ...st.inboxView, groupBy: s.groupBy, quietDays: s.quietDays, loaded: true } }));
    // The list went out assuming the default window; another one changes what it holds.
    if (before.quietDays !== s.quietDays && getState().inbox.active.status !== 'idle') void loadInbox('active', true, ws);
  } catch {
    setState((st) => ({ ...st, inboxView: { ...st.inboxView, loaded: true } }));
  }
}

// Grouping and the quiet window are saved for the person; the filters last for the session.
export async function setInboxView(patch: Partial<Pick<InboxView, 'groupBy' | 'quietDays' | 'unreadOnly' | 'mentionsOnly'>>): Promise<void> {
  const s0 = getState();
  const ws = s0.wsId!;
  const before = s0.inboxView;
  setState((s) => ({ ...s, inboxView: { ...s.inboxView, ...patch } }));
  const relist = patch.quietDays !== undefined || patch.unreadOnly !== undefined || patch.mentionsOnly !== undefined;
  if (relist) setState((s) => ({ ...s, inbox: { ...s.inbox, active: { ids: [], status: 'loading', hasMore: false } }, inboxQuiet: emptyList() }));
  if (patch.groupBy !== undefined || patch.quietDays !== undefined) {
    // The server lists by the saved quiet window, so the new one is saved before the list is asked for.
    try {
      await api.updateInboxSettings(ws, { ...(patch.groupBy ? { groupBy: patch.groupBy } : {}), ...(patch.quietDays !== undefined ? { quietDays: patch.quietDays } : {}) });
    } catch (e) {
      setState((s) => ({ ...s, inboxView: { ...s.inboxView, groupBy: before.groupBy, quietDays: before.quietDays } }));
      if (relist) void loadInbox('active', true, ws);
      fail(tr('store.actions.couldnTSaveInboxView'), e);
      return;
    }
  }
  if (relist) void loadInbox('active', false, ws);
}

export async function loadOlderInbox(filter: Exclude<InboxFilter, 'all'> | 'favorites' | 'quiet'): Promise<void> {
  const s0 = getState();
  const path: ListPath = filter === 'active' ? 'inboxActive' : filter === 'done' ? 'inboxDone' : filter === 'quiet' ? 'inboxQuiet' : 'inboxFavorites';
  const list = getList(s0, path);
  if (!list.hasMore) return;
  const last = s0.threads[list.ids[list.ids.length - 1]];
  const from = list.next ?? (last ? { before: last.lastUpdatedAt, beforeId: last.id } : null);
  if (!from) return;
  const ep = epoch;
  const since = seq;
  try {
    const extra = filter === 'active' ? activeQuery(s0.inboxView) : filter === 'quiet' ? { quiet: 'only' as const } : {};
    const page = await api.inbox(s0.wsId!, filter === 'done' ? 'done' : 'active', { before: from.before, beforeId: from.beforeId, favorites: filter === 'favorites' || undefined, ...extra });
    commit(ep, (s) => {
      const merged = mergeThreads(s, page.threads, since);
      const cur = getList(s, path);
      const fresh = page.threads.map((t) => t.id).filter((id) => !touchedSince('t', since)(id));
      const next = { ...cur, ids: [...new Set([...cur.ids, ...fresh])].sort(byLastUpdated(merged)), hasMore: page.hasMore, next: page.hasMore ? page.next : undefined };
      return setList({ ...s, threads: merged }, path, next);
    });
  } catch (e) {
    fail(tr('store.actions.couldnTLoadOlder'), e, () => loadOlderInbox(filter));
  }
}

export async function loadMentions(ws: Id = getState().wsId!): Promise<void> {
  const prev = getState().mentions;
  setState((s) => ({ ...s, mentions: { ...prev, status: prev.ids.length ? 'ready' : 'loading', error: undefined } }));
  const ep = epoch;
  const since = seq;
  try {
    const { threads, mentions } = await api.mentions(ws);
    commit(ep, (s) => ({
      ...s,
      threads: mergeThreads(s, threads, since),
      mentionItems: Object.fromEntries(mentions.map((m) => [m.id, m])),
      mentions: { ids: mentions.map((m) => m.id), status: 'ready', hasMore: false },
    }));
  } catch (e) {
    if (aborted(e)) return;
    commit(ep, (s) => ({ ...s, mentions: { ...s.mentions, status: 'error', error: errorMessage(e) } }));
  }
}

export const loadInboxFavorites = (ws: Id = getState().wsId!, quiet = false) =>
  loadThreadList('inboxFavorites', () => api.inbox(ws, 'active', { favorites: true }), quiet);

export async function loadClosedChannelThreads(channelId: Id): Promise<void> {
  const prev = getState().channelClosed[channelId] ?? emptyList();
  setState((s) => ({ ...s, channelClosed: { ...s.channelClosed, [channelId]: { ...prev, status: prev.ids.length ? 'ready' : 'loading', error: undefined } } }));
  const ep = epoch;
  const since = seq;
  try {
    const threads = await api.threads(channelId, { closed: true });
    commit(ep, (s) => {
      const merged = mergeThreads(s, threads, since);
      const ids = reconcileIds(threads.map((t) => t.id), prev.ids, touchedSince('t', since)).filter((id) => merged[id]?.closed);
      return { ...s, threads: merged, channelClosed: { ...s.channelClosed, [channelId]: { ids: ids.sort(byLastUpdated(merged)), status: 'ready', hasMore: threads.length >= 50 } } };
    });
  } catch (e) {
    if (aborted(e)) return;
    commit(ep, (s) => ({ ...s, channelClosed: { ...s.channelClosed, [channelId]: { ...prev, status: 'error', error: errorMessage(e) } } }));
  }
}

export const loadSaved = (ws: Id = getState().wsId!) => loadThreadList('saved', () => api.starred(ws).then((threads) => ({ threads })));

// The Alerts page: open threads in the alerts channels the person has joined, newest activity first.
export const loadAlerts = (ws: Id = getState().wsId!, quiet = false) => loadThreadList('alerts', () => api.inbox(ws, 'active', { scope: 'alerts' }), quiet);

export async function loadOlderAlerts(): Promise<void> {
  const s0 = getState();
  const list = s0.alerts;
  if (!list.hasMore) return;
  const last = s0.threads[list.ids[list.ids.length - 1]];
  const from = list.next ?? (last ? { before: last.lastUpdatedAt, beforeId: last.id } : null);
  if (!from) return;
  const ep = epoch;
  const since = seq;
  try {
    const page = await api.inbox(s0.wsId!, 'active', { before: from.before, beforeId: from.beforeId, scope: 'alerts' });
    commit(ep, (s) => {
      const merged = mergeThreads(s, page.threads, since);
      const fresh = page.threads.map((t) => t.id).filter((id) => !touchedSince('t', since)(id));
      return { ...s, threads: merged, alerts: { ...s.alerts, ids: [...new Set([...s.alerts.ids, ...fresh])].sort(byLastUpdated(merged)), hasMore: page.hasMore, next: page.hasMore ? page.next : undefined } };
    });
  } catch (e) {
    fail(tr('store.actions.couldnTLoadOlder'), e, () => loadOlderAlerts());
  }
}

// Marks every thread in the joined alerts channels read: one call per channel, the rows read at once.
export async function markAlertsRead(): Promise<void> {
  const s0 = getState();
  const channelIds = Object.values(s0.channels).filter((c) => c.alerts && c.isMember && !c.archived).map((c) => c.id);
  const ids = s0.alerts.ids.filter((id) => s0.threads[id] && (s0.threads[id].lastReadObjIndex ?? -1) < s0.threads[id].lastObjIndex);
  const ep = epoch;
  ids.forEach((id) => localReads.set('t' + id, ++seq));
  setState((s) => ids.reduce((acc, id) => upsertThread(acc, { ...acc.threads[id], lastReadObjIndex: acc.threads[id].lastObjIndex }), s));
  try {
    await Promise.all(channelIds.map((id) => api.markChannelRead(id)));
    if (ep === epoch) refreshUnread();
  } catch (e) {
    commit(ep, (s) => ids.reduce((acc, id) => (acc.threads[id] ? upsertThread(acc, { ...acc.threads[id], lastReadObjIndex: s0.threads[id].lastReadObjIndex }) : acc), s));
    fail(tr('store.actions.couldnTMarkEverything2'), e, () => void markAlertsRead());
  }
}

export async function loadChannelThreads(channelId: Id, quiet = false): Promise<void> {
  const prev = getState().channelThreads[channelId] ?? emptyList();
  if (!quiet) setState((s) => ({ ...s, channelThreads: { ...s.channelThreads, [channelId]: { ...prev, status: prev.ids.length ? 'ready' : 'loading', error: undefined } } }));
  const ep = epoch;
  const since = seq;
  try {
    const threads = await api.threads(channelId);
    commit(ep, (s) => {
      const merged = mergeThreads(s, threads, since);
      const cur = s.channelThreads[channelId]?.ids ?? [];
      const ids = reconcileIds(threads.map((t) => t.id), cur, touchedSince('t', since)).filter((id) => merged[id]?.channelId === channelId);
      return { ...s, threads: merged, channelThreads: { ...s.channelThreads, [channelId]: { ids: ids.sort(byLastUpdated(merged)), status: 'ready', hasMore: threads.length >= 50 } } };
    });
  } catch (e) {
    if (aborted(e)) return;
    commit(ep, (s) => ({ ...s, channelThreads: { ...s.channelThreads, [channelId]: { ...prev, status: 'error', error: errorMessage(e) } } }));
  }
}

export async function loadOlderChannelThreads(channelId: Id): Promise<void> {
  const s0 = getState();
  const list = s0.channelThreads[channelId];
  if (!list || !list.hasMore || !list.ids.length) return;
  const last = s0.threads[list.ids[list.ids.length - 1]];
  if (!last) return;
  const ep = epoch;
  const since = seq;
  try {
    const threads = await api.threads(channelId, { before: last.lastUpdatedAt, beforeId: last.id });
    commit(ep, (s) => {
      const merged = mergeThreads(s, threads, since);
      const cur = s.channelThreads[channelId];
      const fresh = threads.map((t) => t.id).filter((id) => !touchedSince('t', since)(id));
      const ids = [...new Set([...cur.ids, ...fresh])].sort(byLastUpdated(merged));
      return { ...s, threads: merged, channelThreads: { ...s.channelThreads, [channelId]: { ...cur, ids, hasMore: threads.length >= 50 } } };
    });
  } catch (e) {
    fail(tr('store.actions.couldnTLoadOlder'), e, () => loadOlderChannelThreads(channelId));
  }
}

export const COMMENT_PAGE = 100;
const COMMENT_CONTEXT = 20;
const CATCH_UP_EXTRA_PAGES = 3;

type CommentsState = State['comments'][Id];

function patchComments(s: State, threadId: Id, p: Partial<CommentsState>): State {
  const cur = s.comments[threadId] ?? { items: [], status: 'idle' as const };
  return { ...s, comments: { ...s.comments, [threadId]: { ...cur, ...p } } };
}

function lastLoaded(items: { id: Id; objIndex: number }[]): number {
  for (let i = items.length - 1; i >= 0; i--) if (items[i].id > 0) return items[i].objIndex;
  return 0;
}

export function readableUpTo(s: State, threadId: Id): number | null {
  const t = s.threads[threadId];
  if (!t) return null;
  const cs = s.comments[threadId];
  if (cs?.hasNewer) return Math.max(cs.syncedTo ?? 0, lastLoaded(cs.items));
  return t.lastObjIndex;
}

// The comment pages a thread opens on: from the first unread with some context above it, or the
// latest page when everything is read. Two plans with the same key fetch the same comments.
function commentPlan(threadId: Id, lastRead: number, lastObjIndex: number) {
  if (lastRead < lastObjIndex) {
    const start = Math.max(1, lastRead + 1);
    return {
      key: 'from:' + start + ':' + lastObjIndex,
      fetch: () => Promise.all([
        start > 1 ? api.comments(threadId, { includeDeleted: true, beforeObjIndex: start, limit: COMMENT_CONTEXT }) : Promise.resolve([] as Comment[]),
        api.comments(threadId, { includeDeleted: true, afterObjIndex: start - 1, limit: COMMENT_PAGE }),
      ]),
    };
  }
  return {
    key: 'latest:' + lastObjIndex,
    fetch: () => api.comments(threadId, { includeDeleted: true, beforeObjIndex: lastObjIndex + 1, limit: COMMENT_PAGE }).then((page) => [[], page] as [Comment[], Comment[]]),
  };
}

export async function openThread(threadId: Id): Promise<void> {
  const cur = getState().comments[threadId];
  if (cur?.status === 'ready' && cur.syncedTo !== undefined) return syncComments(threadId);
  setState((s) => patchComments(s, threadId, { status: cur?.items.length ? 'ready' : 'loading', error: undefined, notFound: undefined }));
  const ep = epoch;
  const since = seq;
  // A thread already in the store (from the inbox or a channel list) says which pages to fetch, so
  // they load alongside the thread itself. They're used only if the fresh thread asks for the same.
  const known = getState().threads[threadId];
  const guess = known ? commentPlan(threadId, known.lastReadObjIndex ?? -1, known.lastObjIndex) : null;
  const early = guess?.fetch();
  early?.catch(() => {});
  try {
    const thread = await api.thread(threadId);
    if (ep !== epoch) return;
    const lastRead = fromServer(getState().threads[threadId], thread, since, 't' + threadId).lastReadObjIndex ?? -1;
    const plan = commentPlan(threadId, lastRead, thread.lastObjIndex);
    const [older, newer] = await (early && guess!.key === plan.key ? early : plan.fetch());
    let fetched: Comment[];
    let lo: number;
    let hasOlder: boolean;
    let hasNewer: boolean;
    let syncedTo: number;
    if (lastRead < thread.lastObjIndex) {
      fetched = [...older, ...newer];
      hasOlder = older.length === COMMENT_CONTEXT;
      lo = hasOlder ? older[0].objIndex : 1;
      hasNewer = newer.length === COMMENT_PAGE;
      syncedTo = hasNewer ? newer[newer.length - 1].objIndex : thread.lastObjIndex;
    } else {
      const page = newer;
      fetched = page;
      hasOlder = page.length === COMMENT_PAGE;
      lo = hasOlder ? page[0].objIndex : 1;
      hasNewer = false;
      syncedTo = thread.lastObjIndex;
    }
    const hi = hasNewer ? syncedTo : Infinity;
    commit(ep, (s) => {
      const items = restoreFailed(s, threadId, reconcileWindow(s.comments[threadId]?.items ?? [], fetched, lo, hi, touchedSince('c', since), { min: lo, max: hi }));
      const next = patchComments(s, threadId, { items, status: 'ready', error: undefined, hasOlder, hasNewer, syncedFrom: lo, syncedTo });
      return upsertThread(next, fromServer(s.threads[threadId], thread, since, 't' + threadId));
    });
  } catch (e) {
    if (aborted(e)) return;
    if (denied(e)) {
      commit(ep, (s) => patchComments(evictThread(s, threadId), threadId, { items: [], status: 'error', error: errorMessage(e), notFound: true }));
      return;
    }
    commit(ep, (s) => patchComments(s, threadId, { status: 'error', error: errorMessage(e) }));
  }
}

// Older posts put in on the server give the ones after them new positions: a post held here then answers to
// another one's position.
const positionsMoved = (held: { id: Id; objIndex: number }[], got: { id: Id; objIndex: number }[]) => {
  const at = new Map(held.filter((x) => x.id > 0).map((x) => [x.objIndex, x.id]));
  return got.some((x) => at.has(x.objIndex) && at.get(x.objIndex) !== x.id);
};

// Reads back from the newest post to the first one held here, so what's on screen stays loaded. Null when
// it's too far back.
async function readBackTo<T extends { id: Id; objIndex: number }>(held: T[], read: (before: number | undefined) => Promise<T[]>, maxPages: number): Promise<T[] | null> {
  const first = held.find((x) => x.id > 0)?.id;
  let rows: T[] = [];
  for (let page = 0; page < maxPages; page++) {
    const got = await read(rows[0]?.objIndex);
    if (!got.length) return null;
    rows = [...got, ...rows];
    const at = rows.findIndex((x) => x.id === first);
    if (at >= 0) return rows.slice(at);
  }
  return null;
}

async function syncComments(threadId: Id): Promise<void> {
  const cs = getState().comments[threadId];
  if (!cs || cs.syncedTo === undefined) return openThread(threadId);
  const ep = epoch;
  const since = seq;
  const from = cs.syncedFrom ?? 1;
  try {
    const thread = await api.thread(threadId);
    const maxPages = Math.ceil(Math.max(0, cs.syncedTo - from + 1) / COMMENT_PAGE) + CATCH_UP_EXTRA_PAGES;
    const fetched: Comment[] = [];
    let after = from - 1;
    let hasNewer = false;
    for (let page = 0; ; page++) {
      const got = await api.comments(threadId, { includeDeleted: true, afterObjIndex: after, limit: COMMENT_PAGE });
      if (ep !== epoch) return;
      if (page === 0 && positionsMoved(cs.items, got)) {
        const back = await readBackTo(cs.items, (before) => api.comments(threadId, { includeDeleted: true, beforeObjIndex: before ?? thread.lastObjIndex + 1, limit: COMMENT_PAGE }), maxPages);
        if (ep !== epoch) return;
        if (back) {
          const lo = back[0].objIndex;
          commit(ep, (s) => {
            const cur = s.comments[threadId];
            if (!cur) return s;
            const items = reconcileWindow(cur.items, back, lo, Infinity, touchedSince('c', since), { min: lo, max: Infinity });
            const next = patchComments(s, threadId, { items, status: 'ready', hasOlder: lo > 1, hasNewer: false, syncedFrom: lo, syncedTo: Math.max(thread.lastObjIndex, lastLoaded(back)) });
            return upsertThread(next, fromServer(s.threads[threadId], thread, since, 't' + threadId));
          });
          return;
        }
      }
      fetched.push(...got);
      if (got.length < COMMENT_PAGE) break;
      after = got[got.length - 1].objIndex;
      if (page + 1 >= maxPages) {
        hasNewer = true;
        break;
      }
    }
    const syncedTo = hasNewer ? after : thread.lastObjIndex;
    const hi = hasNewer ? syncedTo : Infinity;
    commit(ep, (s) => {
      const cur = s.comments[threadId];
      if (!cur) return s;
      const items = reconcileWindow(cur.items, fetched, from, hi, touchedSince('c', since), { min: -Infinity, max: hi });
      const next = patchComments(s, threadId, { items, status: 'ready', hasNewer, syncedTo });
      return upsertThread(next, fromServer(s.threads[threadId], thread, since, 't' + threadId));
    });
  } catch (e) {
    if (aborted(e)) return;
    if (denied(e)) commit(ep, (s) => evictThread(s, threadId));
  }
}

export async function loadNewerComments(threadId: Id): Promise<number> {
  const cs = getState().comments[threadId];
  if (!cs?.hasNewer || cs.loadingNewer || cs.syncedTo === undefined) return 0;
  const ep = epoch;
  const since = seq;
  const from = cs.syncedTo;
  setState((s) => patchComments(s, threadId, { loadingNewer: true }));
  try {
    const got = await api.comments(threadId, { includeDeleted: true, afterObjIndex: from, limit: COMMENT_PAGE });
    const hasNewer = got.length === COMMENT_PAGE;
    commit(ep, (s) => {
      const cur = s.comments[threadId];
      const t = s.threads[threadId];
      const syncedTo = hasNewer ? got[got.length - 1].objIndex : Math.max(lastLoaded(got), t?.lastObjIndex ?? 0);
      const hi = hasNewer ? syncedTo : Infinity;
      const items = reconcileWindow(cur.items, got, from + 1, hi, touchedSince('c', since), { min: -Infinity, max: hi });
      return patchComments(s, threadId, { items, hasNewer, syncedTo, loadingNewer: false });
    });
    return got.length;
  } catch (e) {
    commit(ep, (s) => patchComments(s, threadId, { loadingNewer: false }));
    fail(tr('store.actions.couldnTLoadNewer'), e, () => void loadNewerComments(threadId));
    return 0;
  }
}

export async function loadOlderComments(threadId: Id): Promise<number> {
  const cs = getState().comments[threadId];
  if (!cs?.hasOlder || cs.loadingOlder || cs.syncedFrom === undefined) return 0;
  const ep = epoch;
  const since = seq;
  const to = cs.syncedFrom;
  setState((s) => patchComments(s, threadId, { loadingOlder: true }));
  try {
    const got = await api.comments(threadId, { includeDeleted: true, beforeObjIndex: to, limit: COMMENT_PAGE });
    const hasOlder = got.length === COMMENT_PAGE;
    const lo = hasOlder ? got[0].objIndex : 1;
    commit(ep, (s) => {
      const cur = s.comments[threadId];
      const items = reconcileWindow(cur.items, got, lo, to - 1, touchedSince('c', since));
      return patchComments(s, threadId, { items, hasOlder, syncedFrom: lo, loadingOlder: false });
    });
    return got.length;
  } catch (e) {
    commit(ep, (s) => patchComments(s, threadId, { loadingOlder: false }));
    fail(tr('store.actions.couldnTLoadEarlier'), e, () => void loadOlderComments(threadId));
    return 0;
  }
}

// Why the open thread is in my Inbox, for the Thread details panel: kept on the thread with its
// Inbox flags, so the panel and the Inbox row read the same answer. Resolves to the triage, or null
// when the thread isn't in my Inbox or is done; throws when the server can't be reached.
export async function loadThreadTriage(threadId: Id): Promise<InboxTriage | null> {
  const fresh = await api.threadTriage(threadId);
  setState((s) => {
    const cur = s.threads[threadId];
    if (!cur) return s;
    const next: Thread = { ...cur, inInbox: fresh.inInbox ?? cur.inInbox, done: fresh.done ?? cur.done, mutedUntil: 'mutedUntil' in fresh ? fresh.mutedUntil : cur.mutedUntil };
    if (fresh.triage) next.triage = fresh.triage;
    else delete next.triage;
    return { ...s, threads: { ...s.threads, [threadId]: next } };
  });
  return fresh.triage ?? null;
}

// Every page up to the newest, so the closing comment of a closed thread is in the window.
export async function loadNewestComments(threadId: Id, maxPages = 20): Promise<void> {
  for (let i = 0; i < maxPages && getState().comments[threadId]?.hasNewer; i++) if (!(await loadNewerComments(threadId))) break;
}

export async function revealComment(threadId: Id, commentId: Id, maxPages = 20): Promise<boolean> {
  const has = () => getState().comments[threadId]?.items.some((c) => c.id === commentId) ?? false;
  for (let i = 0; i < maxPages && !has(); i++) {
    const cs = getState().comments[threadId];
    if (!cs) return false;
    const n = cs.hasOlder ? await loadOlderComments(threadId) : cs.hasNewer ? await loadNewerComments(threadId) : 0;
    if (!n) break;
  }
  if (!has()) {
    for (let i = 0; i < maxPages && !has() && getState().comments[threadId]?.hasNewer; i++) if (!(await loadNewerComments(threadId))) break;
  }
  return has();
}

export async function markThreadRead(threadId: Id): Promise<void> {
  const s0 = getState();
  const t = s0.threads[threadId];
  const upTo = readableUpTo(s0, threadId);
  if (!t || upTo === null || (t.lastReadObjIndex ?? -1) >= upTo) return;
  const prev = t.lastReadObjIndex;
  const ep = epoch;
  localReads.set('t' + threadId, ++seq);
  setState((s) => (s.threads[threadId] ? upsertThread(s, { ...s.threads[threadId], lastReadObjIndex: upTo }) : s));
  try {
    await api.markThreadRead(threadId, upTo);
    if (ep === epoch) refreshUnread();
  } catch (e) {
    if (aborted(e)) return;
    commit(ep, (s) => (s.threads[threadId] ? upsertThread(s, { ...s.threads[threadId], lastReadObjIndex: prev }) : s));
  }
}

export async function markThreadUnread(threadId: Id, fromObjIndex?: number): Promise<void> {
  const t = getState().threads[threadId];
  if (!t) return;
  const ep = epoch;
  localReads.set('t' + threadId, ++seq);
  const boundary = fromObjIndex === undefined ? t.lastObjIndex - 1 : fromObjIndex - 1;
  setState((s) => upsertThread(s, { ...t, lastReadObjIndex: Math.max(-1, boundary) }));
  try {
    await api.markThreadUnread(threadId, fromObjIndex);
    if (ep === epoch) refreshUnread();
  } catch (e) {
    commit(ep, (s) => upsertThread(s, t));
    fail(tr('store.actions.couldnTMarkIt'), e);
  }
}

const nowSec = () => Math.floor(Date.now() / 1000);

export function undoToast(message: string, undo: () => void): number {
  return toast({ message, actionLabel: undoText.undoLabel, action: undo, timeoutMs: 6000 });
}

export async function setThreadRead(threadId: Id, read: boolean, withUndo = true): Promise<void> {
  const t = getState().threads[threadId];
  if (!t) return;
  const prev = t.lastReadObjIndex ?? -1;
  if (read) {
    await markThreadRead(threadId);
    if (withUndo && (getState().threads[threadId]?.lastReadObjIndex ?? -1) > prev) {
      undoToast(undoText.read('thread', true), () => void markThreadUnread(threadId, prev + 1));
    }
    return;
  }
  await markThreadUnread(threadId);
  if (withUndo && (getState().threads[threadId]?.lastReadObjIndex ?? -1) < t.lastObjIndex) {
    undoToast(undoText.read('thread', false), () => void setThreadRead(threadId, true, false));
  }
}

export async function refreshUnread(): Promise<void> {
  const ws = getState().wsId;
  if (!ws) return;
  try {
    const unread = await api.unread(ws);
    setState((s) => ({ ...s, unread }));
  } catch {
    /* counts refresh again on the next event */
  }
}

// had: on Undo of Done, the reminderAt the thread had, so its Reminder label comes back.
export async function setDone(threadId: Id, done: boolean, withUndo = true, had?: number | null): Promise<void> {
  const t = getState().threads[threadId];
  if (!t) return;
  setState((s) => upsertThread(s, { ...t, done, inInbox: true, ...(had ? { reminderAt: had } : {}) }));
  try {
    await (had && !done ? api.threadAction(threadId, 'undone', { reminderAt: had }) : api.threadAction(threadId, done ? 'done' : 'undone'));
    refreshUnread();
    if (withUndo) {
      undoToast(undoText.done(done), () => void setDone(threadId, !done, false, done ? t.reminderAt : null));
    }
  } catch (e) {
    setState((s) => upsertThread(s, t));
    fail(done ? tr('store.actions.couldnTMarkIt2') : tr('store.actions.couldnTMoveIt'), e, () => setDone(threadId, done, withUndo, had));
  }
}

// The last save or unsave of each thread, so an older one still reading its details gives way to it.
const starChanges = new Map<Id, number>();

// `details` puts back what an unsaved thread had: its due date, its reminder, whether it was complete.
export async function setStarred(threadId: Id, starred: boolean, withUndo = true, details?: SavedItem): Promise<void> {
  const s0 = getState();
  const t = s0.threads[threadId];
  if (!t) return;
  const key = savedKey('thread', threadId);
  const item = s0.savedItems.items[key];
  const place = s0.saved.ids.indexOf(threadId);
  const change = ++seq;
  starChanges.set(threadId, change);
  setState((s) => {
    let next = upsertThread(s, { ...t, starred });
    // Saved lists the thread at once; the server's saved_item event fills in the rest.
    const items = { ...next.savedItems.items };
    if (starred) items[key] ??= details ?? { targetType: 'thread', targetId: threadId, threadId, conversationId: null, state: 'open', dueAt: null, remindAt: null, savedAt: Math.floor(Date.now() / 1000), completedAt: null, thread: next.threads[threadId] };
    else delete items[key];
    next = { ...next, savedItems: { ...next.savedItems, items } };
    if (next.saved.status !== 'ready') return next;
    const ids = starred ? [...new Set([threadId, ...next.saved.ids])] : next.saved.ids.filter((id) => id !== threadId);
    return { ...next, saved: { ...next.saved, ids } };
  });
  try {
    // Read before unsaving: the server forgets them with it.
    const had = !starred && withUndo && s0.wsId ? (await savedDetails(s0, [key])).found.get(key) : undefined;
    // Saved again while that was being read, so there is nothing left to unsave.
    if (starChanges.get(threadId) !== change) return;
    if (details) await api.saveItem('thread', threadId, savedPatchOf(details));
    else await api.threadAction(threadId, starred ? 'star' : 'unstar');
    if (withUndo) undoToast(undoText.save(starred), () => void setStarred(threadId, !starred, false, had));
  } catch (e) {
    setState((s) => {
      const next = upsertThread(s, t);
      const items = { ...next.savedItems.items };
      if (item) items[key] = item;
      else delete items[key];
      const ids = next.saved.ids.filter((id) => id !== threadId);
      if (place >= 0) ids.splice(place, 0, threadId);
      return { ...next, savedItems: { ...next.savedItems, items }, saved: { ...next.saved, ids } };
    });
    fail(tr('store.actions.couldnTUpdateSaved'), e);
  }
}

function patchReactions(r: Reactions, emoji: string, userId: Id, add: boolean): Reactions {
  const users = r[emoji] ?? [];
  const nextUsers = add ? (users.includes(userId) ? users : [...users, userId]) : users.filter((u) => u !== userId);
  const next = { ...r };
  if (nextUsers.length) next[emoji] = nextUsers;
  else delete next[emoji];
  return next;
}

function findReactions(s: State, type: ReactionTarget, id: Id): Reactions | null {
  if (type === 'thread') return s.threads[id]?.reactions ?? null;
  const pool = type === 'comment' ? Object.values(s.comments) : Object.values(s.messages);
  for (const p of pool) {
    const hit = (p.items as (Comment | Message)[]).find((x) => x.id === id);
    if (hit) return hit.reactions;
  }
  return null;
}

export async function toggleReaction(type: ReactionTarget, id: Id, emoji: string): Promise<void> {
  const s0 = getState();
  const me = s0.me!.id;
  const before = findReactions(s0, type, id) ?? {};
  const add = !(before[emoji] ?? []).includes(me);
  const optimistic = patchReactions(before, emoji, me, add);
  setState((s) => applyEvent(s, { type: 'reaction.updated', data: { targetType: type, targetId: id, reactions: optimistic } }));
  try {
    const res = add ? await api.addReaction(type, id, emoji) : await api.removeReaction(type, id, emoji);
    if (res?.reactions) setState((s) => applyEvent(s, { type: 'reaction.updated', data: { targetType: type, targetId: id, reactions: res.reactions } }));
  } catch (e) {
    setState((s) => applyEvent(s, { type: 'reaction.updated', data: { targetType: type, targetId: id, reactions: before } }));
    fail(tr('store.actions.couldnTUpdateThe'), e);
  }
}

const failedInputs = new Map<Id, { threadId: Id; input: PostInput; key: string }>();

function restoreFailed(s: State, threadId: Id, items: Comment[]): Comment[] {
  const shown = new Set([...failedInputs.values()].map((f) => f.key));
  if (!s.me) return items;
  const missing = failedFor(s.me.id, threadId).filter((f) => !shown.has(f.key));
  if (!missing.length) return items;
  const t = s.threads[threadId];
  const restored = missing.map((f): Comment => {
    const id = tempSeq--;
    failedInputs.set(id, { threadId, input: f.input, key: f.key });
    return {
      id, threadId, channelId: t?.channelId ?? 0, workspaceId: s.wsId!, creator: f.userId, content: f.input.content,
      postedAt: f.postedAt, objIndex: (t?.lastObjIndex ?? 0) + 0.5, attachments: f.input.attachments ?? [], reactions: {}, failed: true,
    };
  });
  return [...items, ...restored];
}

export async function postComment(threadId: Id, input: PostInput, keepFailed = false, failedKey?: string): Promise<void> {
  const s0 = getState();
  const t = s0.threads[threadId];
  const temp: Comment = {
    id: tempSeq--,
    threadId,
    channelId: t?.channelId ?? 0,
    workspaceId: s0.wsId!,
    creator: s0.me!.id,
    content: input.content,
    postedAt: Math.floor(Date.now() / 1000),
    objIndex: (t?.lastObjIndex ?? 0) + 0.5,
    attachments: input.attachments ?? [],
    reactions: {},
  };
  setState((s) => {
    const cs = s.comments[threadId] ?? { items: [], status: 'ready' as const };
    return { ...s, comments: { ...s.comments, [threadId]: { ...cs, items: [...cs.items, temp] } } };
  });
  const ep = epoch;
  const since = seq;
  try {
    const c = await api.addComment(threadId, input);
    if (failedKey) forgetFailed(failedKey);
    commit(ep, (s) => {
      const cs = s.comments[threadId];
      const items = cs.items.filter((x) => x.id !== temp.id);
      const next = { ...s, comments: { ...s.comments, [threadId]: { ...cs, items } } };
      if (touchedSince('c', since)(c.id)) return next;
      touch('c' + c.id);
      return applyEvent(next, { type: 'comment.created', data: c });
    });
  } catch (e) {
    commit(ep, (s) => {
      const cs = s.comments[threadId];
      if (!cs) return s;
      const items = keepFailed ? cs.items.map((x) => (x.id === temp.id ? { ...x, failed: true } : x)) : cs.items.filter((x) => x.id !== temp.id);
      return { ...s, comments: { ...s.comments, [threadId]: { ...cs, items } } };
    });
    if (!keepFailed) throw e;
    const key = failedKey ?? newFailedKey();
    rememberFailed({ key, userId: s0.me!.id, threadId, input, postedAt: temp.postedAt });
    failedInputs.set(temp.id, { threadId, input, key });
  }
}

function dropTemp(threadId: Id, tempId: Id): void {
  failedInputs.delete(tempId);
  setState((s) => {
    const cs = s.comments[threadId];
    return cs ? { ...s, comments: { ...s.comments, [threadId]: { ...cs, items: cs.items.filter((x) => x.id !== tempId) } } } : s;
  });
}

export async function retryComment(threadId: Id, tempId: Id): Promise<void> {
  const failed = failedInputs.get(tempId);
  if (!failed) return;
  dropTemp(threadId, tempId);
  await postComment(failed.threadId, failed.input, true, failed.key);
}

export function discardFailedComment(threadId: Id, tempId: Id): void {
  const failed = failedInputs.get(tempId);
  if (failed) forgetFailed(failed.key);
  dropTemp(threadId, tempId);
}

export async function editComment(c: Comment, content: string): Promise<void> {
  const ep = epoch;
  touch('c' + c.id);
  const since = seq;
  const optimistic = { ...c, content, lastEditedAt: Math.floor(Date.now() / 1000) };
  setState((s) => replaceComment(s, optimistic));
  try {
    const saved = await api.updateComment(c.id, content);
    commit(ep, (s) => (touchedSince('c', since)(c.id) ? s : replaceComment(s, saved)));
  } catch (e) {
    commit(ep, (s) => (touchedSince('c', since)(c.id) ? s : replaceComment(s, c)));
    throw e;
  }
}

function replaceComment(s: State, c: Comment): State {
  const cs = s.comments[c.threadId];
  if (!cs) return s;
  return { ...s, comments: { ...s.comments, [c.threadId]: { ...cs, items: cs.items.map((x) => (x.id === c.id ? c : x)) } } };
}

export function deleteComment(c: Comment): void {
  touch('c' + c.id, true);
  setState((s) => applyEvent(s, { type: 'comment.deleted', data: { id: c.id, threadId: c.threadId } }));
  let undone = false;
  const ep = epoch;
  const restore = () => commit(ep, (s) => {
    touch('c' + c.id);
    const cs = s.comments[c.threadId];
    if (!cs || cs.items.some((x) => x.id === c.id && !x.deleted)) return s;
    const items = cs.items.some((x) => x.id === c.id) ? cs.items.map((x) => (x.id === c.id ? c : x)) : [...cs.items, c].sort((a, b) => a.objIndex - b.objIndex);
    return { ...s, comments: { ...s.comments, [c.threadId]: { ...cs, items } } };
  });
  const timer = setTimeout(async () => {
    if (undone) return;
    try {
      await api.deleteComment(c.id);
    } catch (e) {
      restore();
      fail(tr('store.actions.couldnTDeleteThe'), e);
    }
  }, 6000);
  toast({
    message: tr('store.actions.commentDeleted'),
    actionLabel: tr('store.actions.undo'),
    timeoutMs: 6000,
    action: () => {
      undone = true;
      clearTimeout(timer);
      restore();
    },
  });
}

function findPost(s: State, type: ReactionTarget, id: Id): Thread | Comment | Message | null {
  if (type === 'thread') return s.threads[id] ?? null;
  const pool = type === 'comment' ? Object.values(s.comments) : Object.values(s.messages);
  for (const p of pool) {
    const hit = (p.items as (Comment | Message)[]).find((x) => x.id === id);
    if (hit) return hit;
  }
  return null;
}

export async function deleteAttachment(type: ReactionTarget, id: Id, url: string): Promise<boolean> {
  const before = findPost(getState(), type, id);
  if (!before || !before.attachments.some((a) => a.url === url)) return false;
  const next = { ...before, attachments: before.attachments.filter((a) => a.url !== url) };
  const apply = (item: Thread | Comment | Message) => setState((s) => applyEvent(s, { type: type + '.updated', data: item }));
  const ep = epoch;
  apply(next);
  try {
    const saved = await api.setAttachments(type, id, next.attachments);
    commit(ep, (s) => applyEvent(s, { type: type + '.updated', data: { ...before, ...saved } }));
    return true;
  } catch (e) {
    commit(ep, (s) => applyEvent(s, { type: type + '.updated', data: before }));
    fail(tr('store.actions.couldnTDeleteThe2'), e);
    return false;
  }
}

// Removes a post's link preview for everyone, at once, with a toast to bring it back.
export async function removeLinkPreview(type: ReactionTarget, id: Id): Promise<boolean> {
  const before = findPost(getState(), type, id);
  if (!before?.linkPreview) return false;
  const apply = (item: Thread | Comment | Message) => setState((s) => applyEvent(s, { type: type + '.updated', data: item }));
  const ep = epoch;
  apply({ ...before, linkPreview: null });
  try {
    const saved = await api.setLinkPreview(type, id, false);
    commit(ep, (s) => applyEvent(s, { type: type + '.updated', data: { ...before, ...saved } }));
  } catch (e) {
    commit(ep, (s) => applyEvent(s, { type: type + '.updated', data: before }));
    fail(tr('store.actions.couldnTRemoveThePreview'), e);
    return false;
  }
  toast({
    message: tr('store.actions.previewRemoved'),
    actionLabel: tr('store.actions.undo'),
    timeoutMs: 6000,
    action: () => {
      apply(before);
      void api.setLinkPreview(type, id, true).then(
        (saved) => commit(epoch, (s) => applyEvent(s, { type: type + '.updated', data: { ...before, ...saved } })),
        (e) => {
          const now = findPost(getState(), type, id);
          if (now) apply({ ...now, linkPreview: null });
          fail(tr('store.actions.couldnTRestoreThePreview'), e);
        },
      );
    },
  });
  return true;
}

export async function ensureChannel(channelId: Id): Promise<void> {
  const s = getState();
  if (s.channels[channelId] || !s.wsId) return;
  const ep = epoch;
  try {
    const all = await api.channels(s.wsId, 'all');
    commit(ep, (cur) => {
      const missing = all.filter((c) => !cur.channels[c.id]);
      return missing.length ? { ...cur, channels: { ...cur.channels, ...Object.fromEntries(missing.map((c) => [c.id, c])) } } : cur;
    });
  } catch {
    /* the thread still reads; only the footer state is unknown */
  }
}

export async function createThread(channelId: Id, input: NewThreadInput): Promise<Thread> {
  const t = await api.createThread(channelId, input);
  setState((s) => upsertThread(s, { ...t, lastReadObjIndex: t.lastObjIndex }));
  return t;
}

export async function updateThread(t: Thread, patch: { title?: string; content?: string }): Promise<void> {
  setState((s) => upsertThread(s, { ...t, ...patch }));
  try {
    const saved = await api.updateThread(t.id, patch);
    setState((s) => upsertThread(s, saved));
  } catch (e) {
    setState((s) => upsertThread(s, t));
    throw e;
  }
}

export const MESSAGE_PAGE = 100;
const MESSAGE_SYNC_PAGE = 200;
const MESSAGE_SYNC_MAX_PAGES = 5;

type MessagesState = State['messages'][Id];

function patchMessages(s: State, id: Id, p: Partial<MessagesState>): State {
  const cur = s.messages[id] ?? { items: [], status: 'idle' as const };
  return { ...s, messages: { ...s.messages, [id]: { ...cur, ...p } } };
}

// Conversation messages are numbered from 0 (thread comments from 1).
const FIRST_MESSAGE = 0;

export async function loadConversation(id: Id): Promise<void> {
  const cur = getState().messages[id];
  if (cur?.status === 'ready' && cur.syncedTo !== undefined) return catchUpConversation(id);
  setState((s) => patchMessages(s, id, { status: cur?.items.length ? 'ready' : 'loading', error: undefined }));
  const ep = epoch;
  const since = seq;
  try {
    const [conv, page] = await Promise.all([api.conversation(id), api.messages(id, { limit: MESSAGE_PAGE, includeDeleted: true })]);
    const hasOlder = page.length === MESSAGE_PAGE;
    const lo = hasOlder ? page[0].objIndex : FIRST_MESSAGE;
    commit(ep, (s) => {
      const items = reconcileWindow(s.messages[id]?.items ?? [], page, lo, Infinity, touchedSince('m', since), { min: lo, max: Infinity });
      const next = patchMessages(s, id, { items, status: 'ready', error: undefined, hasOlder, hasNewer: false, syncedFrom: lo, syncedTo: Math.max(conv.lastObjIndex, lastLoaded(page)) });
      return { ...next, conversations: { ...next.conversations, [id]: fromServer(s.conversations[id], conv, since, 'v' + id) } };
    });
  } catch (e) {
    if (aborted(e)) return;
    if (denied(e)) {
      commit(ep, (s) => patchMessages(evictConversation(s, id), id, { items: [], status: 'error', error: errorMessage(e) }));
      return;
    }
    commit(ep, (s) => patchMessages(s, id, { status: 'error', error: errorMessage(e) }));
  }
}

async function catchUpConversation(id: Id): Promise<void> {
  const ms = getState().messages[id];
  if (!ms || ms.syncedTo === undefined) return loadConversation(id);
  const ep = epoch;
  const since = seq;
  const from = ms.syncedFrom ?? FIRST_MESSAGE;
  try {
    const conv = await api.conversation(id);
    const maxPages = Math.ceil(Math.max(0, ms.syncedTo - from + 1) / MESSAGE_SYNC_PAGE) + MESSAGE_SYNC_MAX_PAGES;
    const fetched: Message[] = [];
    let after = from - 1;
    let complete = false;
    let back: Message[] | null = null;
    for (let page = 0; page < maxPages; page++) {
      const got = await api.messages(id, { afterObjIndex: after, limit: MESSAGE_SYNC_PAGE, includeDeleted: true });
      if (ep !== epoch) return;
      if (page === 0 && positionsMoved(ms.items, got)) {
        back = await readBackTo(ms.items, (before) => api.messages(id, { beforeObjIndex: before, limit: MESSAGE_SYNC_PAGE, includeDeleted: true }), maxPages);
        if (ep !== epoch) return;
        if (back) break;
      }
      fetched.push(...got);
      if (got.length < MESSAGE_SYNC_PAGE) {
        complete = true;
        break;
      }
      after = got[got.length - 1].objIndex;
    }
    if (complete) {
      commit(ep, (s) => {
        const cur = s.messages[id];
        if (!cur) return s;
        const items = reconcileWindow(cur.items, fetched, from, Infinity, touchedSince('m', since));
        const next = patchMessages(s, id, { items, status: 'ready', syncedTo: Math.max(conv.lastObjIndex, lastLoaded(fetched)) });
        return { ...next, conversations: { ...next.conversations, [id]: fromServer(s.conversations[id], conv, since, 'v' + id) } };
      });
      return;
    }
    const latest = back ?? await api.messages(id, { limit: MESSAGE_PAGE, includeDeleted: true });
    const lo = latest.length ? latest[0].objIndex : FIRST_MESSAGE;
    commit(ep, (s) => {
      const cur = s.messages[id];
      if (!cur) return s;
      const items = reconcileWindow(cur.items, latest, lo, Infinity, touchedSince('m', since), { min: lo, max: Infinity });
      const next = patchMessages(s, id, { items, status: 'ready', hasOlder: lo > FIRST_MESSAGE, syncedFrom: lo, syncedTo: Math.max(conv.lastObjIndex, lastLoaded(latest)) });
      return { ...next, conversations: { ...next.conversations, [id]: fromServer(s.conversations[id], conv, since, 'v' + id) } };
    });
  } catch (e) {
    if (aborted(e)) return;
    if (denied(e)) {
      commit(ep, (s) => evictConversation(s, id));
      return;
    }
    fail(tr('store.actions.couldnTRefreshThe'), e, () => void catchUpConversation(id));
  }
}

export async function loadOlderMessages(id: Id, limit = MESSAGE_PAGE): Promise<number> {
  const ms = getState().messages[id];
  if (!ms || !ms.hasOlder || ms.loadingOlder || ms.syncedFrom === undefined) return 0;
  const ep = epoch;
  const since = seq;
  const to = ms.syncedFrom;
  setState((s) => patchMessages(s, id, { loadingOlder: true }));
  try {
    const older = await api.messages(id, { beforeObjIndex: to, limit, includeDeleted: true });
    const hasOlder = older.length === limit;
    const lo = hasOlder ? older[0].objIndex : FIRST_MESSAGE;
    commit(ep, (s) => {
      const cur = s.messages[id];
      const items = reconcileWindow(cur.items, older, lo, to - 1, touchedSince('m', since));
      return patchMessages(s, id, { items, hasOlder, syncedFrom: lo, loadingOlder: false });
    });
    return older.length;
  } catch (e) {
    commit(ep, (s) => patchMessages(s, id, { loadingOlder: false }));
    fail(tr('store.actions.couldnTLoadEarlier2'), e, () => void loadOlderMessages(id));
    return 0;
  }
}

// Conversations marked unread while open. Coming back to the window leaves them unread, until a new
// message arrives or the person leaves the conversation.
const keptUnread = new Set<Id>();
export const isKeptUnread = (id: Id) => keptUnread.has(id);
export const releaseUnread = (id: Id): void => void keptUnread.delete(id);

export async function markConversationRead(id: Id): Promise<void> {
  releaseUnread(id);
  const c = getState().conversations[id];
  if (!c || c.lastReadObjIndex >= c.lastObjIndex) return;
  const ep = epoch;
  localReads.set('v' + id, ++seq);
  setState((s) => ({ ...s, conversations: { ...s.conversations, [id]: { ...c, lastReadObjIndex: c.lastObjIndex } } }));
  try {
    await api.markConversationRead(id);
    if (ep === epoch) refreshUnread();
  } catch (e) {
    if (aborted(e)) return;
    commit(ep, (s) => (s.conversations[id] ? { ...s, conversations: { ...s.conversations, [id]: { ...s.conversations[id], lastReadObjIndex: c.lastReadObjIndex } } } : s));
  }
}

export async function postMessage(conversationId: Id, input: PostInput): Promise<void> {
  const s0 = getState();
  const c = s0.conversations[conversationId];
  const temp: Message = {
    id: tempSeq--,
    conversationId,
    workspaceId: s0.wsId!,
    creator: s0.me!.id,
    content: input.content,
    postedAt: Math.floor(Date.now() / 1000),
    objIndex: (c?.lastObjIndex ?? 0) + 0.5,
    attachments: input.attachments ?? [],
    reactions: {},
  };
  const drop = (s: State) => {
    const ms = s.messages[conversationId];
    return ms ? { ...s, messages: { ...s.messages, [conversationId]: { ...ms, items: ms.items.filter((x) => x.id !== temp.id) } } } : s;
  };
  setState((s) => {
    const ms = s.messages[conversationId] ?? { items: [], status: 'ready' as const };
    return { ...s, messages: { ...s.messages, [conversationId]: { ...ms, items: [...ms.items, temp] } } };
  });
  const ep = epoch;
  const since = seq;
  try {
    const m = await api.addMessage(conversationId, input);
    commit(ep, (s) => {
      if (touchedSince('m', since)(m.id)) return drop(s);
      touch('m' + m.id);
      return applyEvent(drop(s), { type: 'message.created', data: m });
    });
  } catch (e) {
    commit(ep, drop);
    throw e;
  }
}

export async function editMessage(m: Message, content: string): Promise<void> {
  const ep = epoch;
  setState((s) => applyEvent(s, { type: 'message.updated', data: { ...m, content } }));
  try {
    const saved = await api.updateMessage(m.id, content);
    commit(ep, (s) => applyEvent(s, { type: 'message.updated', data: saved }));
  } catch (e) {
    commit(ep, (s) => applyEvent(s, { type: 'message.updated', data: m }));
    throw e;
  }
}

export async function deleteMessage(m: Message): Promise<boolean> {
  const ep = epoch;
  setState((s) => applyEvent(s, { type: 'message.deleted', data: { id: m.id, conversationId: m.conversationId } }));
  try {
    await api.deleteMessage(m.id);
    return true;
  } catch (e) {
    commit(ep, (s) => applyEvent(s, { type: 'message.updated', data: { ...m, deleted: false } }));
    fail(tr('store.actions.couldnTDeleteThe3'), e);
    return false;
  }
}

// The server decides which chat opens: it reopens theirs, and this page may not hold every one.
export async function startConversation(userIds: Id[]): Promise<Conversation> {
  const { wsId, me } = getState();
  let c: Conversation;
  try {
    c = await api.createConversation(wsId!, userIds);
  } catch (e) {
    // A guest, a block, a note to yourself or no network: the chat that's here still opens.
    const here = reopenedConversation(Object.values(getState().conversations), wsId!, me ? [...new Set([...userIds, me.id])] : userIds);
    if (!here) throw e;
    return here;
  }
  setState((s) => applyEvent(s, { type: 'conversation.updated', data: c }));
  return c;
}

export async function channelAction(id: Id, action: 'join' | 'leave' | 'favorite' | 'unfavorite'): Promise<void> {
  const ch = getState().channels[id];
  if (!ch) return;
  const optimistic = {
    join: { isMember: true },
    leave: { isMember: false, favorited: false },
    favorite: { favorited: true },
    unfavorite: { favorited: false },
  }[action];
  setState((s) => applyEvent(s, { type: 'channel.updated', data: { ...ch, ...optimistic } }));
  try {
    const saved = await api.channelAction(id, action);
    if (saved) setState((s) => applyEvent(s, { type: 'channel.updated', data: { ...s.channels[id], ...saved } }));
    if (action === 'join') refreshAfterAccess(id);
  } catch (e) {
    setState((s) => applyEvent(s, { type: 'channel.updated', data: ch }));
    fail(tr('store.actions.couldnTUpdateThe2'), e);
  }
}

export async function createChannel(input: ChannelInput & { name: string; userIds?: Id[]; generalThread?: boolean }) {
  const ch = await api.createChannel(getState().wsId!, input);
  setState((s) => ({ ...s, channels: { ...s.channels, [ch.id]: { ...ch, isMember: true } } }));
  return ch;
}


function patchThreadFor(threadId: Id, patch: Partial<Thread>, ep: number): void {
  commit(ep, (s) => (s.threads[threadId] ? upsertThread(s, { ...s.threads[threadId], ...patch }) : s));
}

export async function muteThread(threadId: Id, until: number | null, withUndo = true): Promise<void> {
  const t = getState().threads[threadId];
  if (!t) return;
  const prev = t.mutedUntil ?? null;
  const ep = epoch;
  setState((s) => upsertThread(s, { ...t, mutedUntil: until }));
  try {
    await api.muteThread(threadId, until);
    if (!withUndo) return;
    const undo = () => void muteThread(threadId, prev && prev > nowSec() ? prev : null, false);
    undoToast(until ? undoText.mute('thread', until, nowSec()) : undoText.unmute('thread'), undo);
  } catch (e) {
    patchThreadFor(threadId, { mutedUntil: prev }, ep);
    fail(tr('store.actions.couldnTUpdateMute'), e);
  }
}

export async function setPinned(threadId: Id, pinned: boolean): Promise<void> {
  const t = getState().threads[threadId];
  if (!t) return;
  const ep = epoch;
  setState((s) => upsertThread(s, { ...t, pinned, pinnedAt: pinned ? nowSec() : null }));
  try {
    const saved = await api.threadAction(threadId, pinned ? 'pin' : 'unpin');
    commit(ep, (s) => (saved?.id ? upsertThread(s, saved) : s));
  } catch (e) {
    patchThreadFor(threadId, { pinned: t.pinned, pinnedAt: t.pinnedAt ?? null }, ep);
    fail(pinned ? tr('store.actions.couldnTPinThe') : tr('store.actions.couldnTUnpinThe'), e);
  }
}

async function closeOrReopen(threadId: Id, closed: boolean, comment?: string, summary = false): Promise<boolean> {
  const t = getState().threads[threadId];
  if (!t) return false;
  const text = comment?.trim();
  const ep = epoch;
  setState((s) => upsertThread(s, { ...t, closed }));
  try {
    if (text) {
      await postComment(threadId, { content: text, threadAction: closed ? 'close' : 'reopen', ...(closed && summary ? { summary: true } : {}) });
    } else {
      const saved = await api.threadAction(threadId, closed ? 'close' : 'reopen');
      commit(ep, (s) => (saved?.id ? upsertThread(s, saved) : s));
    }
    return true;
  } catch (e) {
    patchThreadFor(threadId, { closed: t.closed }, ep);
    fail(closed ? tr('store.actions.couldnTCloseThe') : tr('store.actions.couldnTReopenThe'), e);
    return false;
  }
}

export const closeThread = (threadId: Id, conclusion?: string, summary = false) => closeOrReopen(threadId, true, conclusion, summary);
export const reopenThread = (threadId: Id, comment?: string) => closeOrReopen(threadId, false, comment);

// After a close that asked for it: the notes go through the same route as Save to Notion. The thread is
// already closed, so a failure says so rather than undoing anything.
export async function saveNotesToNotion(threadId: Id, destination: string): Promise<boolean> {
  try {
    await integrationsApi.saveToNotion(threadId);
    toast({ message: tr('threadDialogs.notesSavedToNotion', { destination }) });
    return true;
  } catch (e) {
    fail(tr('threadDialogs.couldntSaveNotes'), e, () => void saveNotesToNotion(threadId, destination));
    return false;
  }
}

export async function moveThread(threadId: Id, channelId: Id): Promise<boolean> {
  const t = getState().threads[threadId];
  if (!t || t.channelId === channelId) return false;
  const ep = epoch;
  try {
    const saved = await api.moveThread(threadId, channelId);
    touch('t' + threadId);
    commit(ep, (s) => upsertThread(s, { ...s.threads[threadId], ...saved }));
    return true;
  } catch (e) {
    fail(tr('store.actions.couldnTMoveThe'), e);
    return false;
  }
}

export async function renameThread(threadId: Id, title: string): Promise<boolean> {
  const t = getState().threads[threadId];
  const next = title.trim();
  if (!t || !next || next === t.title) return false;
  try {
    await updateThread(t, { title: next });
    return true;
  } catch (e) {
    fail(tr('store.actions.couldnTRenameThe'), e);
    return false;
  }
}

export async function deleteThread(threadId: Id): Promise<boolean> {
  const ep = epoch;
  try {
    await api.deleteThread(threadId);
    touch('t' + threadId, true);
    commit(ep, (s) => evictThread(s, threadId));
    refreshUnread();
    return true;
  } catch (e) {
    fail(tr('store.actions.couldnTDeleteThe4'), e);
    return false;
  }
}

export type BulkAction = 'done' | 'undone' | 'read' | 'unread' | 'star' | 'unstar';
const BULK_UNDO: Record<BulkAction, BulkAction> = { done: 'undone', undone: 'done', read: 'unread', unread: 'read', star: 'unstar', unstar: 'star' };
const BULK_TEXT: Record<BulkAction, MessageKey> = { done: 'store.actions.bulk.done', undone: 'store.actions.bulk.undone', read: 'store.actions.bulk.read', unread: 'store.actions.bulk.unread', star: 'store.actions.bulk.star', unstar: 'store.actions.bulk.unstar' };

function bulkPatch(t: Thread, action: BulkAction): Thread {
  switch (action) {
    case 'done': return { ...t, done: true, inInbox: true };
    case 'undone': return { ...t, done: false, inInbox: true };
    case 'star': return { ...t, starred: true };
    case 'unstar': return { ...t, starred: false };
    case 'read': return { ...t, lastReadObjIndex: t.lastObjIndex };
    case 'unread': return { ...t, lastReadObjIndex: Math.max(-1, t.lastObjIndex - 1) };
  }
}

// Whether the action does anything to the thread. Undo leaves the rest as they were.
const BULK_CHANGES: Record<BulkAction, (t: Thread) => boolean> = {
  done: (t) => !t.done,
  undone: (t) => !!t.done || !t.inInbox,
  read: (t) => (t.lastReadObjIndex ?? -1) < t.lastObjIndex,
  unread: (t) => (t.lastReadObjIndex ?? -1) >= t.lastObjIndex,
  star: (t) => !t.starred,
  unstar: (t) => !!t.starred,
};

// How much of a bulk change went through. The server takes each call all or none, so a big
// selection goes in chunks, in order: left holds the threads that did not change.
export type BulkResult = { changed: number; left: Id[] };

// The server's caps per call (server/src/routes/threads.ts MAX_INBOX and MAX_MOVE).
export const BULK_STATE_CHUNK = 500;
export const BULK_MOVE_CHUNK = 200;

export function chunked<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

// Several threads at once (POST /workspaces/:ws/inbox/bulk): applied here first, put back if the
// server refuses. A chunk the server refuses rolls back with every chunk after it.
// reminders: on Undo of Done, the reminderAt each thread had (setDone's had).
export async function bulkThreads(ids: Id[], action: BulkAction, withUndo = true, reminders = new Map<Id, number>()): Promise<BulkResult> {
  const s0 = getState();
  const ws = s0.wsId;
  let before = ids.map((id) => s0.threads[id]).filter((t): t is Thread => !!t);
  if (!ws || !before.length) return { changed: 0, left: ids };
  const change = ++seq;
  if (action === 'star' || action === 'unstar') before.forEach((t) => starChanges.set(t.id, change));
  setState((s) => before.reduce((acc, t) => upsertThread(acc, bulkPatch(acc.threads[t.id] ?? t, action)), s));
  // Read before unsaving: the server forgets the due dates and reminders with it.
  let details = new Map<string, SavedItem>();
  if (action === 'unstar' && withUndo) {
    details = (await savedDetails(s0, before.filter((t) => t.starred).map((t) => savedKey('thread', t.id)))).found;
    // Saved again while they were being read: those stay saved.
    before = before.filter((t) => starChanges.get(t.id) === change);
  }
  const chunks = chunked(before, BULK_STATE_CHUNK);
  let changed = 0;
  let error: unknown = null;
  for (const chunk of chunks) {
    try {
      await api.bulkInbox(ws, chunk.map((t) => t.id), action, chunk.flatMap((t) => (reminders.has(t.id) ? [{ threadId: t.id, reminderAt: reminders.get(t.id)! }] : [])));
      changed += chunk.length;
    } catch (e) {
      error = e;
      break;
    }
  }
  const undone = before.slice(changed);
  if (undone.length) setState((s) => undone.reduce((acc, t) => upsertThread(acc, t), s));
  if (changed) {
    void refreshUnread();
    if (action === 'done' || action === 'undone') void Promise.all([loadInbox('active', true, ws), loadInbox('done', true, ws)]);
    if (action === 'star' || action === 'unstar') void loadSaved(ws);
  }
  const left = undone.map((t) => t.id);
  if (error !== null) {
    if (changed) toast({ tone: 'error', message: tr('lists.partialBulk', { done: changed, total: before.length }) });
    else fail(tr('store.actions.couldnTChangeThose'), error);
    return { changed, left };
  }
  if (withUndo && changed) {
    const message = tr(BULK_TEXT[action], { count: changed });
    const altered = before.filter(BULK_CHANGES[action]);
    const undo = altered.map((t) => t.id);
    const had = new Map(action === 'done' ? altered.flatMap((t) => (t.reminderAt ? [[t.id, t.reminderAt] as const] : [])) : []);
    if (undo.length) undoToast(message, () => void (action === 'unstar' ? saveAgain(undo, details) : bulkThreads(undo, BULK_UNDO[action], false, had)));
    else toast({ message });
  }
  return { changed, left };
}

// Undo of a bulk unsave: threads with a due date, a reminder or a completed state go back one by one,
// a few at a time, since the bulk call only saves.
async function saveAgain(ids: Id[], details: Map<string, SavedItem>): Promise<void> {
  const had = (id: Id) => {
    const item = details.get(savedKey('thread', id));
    return item && (item.dueAt !== null || item.remindAt !== null || item.state === 'completed') ? item : undefined;
  };
  const plain = ids.filter((id) => !had(id));
  if (plain.length) await bulkThreads(plain, 'star', false);
  for (const group of chunked(ids.filter(had), 5)) await Promise.all(group.map((id) => setStarred(id, true, false, had(id))));
}

// An approval policy can hold a move for an agent's credentials: the server answers 202 with the
// approval in place of { ok, count }, and the threads stay where they are until someone approves.
const heldForApproval = (r: unknown) => !!r && typeof r === 'object' && (r as { ok?: unknown }).ok !== true;

export async function bulkMoveThreads(ids: Id[], channelId: Id): Promise<BulkResult> {
  const moved: Id[] = [];
  let sent = 0;
  let held = false;
  let error: unknown = null;
  for (const chunk of chunked(ids, BULK_MOVE_CHUNK)) {
    try {
      const r = await api.bulkMove(chunk, channelId);
      if (heldForApproval(r)) held = true;
      else moved.push(...chunk);
      sent += chunk.length;
    } catch (e) {
      error = e;
      break;
    }
  }
  const s = getState();
  const from = new Set(moved.map((id) => s.threads[id]?.channelId).filter((c): c is Id => c !== undefined));
  if (moved.length) for (const c of [...from, channelId]) void loadChannelThreads(c, true);
  const left = ids.slice(sent);
  if (error !== null) {
    if (sent) toast({ tone: 'error', message: tr('lists.partialBulk', { done: sent, total: ids.length }) });
    else fail(tr('store.actions.couldnTMoveThose'), error);
  } else if (held) {
    // A held move still ends select mode: the request is made, and nothing is left to retry.
    toast({ message: tr('lists.moveSentForApproval') });
  } else {
    toast({ message: tr('store.actions.movedThreads', { count: moved.length, channel: s.channels[channelId]?.name ?? tr('ui.systemMessage.channelFallback') }) });
  }
  return { changed: sent, left };
}

export async function markAllDone(): Promise<void> {
  const s0 = getState();
  const ws = s0.wsId;
  if (!ws) return;
  const before = s0;
  const ids = s0.inbox.active.ids;
  const ep = epoch;
  setState((s) => ids.reduce((acc, id) => (acc.threads[id] ? upsertThread(acc, { ...acc.threads[id], done: true, inInbox: true }) : acc), s));
  try {
    await api.markAllDone(ws);
    refreshUnread();
  } catch (e) {
    commit(ep, (s) => ids.reduce((acc, id) => (before.threads[id] ? upsertThread(acc, before.threads[id]) : acc), s));
    fail(tr('store.actions.couldnTMarkEverything'), e, () => void markAllDone());
  }
}

export async function markAllRead(): Promise<void> {
  const s0 = getState();
  const ws = s0.wsId;
  if (!ws) return;
  const ids = s0.inbox.active.ids.filter((id) => s0.threads[id] && (s0.threads[id].lastReadObjIndex ?? -1) < s0.threads[id].lastObjIndex);
  const ep = epoch;
  ids.forEach((id) => localReads.set('t' + id, ++seq));
  setState((s) => ids.reduce((acc, id) => upsertThread(acc, { ...acc.threads[id], lastReadObjIndex: acc.threads[id].lastObjIndex }), s));
  try {
    await api.markAllRead(ws);
    if (ep === epoch) refreshUnread();
  } catch (e) {
    commit(ep, (s) => ids.reduce((acc, id) => (acc.threads[id] ? upsertThread(acc, { ...acc.threads[id], lastReadObjIndex: s0.threads[id].lastReadObjIndex }) : acc), s));
    fail(tr('store.actions.couldnTMarkEverything2'), e, () => void markAllRead());
  }
}

function patchConversation(s: State, id: Id, patch: Partial<Conversation>): State {
  const c = s.conversations[id];
  return c ? { ...s, conversations: { ...s.conversations, [id]: { ...c, ...patch } } } : s;
}

export async function markConversationUnread(id: Id, fromObjIndex?: number): Promise<void> {
  const c = getState().conversations[id];
  if (!c) return;
  const ep = epoch;
  localReads.set('v' + id, ++seq);
  const boundary = Math.max(-1, (fromObjIndex ?? c.lastObjIndex) - 1);
  keptUnread.add(id);
  setState((s) => patchConversation(s, id, { lastReadObjIndex: boundary }));
  try {
    await api.markConversationUnread(id, fromObjIndex);
    if (ep === epoch) refreshUnread();
  } catch (e) {
    releaseUnread(id);
    commit(ep, (s) => patchConversation(s, id, { lastReadObjIndex: c.lastReadObjIndex }));
    fail(tr('store.actions.couldnTMarkIt'), e);
  }
}

export async function setConversationRead(id: Id, read: boolean, withUndo = true): Promise<void> {
  const c = getState().conversations[id];
  if (!c) return;
  const prev = c.lastReadObjIndex;
  if (read) {
    await markConversationRead(id);
    if (withUndo && (getState().conversations[id]?.lastReadObjIndex ?? -1) > prev) {
      undoToast(undoText.read('conversation', true), () => void markConversationUnread(id, prev + 1));
    }
    return;
  }
  await markConversationUnread(id);
  if (withUndo && (getState().conversations[id]?.lastReadObjIndex ?? -1) < c.lastObjIndex) {
    undoToast(undoText.read('conversation', false), () => void setConversationRead(id, true, false));
  }
}

export async function markAllConversationsRead(): Promise<void> {
  const s0 = getState();
  const ws = s0.wsId;
  if (!ws) return;
  const ids = s0.conversationList.ids.filter((id) => s0.conversations[id] && s0.conversations[id].lastReadObjIndex < s0.conversations[id].lastObjIndex);
  const ep = epoch;
  ids.forEach((id) => localReads.set('v' + id, ++seq));
  setState((s) => ids.reduce((acc, id) => patchConversation(acc, id, { lastReadObjIndex: acc.conversations[id].lastObjIndex }), s));
  try {
    await api.markAllConversationsRead(ws);
    if (ep === epoch) refreshUnread();
  } catch (e) {
    commit(ep, (s) => ids.reduce((acc, id) => patchConversation(acc, id, { lastReadObjIndex: s0.conversations[id].lastReadObjIndex }), s));
    fail(tr('store.actions.couldnTMarkAll'), e, () => void markAllConversationsRead());
  }
}

export async function muteConversation(id: Id, until: number | null, withUndo = true): Promise<void> {
  const c = getState().conversations[id];
  if (!c) return;
  const prev = c.mutedUntil ?? null;
  const ep = epoch;
  setState((s) => patchConversation(s, id, { mutedUntil: until }));
  try {
    await api.muteConversation(id, until);
    if (!withUndo) return;
    const undo = () => void muteConversation(id, prev && prev > nowSec() ? prev : null, false);
    undoToast(until ? undoText.mute('conversation', until, nowSec()) : undoText.unmute('conversation'), undo);
  } catch (e) {
    commit(ep, (s) => patchConversation(s, id, { mutedUntil: prev }));
    fail(tr('store.actions.couldnTUpdateMute'), e);
  }
}

export async function renameConversation(id: Id, title: string | null): Promise<boolean> {
  const c = getState().conversations[id];
  if (!c) return false;
  const next = title?.trim() || null;
  const ep = epoch;
  setState((s) => patchConversation(s, id, { title: next }));
  try {
    const saved = await api.renameConversation(id, next);
    commit(ep, (s) => patchConversation(s, id, saved?.id ? saved : { title: next }));
    return true;
  } catch (e) {
    commit(ep, (s) => patchConversation(s, id, { title: c.title ?? null }));
    fail(tr('store.actions.couldnTRenameThe2'), e);
    return false;
  }
}

export async function addConversationUsers(id: Id, userIds: Id[]): Promise<boolean> {
  if (!userIds.length) return false;
  const ep = epoch;
  try {
    const saved = await api.addConversationUsers(id, userIds);
    if (saved?.id) commit(ep, (s) => applyEvent(s, { type: 'conversation.updated', data: saved }));
    return true;
  } catch (e) {
    fail(tr('store.actions.couldnTAddPeople'), e);
    return false;
  }
}

export async function removeConversationUser(id: Id, userId: Id): Promise<boolean> {
  const c = getState().conversations[id];
  if (!c) return false;
  const ep = epoch;
  const leaving = userId === getState().me?.id;
  try {
    await api.removeConversationUser(id, userId);
    commit(ep, (s) => (leaving
      ? applyEvent(s, { type: 'conversation.updated', data: { ...s.conversations[id], removed: true } })
      : patchConversation(s, id, { userIds: s.conversations[id]?.userIds.filter((u) => u !== userId) ?? [] })));
    return true;
  } catch (e) {
    fail(leaving ? tr('store.actions.couldnTLeaveThe') : tr('store.actions.couldnTRemoveThat'), e);
    return false;
  }
}

export const leaveConversation = (id: Id) => removeConversationUser(id, getState().me!.id);

export async function archiveConversation(id: Id, archived: boolean): Promise<void> {
  const c = getState().conversations[id];
  if (!c) return;
  const ep = epoch;
  const inList = (s: State, on: boolean): State => {
    const ids = s.conversationList.ids;
    if (on === ids.includes(id)) return s;
    const next = on ? sortConversations([...ids, id], s.conversations) : ids.filter((x) => x !== id);
    return { ...s, conversationList: { ...s.conversationList, ids: next } };
  };
  setState((s) => inList(patchConversation(s, id, { archived }), !archived));
  try {
    await api.conversationAction(id, archived ? 'archive' : 'unarchive');
    if (ep === epoch) refreshUnread();
  } catch (e) {
    commit(ep, (s) => inList(patchConversation(s, id, { archived: !!c.archived }), !c.archived));
    fail(archived ? tr('store.actions.couldnTArchiveThe') : tr('store.actions.couldnTUnarchiveThe'), e);
  }
}

export async function loadArchivedConversations(ws: Id = getState().wsId!): Promise<Id[]> {
  const ep = epoch;
  const list = await api.conversations(ws, '1');
  commit(ep, (s) => {
    const convs = { ...s.conversations };
    list.forEach((c) => (convs[c.id] = { ...convs[c.id], ...c }));
    return { ...s, conversations: convs };
  });
  return list.map((c) => c.id);
}

function patchChannel(s: State, id: Id, patch: Partial<Channel>): State {
  const ch = s.channels[id];
  return ch ? { ...s, channels: { ...s.channels, [id]: { ...ch, ...patch } } } : s;
}

export async function updateChannel(id: Id, input: ChannelInput): Promise<boolean> {
  const ch = getState().channels[id];
  if (!ch) return false;
  const ep = epoch;
  setState((s) => patchChannel(s, id, input));
  try {
    const saved = await api.updateChannel(id, input);
    commit(ep, (s) => patchChannel(s, id, saved ?? {}));
    return true;
  } catch (e) {
    commit(ep, (s) => patchChannel(s, id, ch));
    fail(tr('store.actions.couldnTSaveThe'), e);
    return false;
  }
}

export async function setChannelMembers(id: Id, userIds: Id[]): Promise<boolean> {
  const ch = getState().channels[id];
  if (!ch) return false;
  const ep = epoch;
  try {
    const saved = await api.setChannelMembers(id, userIds);
    commit(ep, (s) => patchChannel(s, id, saved ?? { memberIds: userIds }));
    return true;
  } catch (e) {
    fail(tr('store.actions.couldnTUpdateThe3'), e);
    return false;
  }
}

export async function archiveChannel(id: Id, archived: boolean): Promise<boolean> {
  const ch = getState().channels[id];
  if (!ch) return false;
  const ep = epoch;
  setState((s) => patchChannel(s, id, { archived }));
  try {
    const saved = await api.channelAction(id, archived ? 'archive' : 'unarchive');
    commit(ep, (s) => patchChannel(s, id, saved ?? {}));
    return true;
  } catch (e) {
    commit(ep, (s) => patchChannel(s, id, { archived: ch.archived }));
    fail(archived ? tr('store.actions.couldnTArchiveThe2') : tr('store.actions.couldnTUnarchiveThe2'), e);
    return false;
  }
}

export async function muteChannel(id: Id, until: number | null): Promise<void> {
  const ch = getState().channels[id];
  if (!ch) return;
  const ep = epoch;
  setState((s) => patchChannel(s, id, { mutedUntil: until }));
  try {
    await api.muteChannel(id, until);
  } catch (e) {
    commit(ep, (s) => patchChannel(s, id, { mutedUntil: ch.mutedUntil ?? null }));
    fail(tr('store.actions.couldnTUpdateMute'), e);
  }
}

export async function setChannelAutoRead(id: Id, enabled: boolean): Promise<void> {
  const ch = getState().channels[id];
  if (!ch) return;
  const ep = epoch;
  setState((s) => patchChannel(s, id, { autoReadDaily: enabled }));
  try {
    await api.setChannelAutoRead(id, enabled);
  } catch (e) {
    commit(ep, (s) => patchChannel(s, id, { autoReadDaily: !!ch.autoReadDaily }));
    fail(tr('store.actions.couldnTUpdateAutoRead'), e);
  }
}

// Which posts in an alerts channel notify the person: saved at once, put back if the server says no.
export async function setChannelNotify(id: Id, level: ChannelNotify): Promise<void> {
  const ch = getState().channels[id];
  if (!ch) return;
  const ep = epoch;
  setState((s) => patchChannel(s, id, { notify: level }));
  try {
    await api.setChannelNotify(id, level);
  } catch (e) {
    commit(ep, (s) => patchChannel(s, id, { notify: ch.notify ?? null }));
    fail(tr('store.actions.couldnTUpdateNotifications'), e);
  }
}

export async function deleteChannel(id: Id): Promise<boolean> {
  const ep = epoch;
  try {
    await api.deleteChannel(id);
    commit(ep, (s) => applyEvent(s, { type: 'channel.deleted', data: { id } }));
    refreshUnread();
    return true;
  } catch (e) {
    fail(tr('store.actions.couldnTDeleteThe5'), e);
    return false;
  }
}

// The first-run tour was finished or skipped. It's kept on the device at once, so it doesn't show
// again here, and sent to the server, which tells the person's other apps. Offline, or when the
// request fails, it's sent again once the browser is back online. Never shows an error.
export async function completeTour(): Promise<void> {
  const me = getState().me;
  if (!me) return;
  rememberTourDone(localStore(), me.id);
  if (me.tourCompletedAt != null) return;
  setMe({ ...me, tourCompletedAt: Math.floor(Date.now() / 1000) });
  try {
    const saved = await api.completeTour();
    applyMe(saved, {});
  } catch {
    if (typeof window === 'undefined') return;
    const retry = () => {
      window.removeEventListener('online', retry);
      if (getState().me?.id === me.id) void api.completeTour().then((saved) => applyMe(saved, {}), () => undefined);
    };
    window.addEventListener('online', retry);
  }
}

function applyMe(user: User | undefined, fallback: Partial<User>): void {
  const me = getState().me;
  if (!me) return;
  setMe(user && user.id === me.id ? user : { ...me, ...fallback });
}

export async function setAway(away: Away): Promise<boolean> {
  try {
    applyMe(await api.setAway(away), { away });
    return true;
  } catch (e) {
    fail(tr('store.actions.couldnTSetYour'), e);
    return false;
  }
}

export async function clearAway(): Promise<boolean> {
  try {
    applyMe(await api.clearAway(), { away: null });
    return true;
  } catch (e) {
    fail(tr('store.actions.couldnTClearYour'), e);
    return false;
  }
}

export async function setSnooze(until: number): Promise<boolean> {
  try {
    applyMe(await api.setSnooze(until), { snoozeUntil: until });
    return true;
  } catch (e) {
    fail(tr('store.actions.couldnTSnoozeNotifications'), e);
    return false;
  }
}

export async function clearSnooze(): Promise<boolean> {
  try {
    applyMe(await api.clearSnooze(), { snoozeUntil: null });
    return true;
  } catch (e) {
    fail(tr('store.actions.couldnTTurnNotifications'), e);
    return false;
  }
}

export async function setDnd(dnd: DoNotDisturb): Promise<boolean> {
  try {
    applyMe(await api.setDnd(dnd), { dnd });
    return true;
  } catch (e) {
    fail(tr('store.actions.couldnTSaveYour'), e);
    return false;
  }
}

export async function clearDnd(): Promise<boolean> {
  try {
    applyMe(await api.clearDnd(), { dnd: null });
    return true;
  } catch (e) {
    fail(tr('store.actions.couldnTRemoveYour'), e);
    return false;
  }
}

let rt: RealtimeClient | null = null;
let createSocket: ((url: string) => SocketLike) | undefined;
const openContext: { threadId: Id | null; conversationId: Id | null } = { threadId: null, conversationId: null };

export function setSocketFactory(f: (url: string) => SocketLike): void {
  createSocket = f;
}

export function setOpenContext(ctx: Partial<typeof openContext>): void {
  Object.assign(openContext, ctx);
}

export function openThreadId(): Id | null {
  return openContext.threadId;
}

export async function catchUp(): Promise<void> {
  const s = getState();
  if (!s.wsId) return;
  const tasks: Promise<unknown>[] = [refreshUnread()];
  if (s.inbox.active.status === 'ready') tasks.push(loadInbox('active', true));
  if (s.inbox.done.status === 'ready') tasks.push(loadInbox('done', true));
  if (s.inboxFavorites.status === 'ready') tasks.push(loadInboxFavorites(s.wsId, true));
  for (const [cid, l] of Object.entries(s.channelThreads)) if (l.status === 'ready') tasks.push(loadChannelThreads(Number(cid), true));
  if (openContext.threadId) tasks.push(catchUpThread(openContext.threadId));
  if (openContext.conversationId) tasks.push(loadConversation(openContext.conversationId));
  if (s.scheduled.status !== 'idle') tasks.push(loadScheduled(s.wsId, true));
  if (s.savedItems.open !== 'idle') tasks.push(loadSavedItems(s.wsId, 'open', true));
  if (s.savedItems.completed !== 'idle') tasks.push(loadSavedItems(s.wsId, 'completed', true));
  tasks.push(loadOpenFollowUps(s.wsId, true));
  const ep = epoch;
  const since = seq;
  tasks.push(api.conversations(s.wsId).then((cs) => commit(ep, (st) => cs.reduce((acc, c) => applyEvent(acc, { type: 'conversation.updated', data: fromServer(acc.conversations[c.id], c, since, 'v' + c.id) }), st))));
  await Promise.allSettled(tasks);
}

function catchUpThread(threadId: Id): Promise<void> {
  return syncComments(threadId);
}

function noteEvent(ev: RealtimeEvent): void {
  const d = ev.data as { id?: Id; threadId?: Id; conversationId?: Id };
  switch (ev.type) {
    case 'comment.created':
    case 'comment.updated':
      touch('c' + d.id);
      if (d.threadId) touch('t' + d.threadId);
      break;
    case 'comment.deleted':
      touch('c' + d.id, true);
      break;
    case 'message.created':
    case 'message.updated':
      touch('m' + d.id);
      if (d.conversationId) touch('v' + d.conversationId);
      break;
    case 'message.deleted':
      touch('m' + d.id, true);
      break;
    case 'thread.created':
    case 'thread.updated':
      touch('t' + d.id);
      break;
    case 'thread.deleted':
      touch('t' + d.id, true);
      break;
    case 'inbox.updated':
      touch('t' + d.threadId);
      break;
    case 'conversation.created':
    case 'conversation.updated':
      touch('v' + d.id);
      break;
  }
}

function refreshAfterAccess(channelId: Id): void {
  if (getState().channelThreads[channelId]) void loadChannelThreads(channelId, true);
  void refreshUnread();
}

type ChannelGone = { channelId: Id; threadIds: Id[] };
const channelGoneListeners = new Set<(gone: ChannelGone) => void>();

export function onChannelDeleted(fn: (gone: ChannelGone) => void): () => void {
  channelGoneListeners.add(fn);
  return () => void channelGoneListeners.delete(fn);
}

export function teamDeleted(id: Id): void {
  const inside = getState().wsId === id;
  setState((s) => ({ ...s, workspaces: s.workspaces.filter((w) => w.id !== id) }));
  if (inside) window.location.assign('/');
}

// A workspace's name, logo, accent or settings changed, here or by another admin. The role in the
// event isn't the viewer's, so the one already held is kept.
export function workspaceSaved(saved: Partial<Workspace> & { id: Id }): void {
  const before = getState().workspaces.find((w) => w.id === saved.id)?.aiEnabled;
  setState((s) => ({ ...s, workspaces: s.workspaces.map((w) => (w.id === saved.id ? { ...w, ...saved, role: w.role } : w)) }));
  // AI sorting is part of the inbox's order, so an inbox on screen is listed again when the switch moves.
  const s = getState();
  if (s.wsId === saved.id && saved.aiEnabled !== undefined && saved.aiEnabled !== before && s.inbox.active.status !== 'idle') void loadInbox('active', true, saved.id);
}

export function handleEvent(ev: RealtimeEvent): void {
  // Handed to a native shell whichever workspace it's for; a browser has nothing to do with it.
  if (ev.type === 'notification') return void nativeNotify(ev.data);
  // A team deleted by its admin: it goes from the list, and anyone inside it is sent home.
  if (ev.type === 'workspace.deleted') return void teamDeleted((ev.data as { id: Id }).id);
  if (ev.type === 'workspace.updated') return void workspaceSaved(ev.data as Workspace);
  const s0 = getState();
  if (ev.workspaceId !== undefined && s0.wsId !== null && ev.workspaceId !== s0.wsId) return;
  noteEvent(ev);
  handleRunEvent(ev);
  if (ev.type.startsWith('approval.')) return emitApprovalEvent(ev.type, ev.data);
  if (ev.type.startsWith('interaction.')) return emitInteractionEvent(ev.data);
  noteScheduledEvent(s0, ev);
  setState((s) => applyEvent(s, ev));
  if (ev.type === 'channel.deleted') {
    const channelId = (ev.data as { id: Id }).id;
    const gone = { channelId, threadIds: Object.values(s0.threads).filter((t) => t.channelId === channelId).map((t) => t.id) };
    channelGoneListeners.forEach((fn) => fn(gone));
  }
  if (ev.type === 'channel.updated' || ev.type === 'channel.created') {
    const ch = ev.data as { id: Id; isMember?: boolean; public?: boolean };
    const before = s0.channels[ch.id];
    const gained = (ch.isMember && !before?.isMember) || (ch.public && before && !before.public);
    if (gained) refreshAfterAccess(ch.id);
  }
  if (ev.type === 'inbox.updated') {
    const d = ev.data as { threadId: Id; state: Partial<Thread> };
    if (!s0.threads[d.threadId] && d.state?.inInbox) void fetchThreadInto(d.threadId, d.state);
  }
}

async function fetchThreadInto(threadId: Id, state: Partial<Thread>): Promise<void> {
  const ep = epoch;
  const since = seq;
  try {
    const t = await api.thread(threadId);
    commit(ep, (s) => (s.threads[threadId] && touchedSince('t', since)(threadId) ? s : upsertThread(s, { ...t, ...state })));
  } catch {
    /* the next inbox refresh picks it up */
  }
}

export function startRealtime(): void {
  if (rt) return;
  rt = new RealtimeClient({
    url: websocketUrl(),
    createSocket,
    onEvent: handleEvent,
    onStatus: (status) => setState((s) => (s.realtime === status ? s : { ...s, realtime: status })),
    onReconnect: () => void catchUp(),
  });
  rt.start();
  window.addEventListener('online', onOnline);
  document.addEventListener('visibilitychange', onVisible);
}

function onOnline() {
  rt?.reconnectNow();
}

function onVisible() {
  if (document.visibilityState === 'visible') rt?.reconnectNow();
}

export function stopRealtime(): void {
  if (!rt) return;
  rt.stop();
  rt = null;
  window.removeEventListener('online', onOnline);
  document.removeEventListener('visibilitychange', onVisible);
}

export function sendTyping(target: { threadId?: Id; conversationId?: Id }): void {
  rt?.send({ type: 'typing', ...target });
}
