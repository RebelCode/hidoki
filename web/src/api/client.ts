import type { Logins } from '../lib/signIn.ts';
import type { AccentKey } from '../lib/accent.ts';
import type {
  AiProvider,
  Poll,
  AccountDeletion,
  SavedItem,
  SavedPatch,
  SavedState,
  SavedTargetType,
  FollowUp,
  FollowUpInput,
  InboxTriage,
  FollowUpPatch,
  FollowUpSuggestion,
  FollowUpSuggestionInput,
  ScheduledInput,
  RecurringInput,
  RecurringPatch,
  RecurringThread,
  TemplateInput,
  ThreadTemplate,
  ScheduledPatch,
  ScheduledPost,
  BlockedUser,
  Report,
  ReportReason,
  ReportTarget,
  Agent,
  AgentUsage,
  Budget,
  Interaction,
  InteractionTarget,
  WorkspaceBudget,
  AgentPatch,
  Approval,
  ApprovalPolicy,
  ApprovalPolicyKind,
  ApprovalStatus,
  Approvers,
  NewAgentInput,
  NewAgentKeyInput,
  Attachment,
  BillingInfo,
  Away,
  Channel,
  ChannelNotify,
  ChannelSymbol,
  DoNotDisturb,
  ExtraEmails,
  NotificationSettings,
  InboxSettings,
  Comment,
  Conversation,
  Credential,
  Group,
  Id,
  ImportJob,
  InboxFilter,
  IncomingWebhook,
  Invite,
  InvitePreview,
  MeResponse,
  MentionItem,
  Message,
  PasswordResetResult,
  NewCredentialInput,
  NewThreadInput,
  PostInput,
  ReactionTarget,
  Reactions,
  Role,
  SearchParams,
  SearchResult,
  Session,
  Thread,
  Tombstone,
  CommentTombstone,
  UnreadCounts,
  User,
  Workspace,
  WebhookDelivery,
  WebhookEndpoint,
  WorkspaceUser,
} from './types.ts';
import { t as tr } from '../i18n/index.ts';
import { readOnlyMessage } from '../lib/billing.ts';

export const API_BASE = '/api/v1';

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  // A problem's reason, where the server gives one (a 429's daily_limit or busy).
  readonly reason?: string;

  constructor(status: number, code: string, message: string, reason?: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.reason = reason;
  }

  get isAuth(): boolean {
    return this.status === 401;
  }
}

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export interface UploadOptions {
  onProgress?: (fraction: number) => void;
  signal?: AbortSignal;
}

export type UploadLike = (url: string, form: FormData, opts: UploadOptions) => Promise<Attachment>;

interface Transport {
  fetch: FetchLike;
  upload: UploadLike;
}

const xhrUpload: UploadLike = (url, form, opts) =>
  new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url);
    xhr.withCredentials = true;
    xhr.setRequestHeader('X-Requested-With', 'hidoki');
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) opts.onProgress?.(e.loaded / e.total);
    };
    xhr.onload = () => {
      let body: unknown = null;
      try {
        body = JSON.parse(xhr.responseText);
      } catch {
        body = null;
      }
      if (xhr.status >= 200 && xhr.status < 300) resolve(body as Attachment);
      else reject(toApiError(xhr.status, body));
    };
    xhr.onerror = () => reject(new ApiError(0, 'network', tr('api.networkError')));
    xhr.onabort = () => reject(new ApiError(0, 'aborted', tr('api.uploadCancelled')));
    opts.signal?.addEventListener('abort', () => xhr.abort());
    xhr.send(form);
  });

const transport: Transport = {
  fetch: (input, init) => globalThis.fetch(input, init),
  upload: xhrUpload,
};

let session = new AbortController();

export function abortSession(): void {
  session.abort();
  session = new AbortController();
}

export function setTransport(next: Partial<Transport>): void {
  Object.assign(transport, next);
}

const paymentRequiredListeners = new Set<() => void>();

// Hosted billing: the store hears about a 402 and rechecks which workspaces are read-only.
export function onPaymentRequired(fn: () => void): () => void {
  paymentRequiredListeners.add(fn);
  return () => void paymentRequiredListeners.delete(fn);
}

function paymentRequired(): void {
  for (const fn of paymentRequiredListeners) {
    try {
      fn();
    } catch (err) {
      console.error(err);
    }
  }
}

// Legacy routes answer { error: { code, message } }; registry routes answer problem+json with code and detail.
function toApiError(status: number, body: unknown): ApiError {
  const b = body as { error?: { code?: string; message?: string }; code?: string; detail?: string; reason?: unknown } | null;
  const err = b?.error;
  if (status === 402 && (err?.code ?? b?.code) === 'payment_required') {
    const error = new ApiError(402, 'payment_required', readOnlyMessage());
    paymentRequired();
    return error;
  }
  return new ApiError(status, err?.code ?? b?.code ?? 'http_' + status, err?.message ?? b?.detail ?? defaultMessage(status), typeof b?.reason === 'string' ? b.reason : undefined);
}

function defaultMessage(status: number): string {
  if (status === 401) return tr('api.client.youNeedToSign');
  if (status === 403) return tr('api.client.youDonTHave');
  if (status === 404) return tr('api.client.thatDoesnTExist');
  if (status >= 500) return tr('api.client.theServerHadA');
  return tr('api.client.somethingWentWrong');
}

