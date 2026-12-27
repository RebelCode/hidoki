import type {
  Channel,
  Comment,
  Conversation,
  Group,
  Id,
  InboxSettings,
  InboxTriage,
  MentionItem,
  Message,
  Poll,
  Reactions,
  RealtimeEvent,
  SavedItem,
  SavedTargetType,
  RecurringThread,
  FollowUp,
  FollowUpSuggestion,
  FollowUpSuggestionInput,
  ScheduledPost,
  Thread,
  ThreadTemplate,
  UnreadCounts,
  User,
  Workspace,
  WorkspaceUser,
} from '../api/types.ts';
import type { RealtimeStatus } from '../realtime/client.ts';
import { mergePoll } from '../lib/polls.ts';
import { previewContent } from '../lib/preview.ts';

export type LoadStatus = 'idle' | 'loading' | 'ready' | 'error';

export interface ListState {
  ids: Id[];
  status: LoadStatus;
  error?: string;
  hasMore?: boolean;
  // Where older rows start when the last page stopped short of the last row it looked at.
  next?: { before: number; beforeId: Id };
}

export interface ItemsState<T> {
  items: T[];
  status: LoadStatus;
  error?: string;
  notFound?: boolean;
  hasOlder?: boolean;
  loadingOlder?: boolean;
  hasNewer?: boolean;
  loadingNewer?: boolean;
  syncedFrom?: number;
  syncedTo?: number;
}

export interface Toast {
  id: number;
  message: string;
  tone?: 'error' | 'info';
  actionLabel?: string;
  action?: () => void;
  timeoutMs?: number;
}

export interface TypingEntry {
  userId: Id;
  until: number;
}

export const TYPING_MS = 6000;

export interface State {
  auth: 'unknown' | 'anon' | 'authed' | 'needsSetup' | 'error';
  bootError?: string;
  me: User | null;
  // The server offers the butler to this person (capabilities.butler on /auth/me).
  butler: boolean;
  // A model is set up, so closing a thread can offer a drafted summary (capabilities.summaries).
  summaries: boolean;
  workspaces: Workspace[];
  wsId: Id | null;
  users: Record<Id, WorkspaceUser>;
  groups: Group[];
  channels: Record<Id, Channel>;
  channelsStatus: LoadStatus;
  unread: UnreadCounts | null;
  threads: Record<Id, Thread>;
  inbox: { active: ListState; done: ListState };
  // Read threads with nothing new for the person's window, loaded apart from active.
  inboxQuiet: ListState;
  // How the Inbox is shown: the saved grouping and quiet window, and this session's filters.
  inboxView: InboxView;
  channelThreads: Record<Id, ListState>;
  channelClosed: Record<Id, ListState>;
  inboxFavorites: ListState;
  mentions: ListState;
  mentionItems: Record<Id, MentionItem>;
  saved: ListState;
  // Threads in the alerts channels the person has joined (the Alerts page).
  alerts: ListState;
  comments: Record<Id, ItemsState<Comment>>;
  conversations: Record<Id, Conversation>;
  conversationList: ListState;
  messages: Record<Id, ItemsState<Message>>;
  typing: Record<string, TypingEntry>;
  typers: Record<string, TypingEntry[]>;
  realtime: RealtimeStatus;
  toasts: Toast[];
  // Send later: the person's own scheduled and failed posts in this workspace, by id.
  scheduled: ScheduledState;
  // Saved as a Later list: threads, comments and messages, by savedKey.
  savedItems: SavedItemsState;
  // Polls shown on cards, by id. Live counts come from poll.updated; myOptionIds from your own reads.
  polls: Record<Id, Poll>;
  // Each channel's thread templates and recurring threads, once something has asked for them.
  templates: Record<Id, ThreadTemplate[]>;
  recurring: Record<Id, RecurringThread[]>;
  // Follow-ups seen anywhere (on posts, in lists, from events) by id, and which lists have loaded.
  followUps: FollowUpsState;
  // Suggested follow-ups the person asked the AI for, keyed t<threadId> or c<conversationId>. Only in
  // memory: not persisted, not synced, gone on reload or sign-out (store/followUpSuggestions.ts).
  followUpSuggestions: Record<string, SuggestionsCard>;
}