type Query = Record<string, string | number | boolean | undefined | null>;

export function buildUrl(path: string, query?: Query): string {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(query ?? {})) {
    if (v === undefined || v === null) continue;
    params.set(k, typeof v === 'boolean' ? (v ? '1' : '0') : String(v));
  }
  const qs = params.toString();
  return API_BASE + path + (qs ? '?' + qs : '');
}

// `abort` lets a caller cancel its own request (a dialog closing); the session's signal still cancels all.
export async function request<T>(method: string, path: string, body?: unknown, query?: Query, abort?: AbortSignal): Promise<T> {
  const headers: Record<string, string> = { Accept: 'application/json', 'X-Requested-With': 'hidoki' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  let res: Response;
  const signal = !abort ? session.signal : 'any' in AbortSignal ? AbortSignal.any([session.signal, abort]) : abort;
  try {
    res = await transport.fetch(buildUrl(path, query), {
      method,
      headers,
      credentials: 'include',
      signal,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    if (signal.aborted) throw new ApiError(0, 'aborted', tr('api.cancelled'));
    throw new ApiError(0, 'network', tr('api.cantReachServer'));
  }
  if (signal.aborted) throw new ApiError(0, 'aborted', tr('api.cancelled'));
  const text = await res.text();
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  if (!res.ok) throw toApiError(res.status, data);
  return data as T;
}

export async function sendForm<T>(method: string, path: string, form: FormData): Promise<T> {
  let res: Response;
  const signal = session.signal;
  try {
    res = await transport.fetch(API_BASE + path, { method, headers: { Accept: 'application/json', 'X-Requested-With': 'hidoki' }, credentials: 'include', body: form, signal });
  } catch {
    if (signal.aborted) throw new ApiError(0, 'aborted', tr('api.cancelled'));
    throw new ApiError(0, 'network', tr('api.cantReachServer'));
  }
  let data: unknown = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!res.ok) throw toApiError(res.status, data);
  return data as T;
}

// File downloads go through fetch so they carry the CSRF header; the server refuses an export to a bare cookie GET.
export async function fetchBlob(path: string): Promise<Blob> {
  let res: Response;
  try {
    res = await transport.fetch(API_BASE + path, { method: 'GET', headers: { 'X-Requested-With': 'hidoki' }, credentials: 'include', signal: session.signal });
  } catch {
    throw new ApiError(0, 'network', tr('api.cantReachServer'));
  }
  if (!res.ok) throw toApiError(res.status, await res.json().catch(() => null));
  return res.blob();
}

export function unwrap<T>(key: string) {
  return (body: unknown): T => (body && typeof body === 'object' && !Array.isArray(body) && key in body ? (body as Record<string, unknown>)[key] : body) as T;
}

const get = <T>(path: string, query?: Query) => request<T>('GET', path, undefined, query);
const post = <T>(path: string, body?: unknown) => request<T>('POST', path, body ?? {});
const patch = <T>(path: string, body: unknown) => request<T>('PATCH', path, body);
const del = <T>(path: string, body?: unknown) => request<T>('DELETE', path, body);
const put = <T>(path: string, body: unknown) => request<T>('PUT', path, body);

type ListOpts = { afterObjIndex?: number; beforeObjIndex?: number; limit?: number; includeDeleted?: boolean };

export function commentFromTombstone(threadId: Id, t: Partial<Comment> & CommentTombstone): Comment {
  return { threadId, channelId: 0, workspaceId: 0, creator: 0, content: '', postedAt: 0, attachments: [], reactions: {}, ...t, deleted: true };
}

export function messageFromTombstone(conversationId: Id, t: Partial<Message> & Tombstone): Message {
  return { conversationId, workspaceId: 0, creator: 0, content: '', postedAt: 0, attachments: [], reactions: {}, ...t, deleted: true };
}

export interface ChannelInput {
  name?: string;
  description?: string;
  public?: boolean;
  color?: number | null;
  symbol?: ChannelSymbol | null;
  // Admins only. An uploaded image's file id, or null to remove the logo. Saved on PATCH only.
  logoFileId?: string | null;
  defaultRecipients?: Id[];
  defaultGroups?: Id[];
  useDefaultRecipients?: boolean;
  alerts?: boolean;
}

const nextOf = (b: unknown): { next?: { before: number; beforeId: Id } } => {
  const { nextBefore, nextBeforeId } = b as { nextBefore?: number; nextBeforeId?: Id };
  return nextBefore != null && nextBeforeId != null ? { next: { before: nextBefore, beforeId: nextBeforeId } } : {};
};

export interface InboxPage {
  threads: Thread[];
  hasMore: boolean;
  next?: { before: number; beforeId: Id };
}

export const api = {
  setupStatus: () => get<{ needsSetup: boolean; supportEmail?: string | null }>('/setup-status'),
  setup: (input: { name: string; email: string; password: string; workspaceName: string }) =>
    post<{ user: User; token: string; workspace: Workspace }>('/setup', input),
  login: (email: string, password: string) => post<{ user: User; token: string }>('/auth/login', { email, password }),
  logout: () => post<void>('/auth/logout'),
  me: () => get<MeResponse>('/auth/me'),
  exportWorkspace: (ws: Id) => fetchBlob(`/workspaces/${ws}/export`),

  users: (ws: Id) => get<unknown>(`/workspaces/${ws}/users`).then(unwrap<WorkspaceUser[]>('users')),
  groups: (ws: Id) => get<unknown>(`/workspaces/${ws}/groups`).then(unwrap<Group[]>('groups')),

  channels: (ws: Id, archived: '0' | '1' | 'all' = '0') => get<unknown>(`/workspaces/${ws}/channels`, { archived }).then(unwrap<Channel[]>('channels')),
  createChannel: (ws: Id, input: ChannelInput & { name: string; userIds?: Id[]; generalThread?: boolean }) =>
    post<unknown>(`/workspaces/${ws}/channels`, input).then(unwrap<Channel>('channel')),
  channelAction: (id: Id, action: 'join' | 'leave' | 'favorite' | 'unfavorite' | 'archive' | 'unarchive') =>
    post<unknown>(`/channels/${id}/${action}`).then(unwrap<Channel>('channel')),
  muteChannel: (id: Id, until: number | null) => post<unknown>(`/channels/${id}/mute`, { until }).then(unwrap<Channel>('channel')),
  setChannelAutoRead: (id: Id, enabled: boolean) => post<unknown>(`/channels/${id}/auto-read`, { enabled }).then(unwrap<Channel>('channel')),
  setChannelNotify: (id: Id, level: ChannelNotify | null) => post<unknown>(`/channels/${id}/notify`, { level }).then(unwrap<Channel>('channel')),
  deleteChannel: (id: Id) => del<void>(`/channels/${id}`),

  threads: (channelId: Id, opts: { before?: number; beforeId?: Id; limit?: number; closed?: boolean } = {}) =>
    get<unknown>(`/channels/${channelId}/threads`, { before: opts.before, beforeId: opts.beforeId, limit: opts.limit ?? 50, closed: opts.closed }).then(unwrap<Thread[]>('threads')),
  createThread: (channelId: Id, input: NewThreadInput) => post<unknown>(`/channels/${channelId}/threads`, input).then(unwrap<Thread>('thread')),
  thread: (id: Id) => get<unknown>(`/threads/${id}`).then(unwrap<Thread>('thread')),
  // With the reason it's in my Inbox (triage), or triage: null when it isn't there or is done.
  threadTriage: (id: Id) => get<unknown>(`/threads/${id}`, { include: 'triage' }).then(unwrap<Thread & { triage?: InboxTriage | null }>('thread')),
  updateThread: (id: Id, input: { title?: string; content?: string }) => patch<unknown>(`/threads/${id}`, input).then(unwrap<Thread>('thread')),
  threadAction: (id: Id, action: 'pin' | 'unpin' | 'close' | 'reopen' | 'star' | 'unstar' | 'done' | 'undone' | 'unread', body?: { reminderAt: number }) =>
    post<unknown>(`/threads/${id}/${action}`, body).then(unwrap<Thread>('thread')),
  bulkInbox: (ws: Id, threadIds: Id[], action: 'done' | 'undone' | 'read' | 'unread' | 'star' | 'unstar', reminders?: { threadId: Id; reminderAt: number }[]) =>
    post<{ ok: true; count: number }>(`/workspaces/${ws}/inbox/bulk`, { threadIds, action, ...(reminders?.length ? { reminders } : {}) }),
  bulkMove: (threadIds: Id[], channelId: Id) => post<{ ok: true; count: number }>('/threads/bulk-move', { threadIds, channelId }),
  markThreadRead: (id: Id, objIndex?: number) => post<void>(`/threads/${id}/read`, objIndex === undefined ? {} : { objIndex }),
  markThreadUnread: (id: Id, objIndex?: number) => post<unknown>(`/threads/${id}/unread`, objIndex === undefined ? {} : { objIndex }).then(unwrap<Thread>('thread')),
  muteThread: (id: Id, until: number | null) => post<unknown>(`/threads/${id}/mute`, { until }).then(unwrap<Thread>('thread')),
  moveThread: (id: Id, channelId: Id) => post<unknown>(`/threads/${id}/move`, { channelId }).then(unwrap<Thread>('thread')),
  deleteThread: (id: Id) => del<void>(`/threads/${id}`),
  // Removes a post's link preview for everyone, or brings a removed one back.
  setLinkPreview: (type: 'thread' | 'comment' | 'message', id: Id, shown: boolean) => {
    const path = `/${type === 'thread' ? 'threads' : type === 'comment' ? 'comments' : 'messages'}/${id}/link-preview`;
    return (shown ? post<unknown>(path) : del<unknown>(path)).then(unwrap<Thread | Comment | Message>(type));
  },
  polishDraft: (ws: Id, text: string) => post<{ text: string }>(`/workspaces/${ws}/polish`, { text }).then((r) => r.text),
  draftThreadSummary: (id: Id, signal?: AbortSignal) => request<{ summary: string }>('POST', `/threads/${id}/summary`, {}, undefined, signal).then((r) => r.summary),

  comments: (threadId: Id, opts: ListOpts = {}) =>
    get<unknown>(`/threads/${threadId}/comments`, { ...opts, limit: opts.limit ?? 100 })
      .then(unwrap<(Comment | CommentTombstone)[]>('comments'))
      .then((rows) => rows.map((c) => ('deleted' in c && c.deleted ? commentFromTombstone(threadId, c as CommentTombstone) : (c as Comment)))),
  addComment: (threadId: Id, input: PostInput) => post<unknown>(`/threads/${threadId}/comments`, input).then(unwrap<Comment>('comment')),
  updateComment: (id: Id, content: string) => patch<unknown>(`/comments/${id}`, { content }).then(unwrap<Comment>('comment')),
  deleteComment: (id: Id) => del<void>(`/comments/${id}`),
  setAttachments: (type: 'thread' | 'comment' | 'message', id: Id, attachments: Attachment[]) => {
    const path = type === 'thread' ? '/threads/' + id : type === 'comment' ? '/comments/' + id : '/messages/' + id;
    return patch<unknown>(path, { attachments }).then(unwrap<Thread | Comment | Message>(type));
  },

  conversations: (ws: Id, archived: '0' | '1' | 'all' = '0') => get<unknown>(`/workspaces/${ws}/conversations`, archived === '0' ? undefined : { archived }).then(unwrap<Conversation[]>('conversations')),
  createConversation: (ws: Id, userIds: Id[], title?: string) =>
    post<unknown>(`/workspaces/${ws}/conversations`, { userIds, title }).then(unwrap<Conversation>('conversation')),
  conversation: (id: Id) => get<unknown>(`/conversations/${id}`).then(unwrap<Conversation>('conversation')),
  markConversationRead: (id: Id) => post<void>(`/conversations/${id}/read`),
  markConversationUnread: (id: Id, objIndex?: number) =>
    post<unknown>(`/conversations/${id}/unread`, objIndex === undefined ? {} : { objIndex }).then(unwrap<Conversation>('conversation')),
  markAllConversationsRead: (ws: Id) => post<void>(`/workspaces/${ws}/conversations/mark-all-read`),
  renameConversation: (id: Id, title: string | null) => patch<unknown>(`/conversations/${id}`, { title }).then(unwrap<Conversation>('conversation')),
  addConversationUsers: (id: Id, userIds: Id[]) => post<unknown>(`/conversations/${id}/users`, { userIds }).then(unwrap<Conversation>('conversation')),
  removeConversationUser: (id: Id, userId: Id) => del<void>(`/conversations/${id}/users/${userId}`),
  conversationAction: (id: Id, action: 'archive' | 'unarchive') => post<unknown>(`/conversations/${id}/${action}`).then(unwrap<Conversation>('conversation')),
  muteConversation: (id: Id, until: number | null) => post<unknown>(`/conversations/${id}/mute`, { until }).then(unwrap<Conversation>('conversation')),
  messages: (conversationId: Id, opts: ListOpts = {}) =>
    get<unknown>(`/conversations/${conversationId}/messages`, { ...opts, limit: opts.limit ?? 100 })
      .then(unwrap<(Message | Tombstone)[]>('messages'))
      .then((rows) => rows.map((m) => ('deleted' in m && m.deleted ? messageFromTombstone(conversationId, m as Tombstone) : (m as Message)))),
  addMessage: (conversationId: Id, input: PostInput) => post<unknown>(`/conversations/${conversationId}/messages`, input).then(unwrap<Message>('message')),
  updateMessage: (id: Id, content: string) => patch<unknown>(`/messages/${id}`, { content }).then(unwrap<Message>('message')),
  deleteMessage: (id: Id) => del<void>(`/messages/${id}`),

  addReaction: (targetType: ReactionTarget, targetId: Id, emoji: string) =>
    post<{ reactions: Reactions }>('/reactions', { targetType, targetId, emoji }),
  removeReaction: (targetType: ReactionTarget, targetId: Id, emoji: string) =>
    del<{ reactions: Reactions }>('/reactions', { targetType, targetId, emoji }),

  inbox: (ws: Id, filter: InboxFilter, opts: { before?: number; beforeId?: Id; limit?: number; unreadOnly?: boolean; favorites?: boolean; mentionsOnly?: boolean; quiet?: 'exclude' | 'only'; scope?: 'inbox' | 'channels' | 'alerts' } = {}) =>
    get<unknown>(`/workspaces/${ws}/inbox`, {
      filter, before: opts.before, beforeId: opts.beforeId, limit: opts.limit ?? 50, unreadOnly: opts.unreadOnly, favorites: opts.favorites,
      mentionsOnly: opts.mentionsOnly, quiet: opts.quiet, scope: opts.scope,
    })
      .then((b): InboxPage => (Array.isArray(b) ? { threads: b, hasMore: false } : { threads: (b as InboxPage).threads ?? [], hasMore: !!(b as InboxPage).hasMore, ...nextOf(b) })),
  markAllRead: (ws: Id) => post<void>(`/workspaces/${ws}/inbox/mark-all-read`),
  markChannelRead: (id: Id) => post<void>(`/channels/${id}/mark-all-read`),
  markAllDone: (ws: Id) => post<void>(`/workspaces/${ws}/inbox/mark-all-done`),
  unread: (ws: Id) => get<unknown>(`/workspaces/${ws}/unread`).then(unwrap<UnreadCounts>('unread')),
  mentions: (ws: Id, opts: { before?: number; limit?: number } = {}) =>
    get<{ threads?: Thread[]; mentions?: MentionItem[] }>(`/workspaces/${ws}/mentions`, { before: opts.before, limit: opts.limit ?? 50 })
      .then((b) => ({ threads: b?.threads ?? [], mentions: b?.mentions ?? [] })),
  starred: (ws: Id) => get<unknown>(`/workspaces/${ws}/starred`).then(unwrap<Thread[]>('threads')),

  search: (ws: Id, p: SearchParams) =>
    get<unknown>(`/workspaces/${ws}/search`, { ...p, limit: p.limit ?? 30 }).then(unwrap<SearchResult[]>('results')),

  requestPasswordReset: (email: string) => post<void>('/auth/password-reset', { email }),
  confirmPasswordReset: (token: string, password: string) =>
    post<PasswordResetResult>('/auth/password-reset/confirm', { token, password }),
  listLogins: () => get<Logins>('/me/logins'),
  disconnectLogin: (provider: string) => del<Logins>('/me/logins/' + encodeURIComponent(provider)),
  createWorkspace: (name: string) => post<{ workspace: Workspace }>('/workspaces', { name }).then((r) => r.workspace),
  invitePreview: (token: string) => get<InvitePreview>(`/invites/${encodeURIComponent(token)}`),
  acceptInvite: (token: string, input?: { name: string; password: string }) =>
    post<{ user: User; workspace: Workspace }>(`/invites/${encodeURIComponent(token)}/accept`, input ?? {}),

  updateMe: (input: { name?: string; shortName?: string; email?: string; timezone?: string; profession?: string; about?: string; contact?: string; displayEmail?: boolean; lang?: string }) =>
    patch<unknown>('/me', input).then(unwrap<User>('user')),
  completeTour: () => patch<unknown>('/me', { tourCompleted: true }).then(unwrap<User>('user')),
  uploadAvatar: (file: File) => {
    const form = new FormData();
    form.append('file', file);
    return sendForm<unknown>('PUT', '/me/avatar', form).then(unwrap<User>('user'));
  },
  listEmails: () => get<ExtraEmails>('/me/emails'),
  addEmail: (email: string, password: string) => post<unknown>('/me/emails', { email, password }),
  deleteEmail: (id: Id) => del<ExtraEmails>('/me/emails/' + id),
  removeAvatar: () => del<unknown>('/me/avatar').then(unwrap<User>('user')),
  setAway: (away: Away) => put<unknown>('/me/away', away).then(unwrap<User>('user')),
  clearAway: () => del<unknown>('/me/away').then(unwrap<User>('user')),
  setSnooze: (until: number) => put<unknown>('/me/snooze', { until }).then(unwrap<User>('user')),
  clearSnooze: () => del<unknown>('/me/snooze').then(unwrap<User>('user')),
  setDnd: (dnd: DoNotDisturb) => put<unknown>('/me/dnd', dnd).then(unwrap<User>('user')),
  clearDnd: () => del<unknown>('/me/dnd').then(unwrap<User>('user')),
  notificationSettings: (ws: Id) => get<NotificationSettings>(`/workspaces/${ws}/notification-settings`),
  updateNotificationSettings: (ws: Id, input: Partial<NotificationSettings>) => patch<NotificationSettings>(`/workspaces/${ws}/notification-settings`, input),
  inboxSettings: (ws: Id) => get<InboxSettings>(`/workspaces/${ws}/inbox-settings`),
  updateInboxSettings: (ws: Id, input: Partial<InboxSettings>) => patch<InboxSettings>(`/workspaces/${ws}/inbox-settings`, input),
  changePassword: (currentPassword: string, newPassword: string) => post<void>('/me/password', { currentPassword, newPassword }),
  sessions: () => get<unknown>('/me/sessions').then(unwrap<Session[]>('sessions')),
  endSession: (id: string) => del<void>(`/me/sessions/${encodeURIComponent(id)}`),
  signOutOtherSessions: () => post<{ ended: number }>('/me/sessions/sign-out-others'),
  accountDeletion: () => get<AccountDeletion>('/me/deletion'),
  // An account without a password sends none; a sign-in in the last 10 minutes confirms it instead.
  deleteAccount: (password?: string) => post<{ deletedWorkspaces: { id: Id; name: string }[] }>('/me/delete', password === undefined ? {} : { password }),
  deleteWorkspace: (ws: Id, password?: string) => post<void>(`/workspaces/${ws}/delete`, password === undefined ? {} : { password }),
  blockedUsers: () => get<{ data: BlockedUser[] }>('/me/blocks').then((b) => b.data),
  blockUser: (id: Id) => put<void>(`/me/blocks/${id}`, undefined),
  unblockUser: (id: Id) => del<void>(`/me/blocks/${id}`),
  report: (input: { targetType: ReportTarget; targetId: Id; reason: ReportReason; note?: string }) => post<{ id: Id }>('/reports', input),
  reports: (ws: Id, status: 'open' | 'resolved' = 'open') => get<{ data: Report[] }>(`/workspaces/${ws}/reports`, { status }).then((b) => b.data),
  resolveReport: (ws: Id, id: Id) => post<Report>(`/workspaces/${ws}/reports/${id}/resolve`),
  credentials: () => get<{ data: Credential[] }>('/me/credentials').then((b) => b.data),
  createCredential: (input: NewCredentialInput) => post<{ credential: Credential; token: string }>('/me/credentials', input),
  rotateCredential: (id: Id) => post<{ credential: Credential; token: string }>(`/me/credentials/${id}/rotate`),
  revokeCredential: (id: Id) => del<void>(`/me/credentials/${id}`),
  agent: (id: Id) => get<{ agent: Agent }>(`/agents/${id}`).then((b) => b.agent),
  agents: (ws: Id) => get<{ data: Agent[] }>(`/workspaces/${ws}/agents`).then((b) => b.data),
  createAgent: (ws: Id, input: NewAgentInput) => post<{ agent: Agent }>(`/workspaces/${ws}/agents`, input).then((b) => b.agent),
  updateAgent: (id: Id, changes: AgentPatch) => patch<{ agent: Agent }>(`/agents/${id}`, changes).then((b) => b.agent),
  agentSettings: (ws: Id) => get<{ membersCanCreateAgents: boolean }>(`/workspaces/${ws}/agent-settings`),
  updateAgentSettings: (ws: Id, membersCanCreateAgents: boolean) => put<{ membersCanCreateAgents: boolean }>(`/workspaces/${ws}/agent-settings`, { membersCanCreateAgents }),
  agentKeys: (id: Id) => get<{ data: Credential[] }>(`/agents/${id}/credentials`).then((b) => b.data),
  createAgentKey: (id: Id, input: NewAgentKeyInput) => post<{ credential: Credential; token: string }>(`/agents/${id}/credentials`, input),
  rotateAgentKey: (id: Id, keyId: Id) => post<{ credential: Credential; token: string }>(`/agents/${id}/credentials/${keyId}/rotate`),
  revokeAgentKey: (id: Id, keyId: Id) => del<void>(`/agents/${id}/credentials/${keyId}`),
  approvals: (ws: Id, query: { status?: ApprovalStatus; role?: 'approver' | 'requester' | 'any'; threadId?: Id; conversationId?: Id; limit?: number } = {}) =>
    get<{ data: Approval[] }>(`/workspaces/${ws}/approvals`, query).then((b) => b.data),
  approval: (id: Id) => get<Approval>(`/approvals/${id}`),
  interact: (input: { targetType: InteractionTarget; targetId: Id; targetVersion: number; actionId: string; value?: string }) =>
    post<Interaction>('/interactions', input),
  agentUsage: (id: Id, period: 'day' | 'month' = 'day') => get<AgentUsage>(`/agents/${id}/usage`, { period }),
  workspaceBudget: (ws: Id) => get<WorkspaceBudget>(`/workspaces/${ws}/budget`),
  setWorkspaceBudget: (ws: Id, budget: Budget) => put<WorkspaceBudget>(`/workspaces/${ws}/budget`, budget),
  decideApproval: (id: Id, decision: 'approve' | 'deny', commandHash: string, note?: string) =>
    post<Approval>(`/approvals/${id}/decision`, { decision, commandHash, source: 'card', ...(note ? { note } : {}) }),
  approvalPolicies: (ws: Id) => get<{ data: ApprovalPolicy[] }>(`/workspaces/${ws}/approval-policies`).then((b) => b.data),
  createApprovalPolicy: (ws: Id, input: { kind?: ApprovalPolicyKind; channelId?: Id; conversationId?: Id; approvers?: Partial<Approvers> }) =>
    post<ApprovalPolicy>(`/workspaces/${ws}/approval-policies`, input),
  deleteApprovalPolicy: (id: Id) => del<void>(`/approval-policies/${id}`),
  reauthenticate: (password: string) => post<{ reauthenticatedAt: number; freshUntil: number }>('/me/reauth', { password }),
  vapidPublicKey: () => get<{ publicKey: string }>('/push/vapid-public-key').then((b) => b.publicKey),
  subscribePush: (sub: { endpoint: string; keys: { p256dh: string; auth: string } }) =>
    post<{ subscription: { id: Id } }>('/push/subscriptions', sub).then((b) => b.subscription),
  unsubscribePush: (id: Id) => del<void>(`/push/subscriptions/${id}`),
  registerDevice: (device: { platform: 'android' | 'windows'; token: string }) =>
    post<{ subscription: { id: Id } }>('/push/devices', device).then((b) => b.subscription),

  billing: (ws: Id) =>
    get<BillingInfo>(`/workspaces/${ws}/billing`).catch((e: unknown): null => {
      if (e instanceof ApiError && e.status === 404) return null;
      throw e;
    }),
  billingCheckout: (ws: Id) => post<{ url: string }>(`/workspaces/${ws}/billing/checkout`),
  billingPortal: (ws: Id) => post<{ url: string }>(`/workspaces/${ws}/billing/portal`),
  updateWorkspace: (ws: Id, input: { name?: string; avatarFileId?: string | null; preventInviting?: boolean; preventGuests?: boolean; preventIntegrations?: boolean; accent?: AccentKey; linkPreviews?: boolean; aiEnabled?: boolean }) => patch<unknown>(`/workspaces/${ws}`, input).then(unwrap<Workspace>('workspace')),
  workspaceAi: (ws: Id) => get<{ enabled: boolean; provider: AiProvider | null }>(`/workspaces/${ws}/ai`),
  setRole: (ws: Id, uid: Id, role: Role) => patch<void>(`/workspaces/${ws}/users/${uid}`, { role }),
  guestChannels: (ws: Id, uid: Id) => get<{ channels: { id: Id; name: string; public: boolean }[] }>(`/workspaces/${ws}/users/${uid}/channels`).then((r) => r.channels),
  removeGuestChannels: (ws: Id, uid: Id) => del<{ channels: { id: Id; name: string; public: boolean }[] }>(`/workspaces/${ws}/users/${uid}/channels`).then((r) => r.channels),
  removeMember: (ws: Id, uid: Id) => del<void>(`/workspaces/${ws}/users/${uid}`),
  invites: (ws: Id) => get<unknown>(`/workspaces/${ws}/invites`).then(unwrap<Invite[]>('invites')),
  createInvite: (ws: Id, email: string, role: Role, channelIds: Id[] = []) => post<{ invite: Invite; link?: string }>(`/workspaces/${ws}/invites`, { email, role, channelIds }),
  resendInvite: (id: Id) => post<{ invite: Invite; link?: string }>(`/invites/${id}/resend`),
  inviteLink: (ws: Id) => get<{ link: string | null }>(`/workspaces/${ws}/invite-link`).then((r) => r.link),
  resetInviteLink: (ws: Id) => post<{ link: string }>(`/workspaces/${ws}/invite-link/reset`).then((r) => r.link),
  joinPreview: (token: string) => get<{ workspace: { id: Id; name: string; avatarUrl: string | null } }>(`/join/${encodeURIComponent(token)}`),
  joinByLink: (token: string) => post<{ workspace: Workspace; joined: boolean }>(`/join/${encodeURIComponent(token)}/accept`),
  requestJoin: (token: string, email: string) => post<unknown>(`/join/${encodeURIComponent(token)}/request`, { email }),
  revokeInvite: (id: Id) => del<void>(`/invites/${id}`),

  createGroup: (ws: Id, input: { name: string; description?: string; userIds?: Id[] }) =>
    post<unknown>(`/workspaces/${ws}/groups`, input).then(unwrap<Group>('group')),
  updateGroup: (id: Id, input: { name?: string; description?: string }) => patch<unknown>(`/groups/${id}`, input).then(unwrap<Group>('group')),
  deleteGroup: (id: Id) => del<void>(`/groups/${id}`),
  setGroupMembers: (id: Id, userIds: Id[]) => put<unknown>(`/groups/${id}/members`, { userIds }).then(unwrap<Group>('group')),

  updateChannel: (id: Id, input: ChannelInput) =>
    patch<unknown>(`/channels/${id}`, input).then(unwrap<Channel>('channel')),
  setChannelMembers: (id: Id, userIds: Id[]) => put<unknown>(`/channels/${id}/members`, { userIds }).then(unwrap<Channel>('channel')),

  incomingWebhooks: (ws: Id) => get<unknown>(`/workspaces/${ws}/webhooks/incoming`).then(unwrap<IncomingWebhook[]>('webhooks')),
  createIncomingWebhook: (ws: Id, input: { name: string; channelId?: Id; conversationId?: Id; avatarUrl?: string | null }) =>
    post<{ webhook: IncomingWebhook; url: string }>(`/workspaces/${ws}/webhooks/incoming`, input),
  deleteIncomingWebhook: (ws: Id, id: Id) => del<void>(`/workspaces/${ws}/webhooks/incoming/${id}`),
  webhookEndpoints: (ws: Id) => get<{ data: WebhookEndpoint[] }>(`/workspaces/${ws}/admin/webhook-endpoints`).then((r) => r.data),
  webhookEndpoint: (id: Id) => get<WebhookEndpoint>(`/admin/webhook-endpoints/${id}`),
  createWebhookEndpoint: (ws: Id, input: { url: string; types: string[]; description?: string; channelIds: Id[]; conversationIds: Id[]; payload: 'thin' | 'full' }) =>
    post<WebhookEndpoint & { secret: string }>(`/workspaces/${ws}/admin/webhook-endpoints`, input),
  deleteWebhookEndpoint: (id: Id) => del<void>(`/admin/webhook-endpoints/${id}`),
  testWebhookEndpoint: (id: Id) => post<WebhookDelivery>(`/admin/webhook-endpoints/${id}/test`),
  webhookDeliveries: (id: Id, cursor?: string) =>
    get<{ data: WebhookDelivery[]; nextCursor: string | null }>(`/admin/webhook-endpoints/${id}/deliveries`, cursor ? { cursor } : undefined),
  redeliverWebhook: (deliveryId: Id) => post<WebhookDelivery>(`/deliveries/${deliveryId}/redeliver`),

  startTwistImport: (ws: Id, input: { token: string; cookie?: string }) =>
    post<unknown>(`/workspaces/${ws}/import/twist`, input).then(unwrap<ImportJob>('job')),
  importJob: (id: Id) => get<unknown>(`/import-jobs/${id}`).then(unwrap<ImportJob>('job')),
  startTwistDmImport: (input: { token: string; workspaceId?: Id }) =>
    post<unknown>('/me/import/twist-conversations', input).then(unwrap<ImportJob>('job')),

  savedItems: (ws: Id, state: SavedState, cursor?: string) =>
    get<{ data: SavedItem[]; nextCursor: string | null }>(`/workspaces/${ws}/saved`, { state, limit: 200, cursor }),
  saveItem: (type: SavedTargetType, id: Id, patch: SavedPatch = {}) => put<SavedItem>(`/saved-items/${type}/${id}`, patch),
  unsaveItem: (type: SavedTargetType, id: Id) => del<{ ok: true }>(`/saved-items/${type}/${id}`),
  scheduledPosts: (ws: Id, cursor?: string) =>
    get<{ data: ScheduledPost[]; nextCursor: string | null }>(`/workspaces/${ws}/scheduled-posts`, { limit: 200, cursor }),
  scheduledPost: (id: Id) => get<ScheduledPost>(`/scheduled-posts/${id}`),
  poll: (id: Id) => get<Poll>(`/polls/${id}`),
  votePoll: (id: Id, optionIds: Id[]) => put<Poll>(`/polls/${id}/votes`, { optionIds }),
  closePoll: (id: Id) => post<Poll>(`/polls/${id}/close`, {}),
  createScheduledPost: (ws: Id, input: ScheduledInput) => post<ScheduledPost>(`/workspaces/${ws}/scheduled-posts`, input),
  updateScheduledPost: (id: Id, input: ScheduledPatch) => patch<ScheduledPost>(`/scheduled-posts/${id}`, input),
  deleteScheduledPost: (id: Id) => del<{ ok: true }>(`/scheduled-posts/${id}`),
  sendScheduledPostNow: (id: Id) => post<{ sent: { type: 'thread' | 'comment' | 'message'; id: Id } }>(`/scheduled-posts/${id}/send`),

  templates: (channelId: Id) => get<{ data: ThreadTemplate[] }>(`/channels/${channelId}/templates`).then((r) => r.data),
  createTemplate: (channelId: Id, input: TemplateInput) => post<ThreadTemplate>(`/channels/${channelId}/templates`, input),
  updateTemplate: (id: Id, input: Partial<TemplateInput>) => patch<ThreadTemplate>(`/templates/${id}`, input),
  deleteTemplate: (id: Id) => del<{ ok: true }>(`/templates/${id}`),
  recurringThreads: (channelId: Id) => get<{ data: RecurringThread[] }>(`/channels/${channelId}/recurring-threads`).then((r) => r.data),
  createRecurringThread: (channelId: Id, input: RecurringInput) => post<RecurringThread>(`/channels/${channelId}/recurring-threads`, input),
  updateRecurringThread: (id: Id, input: RecurringPatch) => patch<RecurringThread>(`/recurring-threads/${id}`, input),
  postRecurringThreadNow: (id: Id) => post<{ thread: Thread }>(`/recurring-threads/${id}/post`),
  deleteRecurringThread: (id: Id) => del<{ ok: true }>(`/recurring-threads/${id}`),

  followUps: (ws: Id, q: { role: 'assignee' | 'creator'; state: 'open' | 'done'; cursor?: string }) =>
    get<{ data: FollowUp[]; nextCursor: string | null }>(`/workspaces/${ws}/follow-ups`, { role: q.role, state: q.state, limit: 200, cursor: q.cursor }),
  // Every follow-up in a thread, open and completed, whoever it's for: the Thread details panel.
  threadFollowUps: (ws: Id, threadId: Id, cursor?: string) =>
    get<{ data: FollowUp[]; nextCursor: string | null }>(`/workspaces/${ws}/follow-ups`, { role: 'all', state: 'all', threadId, limit: 200, cursor }),
  createFollowUp: (input: FollowUpInput) => post<FollowUp>('/follow-ups', input),
  updateFollowUp: (id: Id, input: FollowUpPatch) => patch<FollowUp>(`/follow-ups/${id}`, input),
  deleteFollowUp: (id: Id) => del<{ deleted: true }>(`/follow-ups/${id}`),
  suggestFollowUps: (input: FollowUpSuggestionInput, signal?: AbortSignal) =>
    request<{ suggestions: FollowUpSuggestion[] }>('POST', '/follow-up-suggestions', input, undefined, signal).then((r) => r.suggestions),

  upload: (ws: Id, file: File, opts: UploadOptions = {}) => {
    const form = new FormData();
    form.append('workspaceId', String(ws));
    form.append('file', file);
    return transport.upload(API_BASE + '/files', form, opts);
  },
};

export function websocketUrl(loc: { protocol: string; host: string } = location): string {
  return (loc.protocol === 'https:' ? 'wss://' : 'ws://') + loc.host + API_BASE + '/ws';
}