export type SuggestionError = 'limit' | 'busy' | 'failed' | 'offline' | 'noModel' | 'aiOff' | 'noAccess';

// One suggestion on the card. created holds the follow-up made from it while Undo is offered.
export interface SuggestionRow extends FollowUpSuggestion {
  key: string;
  status: 'open' | 'creating' | 'created';
  created?: FollowUp;
  error?: string;
  // The post it came from was deleted, so it can't be created any more.
  sourceGone?: boolean;
}

export interface SuggestionsCard {
  place: 'thread' | 'conversation';
  status: 'loading' | 'ready' | 'error';
  rows: SuggestionRow[];
  // How many came back, for the screen reader line; null while loading.
  found: number | null;
  error?: SuggestionError;
  // What was asked, so Try again asks the same.
  input: FollowUpSuggestionInput;
}

export interface SavedItemsState {
  items: Record<string, SavedItem>;
  open: LoadStatus;
  completed: LoadStatus;
  error?: string;
}

export const savedKey = (type: SavedTargetType, id: Id) => `${type}:${id}`;
export const emptySaved = (): SavedItemsState => ({ items: {}, open: 'idle', completed: 'idle' });

export type FollowUpListKey = 'assignee:open' | 'creator:open' | 'assignee:done' | 'creator:done';

export interface FollowUpsState {
  items: Record<Id, FollowUp>;
  // Deleted since they were loaded: a post's older copy can't bring them back.
  gone: Record<Id, true>;
  lists: Partial<Record<FollowUpListKey, LoadStatus>>;
  error?: string;
}

export const emptyFollowUps = (): FollowUpsState => ({ items: {}, gone: {}, lists: {} });

export interface ScheduledState {
  items: Record<Id, ScheduledPost>;
  status: LoadStatus;
  error?: string;
}

// Soonest first, as the Scheduled tab lists them.
export const scheduledList = (s: ScheduledState): ScheduledPost[] => Object.values(s.items).sort((a, b) => a.sendAt - b.sendAt || a.id - b.id);

// Templates by name; recurring threads next to run first, paused last, as the server lists them.
export const sortTemplates = (list: ThreadTemplate[]) => [...list].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) || a.id - b.id);
export const sortRecurring = (list: RecurringThread[]) =>
  [...list].sort((a, b) => (a.nextAt == null ? 1 : 0) - (b.nextAt == null ? 1 : 0) || (a.nextAt ?? 0) - (b.nextAt ?? 0) || a.id - b.id);

export const emptyList = (): ListState => ({ ids: [], status: 'idle' });

export type InboxView = InboxSettings & { loaded: boolean; unreadOnly: boolean; mentionsOnly: boolean };

// Read, and nothing new for the window: the same rule as the server's, so a thread that comes back to
// life leaves Quiet at once.
export const isQuiet = (t: Thread, quietDays: number, nowSec = Math.floor(Date.now() / 1000)) =>
  quietDays > 0 && (t.lastReadObjIndex ?? -1) >= t.lastObjIndex && t.lastUpdatedAt < nowSec - quietDays * 86_400;

export function initialState(): State {
  return {
    auth: 'unknown',
    me: null,
    butler: false,
    summaries: false,
    workspaces: [],
    wsId: null,
    users: {},
    groups: [],
    channels: {},
    channelsStatus: 'idle',
    unread: null,
    threads: {},
    inbox: { active: emptyList(), done: emptyList() },
    inboxQuiet: emptyList(),
    inboxView: { groupBy: 'date', quietDays: 3, loaded: false, unreadOnly: false, mentionsOnly: false },
    channelThreads: {},
    channelClosed: {},
    inboxFavorites: emptyList(),
    mentions: emptyList(),
    mentionItems: {},
    saved: emptyList(),
    alerts: emptyList(),
    comments: {},
    conversations: {},
    conversationList: emptyList(),
    messages: {},
    typing: {},
    typers: {},
    realtime: 'closed',
    toasts: [],
    scheduled: { items: {}, status: 'idle' },
    savedItems: emptySaved(),
    polls: {},
    templates: {},
    recurring: {},
    followUps: emptyFollowUps(),
    followUpSuggestions: {},
  };
}

export function byLastUpdated(threads: Record<Id, Thread>) {
  return (a: Id, b: Id) => (threads[b]?.lastUpdatedAt ?? 0) - (threads[a]?.lastUpdatedAt ?? 0) || b - a;
}

function upsertById<T extends { id: Id }>(items: T[], item: T, order: (a: T, b: T) => number): T[] {
  const i = items.findIndex((x) => x.id === item.id);
  if (i >= 0 && ((items[i] as { lastEditedAt?: number | null }).lastEditedAt ?? 0) > ((item as { lastEditedAt?: number | null }).lastEditedAt ?? 0)) return items;
  const next = i >= 0 ? items.map((x, j) => (j === i ? { ...x, ...item } : x)) : [...items, item];
  return i >= 0 ? next : next.sort(order);
}

function fitsWindow(list: ItemsState<{ id: Id; objIndex: number }>, item: { id: Id; objIndex: number }): boolean {
  if (list.items.some((x) => x.id === item.id)) return true;
  const loaded = list.items.filter((x) => x.id > 0);
  if (!loaded.length) return !list.hasOlder && !list.hasNewer;
  if (item.objIndex < loaded[0].objIndex) return !list.hasOlder;
  if (item.objIndex > loaded[loaded.length - 1].objIndex) return !list.hasNewer;
  return true;
}

const byObjIndex = (a: { objIndex: number }, b: { objIndex: number }) => a.objIndex - b.objIndex;

function setReactions(state: State, targetType: string, targetId: Id, reactions: Reactions): State {
  if (targetType === 'thread') {
    const t = state.threads[targetId];
    return t ? { ...state, threads: { ...state.threads, [targetId]: { ...t, reactions } } } : state;
  }
  if (targetType === 'comment') {
    for (const [tid, cs] of Object.entries(state.comments)) {
      if (cs.items.some((c) => c.id === targetId)) {
        return { ...state, comments: { ...state.comments, [tid]: { ...cs, items: cs.items.map((c) => (c.id === targetId ? { ...c, reactions } : c)) } } };
      }
    }
    return state;
  }
  for (const [cid, ms] of Object.entries(state.messages)) {
    if (ms.items.some((m) => m.id === targetId)) {
      return { ...state, messages: { ...state.messages, [cid]: { ...ms, items: ms.items.map((m) => (m.id === targetId ? { ...m, reactions } : m)) } } };
    }
  }
  return state;
}

// The Alerts page holds every open thread of a joined, unarchived alerts channel.
function placeInAlerts(state: State, t: Thread): State {
  const l = state.alerts;
  if (l.status !== 'ready') return state;
  const ch = state.channels[t.channelId];
  const want = !!ch?.alerts && !!ch.isMember && !ch.archived && !t.done;
  const has = l.ids.includes(t.id);
  if (!want && !has) return state;
  const ids = want ? [...new Set([...l.ids, t.id])].sort(byLastUpdated({ ...state.threads, [t.id]: t })) : l.ids.filter((id) => id !== t.id);
  return { ...state, alerts: { ...l, ids } };
}

function placeInLists(state: State, t: Thread): State {
  return placeInAlerts(placeInChannelAndInbox(state, t), t);
}

function placeInChannelAndInbox(state: State, t: Thread): State {
  const sort = byLastUpdated({ ...state.threads, [t.id]: t });
  const ch = state.channelThreads[t.channelId];
  const channelThreads = ch && ch.status === 'ready' && !ch.ids.includes(t.id)
    ? { ...state.channelThreads, [t.channelId]: { ...ch, ids: [...ch.ids, t.id].sort(sort) } }
    : ch
      ? { ...state.channelThreads, [t.channelId]: { ...ch, ids: [...ch.ids].sort(sort) } }
      : state.channelThreads;
  let inbox = state.inbox;
  if (t.inInbox !== undefined || t.done !== undefined) {
    const inActive = !!t.inInbox && !t.done;
    const inDone = !!t.done;
    const fix = (l: ListState, want: boolean): ListState => {
      if (l.status !== 'ready') return l;
      const has = l.ids.includes(t.id);
      if (want && !has) return { ...l, ids: [...l.ids, t.id].sort(sort) };
      if (!want && has) return { ...l, ids: l.ids.filter((id) => id !== t.id) };
      return want ? { ...l, ids: [...l.ids].sort(sort) } : l;
    };
    // A thread in Quiet stays there while it's still quiet; new activity or done takes it out.
    const inQuiet = state.inboxQuiet.ids.includes(t.id);
    const stillQuiet = inQuiet && inActive && isQuiet(t, state.inboxView.quietDays);
    const quiet = inQuiet && !stillQuiet ? { ...state.inboxQuiet, ids: state.inboxQuiet.ids.filter((id) => id !== t.id) } : state.inboxQuiet;
    inbox = { active: fix(state.inbox.active, inActive && !stillQuiet), done: fix(state.inbox.done, inDone) };
    return { ...state, channelThreads, inbox, inboxQuiet: quiet, inboxFavorites: fix(state.inboxFavorites, inActive && !!state.channels[t.channelId]?.favorited) };
  }
  return { ...state, channelThreads, inbox };
}

function favoritesForChannel(state: State, channelId: Id): State {
  const l = state.inboxFavorites;
  if (l.status !== 'ready') return state;
  const favorited = !!state.channels[channelId]?.favorited;
  const others = l.ids.filter((id) => state.threads[id]?.channelId !== channelId);
  const mine = favorited ? state.inbox.active.ids.filter((id) => state.threads[id]?.channelId === channelId) : [];
  const ids = [...new Set([...others, ...mine])].sort(byLastUpdated(state.threads));
  return ids.length === l.ids.length && ids.every((id, i) => id === l.ids[i]) ? state : { ...state, inboxFavorites: { ...l, ids } };
}

export function upsertThread(state: State, t: Thread): State {
  const before = state.threads[t.id];
  const merged = { ...before, ...t };
  let next: State = { ...state, threads: { ...state.threads, [t.id]: merged } };
  if (before && before.channelId !== merged.channelId && next.channelThreads[before.channelId]) {
    const old = next.channelThreads[before.channelId];
    next = { ...next, channelThreads: { ...next.channelThreads, [before.channelId]: { ...old, ids: old.ids.filter((id) => id !== t.id) } } };
  }
  return placeInLists(next, merged);
}

export function activeTypers(typers: TypingEntry[] | undefined, now: number, meId?: Id): Id[] {
  return (typers ?? []).filter((e) => e.until > now && e.userId !== meId).map((e) => e.userId);
}

function dropConversation(state: State, id: Id): State {
  if (!state.conversations[id] && !state.messages[id] && !state.conversationList.ids.includes(id)) return state;
  const conversations = { ...state.conversations };
  delete conversations[id];
  const messages = { ...state.messages };
  delete messages[id];
  return { ...state, conversations, messages, conversationList: { ...state.conversationList, ids: state.conversationList.ids.filter((x) => x !== id) } };
}

function clearTyper(state: State, key: string, userId: Id): State {
  const list = state.typers[key];
  if (!list?.some((e) => e.userId === userId)) return state;
  const typing = { ...state.typing };
  if (typing[key]?.userId === userId) delete typing[key];
  return { ...state, typing, typers: { ...state.typers, [key]: list.filter((e) => e.userId !== userId) } };
}

export function applyEvent(state: State, ev: RealtimeEvent): State {
  const next = applyCore(state, ev);
  if (ev.type === 'comment.created') {
    const c = ev.data as Comment;
    return c.creator === null ? next : clearTyper(next, 't' + c.threadId, c.creator);
  }
  if (ev.type === 'message.created') {
    const m = ev.data as Message;
    return clearTyper(next, 'c' + m.conversationId, m.creator);
  }
  return next;
}

function applyCore(state: State, ev: RealtimeEvent): State {
  if (ev.workspaceId !== undefined && state.wsId !== null && ev.workspaceId !== state.wsId) return state;
  const meId = state.me?.id;
  switch (ev.type) {
    case 'thread.created':
    case 'thread.updated':
      return upsertThread(state, ev.data as Thread);
    case 'thread.deleted': {
      const { id } = ev.data as { id: Id };
      const threads = { ...state.threads };
      const t = threads[id];
      delete threads[id];
      const drop = (l: ListState): ListState => ({ ...l, ids: l.ids.filter((x) => x !== id) });
      const channelThreads = t && state.channelThreads[t.channelId]
        ? { ...state.channelThreads, [t.channelId]: drop(state.channelThreads[t.channelId]) }
        : state.channelThreads;
      const channelClosed = Object.fromEntries(Object.entries(state.channelClosed).map(([k, l]) => [k, drop(l)]));
      return { ...state, threads, channelThreads, channelClosed, inboxFavorites: drop(state.inboxFavorites), inbox: { active: drop(state.inbox.active), done: drop(state.inbox.done) }, inboxQuiet: drop(state.inboxQuiet), alerts: drop(state.alerts) };
    }
    case 'comment.created':
    case 'comment.updated': {
      const c = ev.data as Comment;
      let next = state;
      const cs = state.comments[c.threadId];
      if (cs && fitsWindow(cs, c)) next = { ...next, comments: { ...next.comments, [c.threadId]: { ...cs, items: upsertById(cs.items, c, byObjIndex) } } };
      const t = next.threads[c.threadId];
      if (t && ev.type === 'comment.created' && c.objIndex > t.lastObjIndex) {
        const mine = c.creator === meId;
        next = upsertThread(next, {
          ...t,
          lastObjIndex: c.objIndex,
          commentCount: t.commentCount + 1,
          lastUpdatedAt: c.postedAt,
          snippet: previewContent(c),
          snippetCreator: c.creator ?? undefined,
          snippetAttachments: c.attachments.map((x) => ({ fileName: x.fileName, mime: x.mime })),
          lastReadObjIndex: mine ? c.objIndex : t.lastReadObjIndex,
        });
      }
      return next;
    }
    case 'comment.deleted': {
      const { id, threadId } = ev.data as { id: Id; threadId: Id };
      const cs = state.comments[threadId];
      if (!cs) return state;
      return { ...state, comments: { ...state.comments, [threadId]: { ...cs, items: cs.items.map((c) => (c.id === id ? { ...c, deleted: true, content: '', attachments: [], reactions: {}, systemMessage: null, conclusion: false } : c)) } } };
    }
    case 'message.created':
    case 'message.updated': {
      const m = ev.data as Message;
      let next = state;
      const ms = state.messages[m.conversationId];
      if (ms && fitsWindow(ms, m)) next = { ...next, messages: { ...next.messages, [m.conversationId]: { ...ms, items: upsertById(ms.items, m, byObjIndex) } } };
      const c = next.conversations[m.conversationId];
      if (c && ev.type === 'message.created' && m.objIndex > c.lastObjIndex) {
        const mine = m.creator === meId;
        next = {
          ...next,
          conversations: {
            ...next.conversations,
            [c.id]: { ...c, lastObjIndex: m.objIndex, lastActiveAt: m.postedAt, snippet: previewContent(m), snippetCreator: m.creator, snippetAttachments: m.attachments.map((x) => ({ fileName: x.fileName, mime: x.mime })), lastReadObjIndex: mine ? m.objIndex : c.lastReadObjIndex },
          },
        };
        next = { ...next, conversationList: { ...next.conversationList, ids: sortConversations(next.conversationList.ids, next.conversations) } };
      }
      return next;
    }
    case 'message.deleted': {
      const { id, conversationId } = ev.data as { id: Id; conversationId: Id };
      const ms = state.messages[conversationId];
      if (!ms) return state;
      return { ...state, messages: { ...state.messages, [conversationId]: { ...ms, items: ms.items.map((m) => (m.id === id ? { ...m, deleted: true, content: '', attachments: [], reactions: {}, systemMessage: null } : m)) } } };
    }
    case 'conversation.created':
    case 'conversation.updated': {
      const c = ev.data as Conversation & { removed?: boolean };
      if (c.removed) return dropConversation(state, c.id);
      const conversations = { ...state.conversations, [c.id]: { ...state.conversations[c.id], ...c } };
      const listed = state.conversationList.ids;
      const ids = conversations[c.id].archived ? listed.filter((x) => x !== c.id) : listed.includes(c.id) ? listed : [...listed, c.id];
      return { ...state, conversations, conversationList: { ...state.conversationList, ids: sortConversations(ids, conversations) } };
    }
    case 'channel.deleted': {
      const { id } = ev.data as { id: Id };
      const gone = new Set(Object.values(state.threads).filter((t) => t.channelId === id).map((t) => t.id));
      const goneMentions = new Set(state.mentions.ids.filter((m) => {
        const item = state.mentionItems[m];
        return !!item && (item.channelId === id || (item.threadId !== null && gone.has(item.threadId)));
      }));
      if (!state.channels[id] && !gone.size && !goneMentions.size) return state;
      const channels = { ...state.channels };
      delete channels[id];
      const channelThreads = { ...state.channelThreads };
      delete channelThreads[id];
      const channelClosed = { ...state.channelClosed };
      delete channelClosed[id];
      const threads = { ...state.threads };
      const comments = { ...state.comments };
      for (const tid of gone) {
        delete threads[tid];
        delete comments[tid];
      }
      const mentionItems = { ...state.mentionItems };
      for (const m of goneMentions) delete mentionItems[m];
      const drop = (l: ListState): ListState => ({ ...l, ids: l.ids.filter((x) => !gone.has(x)) });
      return {
        ...state, channels, channelThreads, channelClosed, threads, comments, mentionItems,
        mentions: { ...state.mentions, ids: state.mentions.ids.filter((m) => !goneMentions.has(m)) },
        inbox: { active: drop(state.inbox.active), done: drop(state.inbox.done) }, inboxQuiet: drop(state.inboxQuiet),
        inboxFavorites: drop(state.inboxFavorites),
        saved: drop(state.saved),
        alerts: drop(state.alerts),
      };
    }
    case 'channel.created':
    case 'channel.updated': {
      const ch = ev.data as Channel;
      const before = state.channels[ch.id];
      const next = { ...state, channels: { ...state.channels, [ch.id]: { ...before, ...ch } } };
      return !!before?.favorited !== !!next.channels[ch.id].favorited ? favoritesForChannel(next, ch.id) : next;
    }
    case 'reaction.updated': {
      const d = ev.data as { targetType: string; targetId: Id; reactions: Reactions };
      return setReactions(state, d.targetType, d.targetId, d.reactions);
    }
    case 'inbox.updated': {
      const d = ev.data as { threadId: Id; state: Partial<Thread>; triage?: InboxTriage };
      const t = state.threads[d.threadId];
      return t ? upsertThread(state, { ...t, ...d.state, ...(d.triage ? { triage: d.triage } : {}) }) : state;
    }
    case 'unread.updated':
      return { ...state, unread: ev.data as UnreadCounts };
    case 'user.updated': {
      const u = ev.data as User;
      const prev = state.users[u.id];
      const me = state.me?.id === u.id ? { ...state.me, ...u } : state.me;
      if (!prev) return me === state.me ? state : { ...state, me };
      // An update without the email means the server no longer shows it to you, so drop the old copy.
      const next = { ...prev, ...u };
      if (u.email === undefined && me?.id !== u.id) delete next.email;
      return { ...state, me, users: { ...state.users, [u.id]: next } };
    }
    case 'follow_up.updated': {
      const f = (ev.data as { followUp?: FollowUp }).followUp;
      if (!f || (state.wsId !== null && f.workspaceId !== state.wsId)) return state;
      const gone = { ...state.followUps.gone };
      delete gone[f.id];
      return { ...state, followUps: { ...state.followUps, items: { ...state.followUps.items, [f.id]: { ...state.followUps.items[f.id], ...f } }, gone } };
    }
    case 'follow_up.deleted': {
      const { id } = ev.data as { id: Id };
      const items = { ...state.followUps.items };
      delete items[id];
      return { ...state, followUps: { ...state.followUps, items, gone: { ...state.followUps.gone, [id]: true } } };
    }
    case 'scheduled_post.updated': {
      const p = (ev.data as { scheduledPost: ScheduledPost }).scheduledPost;
      if (!p) return state;
      return { ...state, scheduled: { ...state.scheduled, items: { ...state.scheduled.items, [p.id]: p } } };
    }
    case 'saved_item.updated': {
      const item = (ev.data as { item?: SavedItem }).item;
      if (!item) return state;
      const key = savedKey(item.targetType, item.targetId);
      const before = state.savedItems.items[key];
      const merged = { ...before, ...item };
      let next: State = { ...state, savedItems: { ...state.savedItems, items: { ...state.savedItems.items, [key]: merged } } };
      if (item.targetType === 'thread' && next.threads[item.targetId] && !next.threads[item.targetId]!.starred) next = upsertThread(next, { ...next.threads[item.targetId]!, starred: true });
      return next;
    }
    case 'saved_item.deleted': {
      const d = ev.data as { targetType: SavedTargetType; targetId: Id };
      const key = savedKey(d.targetType, d.targetId);
      let next = state;
      if (state.savedItems.items[key]) {
        const items = { ...state.savedItems.items };
        delete items[key];
        next = { ...state, savedItems: { ...state.savedItems, items } };
      }
      if (d.targetType === 'thread' && next.threads[d.targetId]?.starred) next = upsertThread(next, { ...next.threads[d.targetId]!, starred: false });
      return next;
    }
    case 'poll.updated': {
      const p = ev.data as Poll;
      if (!p?.id) return state;
      return { ...state, polls: { ...state.polls, [p.id]: mergePoll(state.polls[p.id], p) } };
    }
    case 'scheduled_post.deleted': {
      const { id } = ev.data as { id: Id };
      if (!state.scheduled.items[id]) return state;
      const items = { ...state.scheduled.items };
      delete items[id];
      return { ...state, scheduled: { ...state.scheduled, items } };
    }
    case 'thread_template.updated': {
      const tpl = (ev.data as { template?: ThreadTemplate }).template;
      const list = tpl && state.templates[tpl.channelId];
      if (!tpl || !list) return state;
      return { ...state, templates: { ...state.templates, [tpl.channelId]: sortTemplates([...list.filter((x) => x.id !== tpl.id), tpl]) } };
    }
    case 'thread_template.deleted': {
      const { id, channelId } = ev.data as { id: Id; channelId: Id };
      const list = state.templates[channelId];
      if (!list) return state;
      return { ...state, templates: { ...state.templates, [channelId]: list.filter((x) => x.id !== id) } };
    }
    case 'recurring_thread.updated': {
      const r = (ev.data as { recurringThread?: RecurringThread }).recurringThread;
      const list = r && state.recurring[r.channelId];
      if (!r || !list) return state;
      return { ...state, recurring: { ...state.recurring, [r.channelId]: sortRecurring([...list.filter((x) => x.id !== r.id), r]) } };
    }
    case 'recurring_thread.deleted': {
      const { id, channelId } = ev.data as { id: Id; channelId: Id };
      const list = state.recurring[channelId];
      if (!list) return state;
      return { ...state, recurring: { ...state.recurring, [channelId]: list.filter((x) => x.id !== id) } };
    }
    case 'typing': {
      const d = ev.data as { userId: Id; threadId?: Id; conversationId?: Id };
      if (d.userId === meId) return state;
      const key = d.threadId ? 't' + d.threadId : 'c' + d.conversationId;
      const now = Date.now();
      const entry = { userId: d.userId, until: now + TYPING_MS };
      const others = (state.typers[key] ?? []).filter((e) => e.until > now && e.userId !== d.userId);
      return { ...state, typing: { ...state.typing, [key]: entry }, typers: { ...state.typers, [key]: [...others, entry] } };
    }
    default:
      return state;
  }
}

export function sortConversations(ids: Id[], conversations: Record<Id, Conversation>): Id[] {
  return [...ids].sort((a, b) => (conversations[b]?.lastActiveAt ?? 0) - (conversations[a]?.lastActiveAt ?? 0));
}
