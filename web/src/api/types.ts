import type { FileRef } from '../lib/files.ts';

export type Id = number;

export type UserKind = 'human' | 'agent' | 'integration';

export interface User {
  id: Id;
  // Only your own, an admin's view, or someone who displays it: the server leaves it out otherwise.
  email?: string;
  name: string;
  shortName: string;
  avatarUrl?: string | null;
  timezone?: string;
  profession?: string;
  about?: string;
  contact?: string;
  displayEmail?: boolean;
  bot?: boolean;
  kind?: UserKind;
  // False for an agent that is a plain app, like a website. Missing from a server that doesn't tell them apart.
  ai?: boolean;
  removed?: boolean;
  pending?: boolean;
  lang?: string;
  langSet?: boolean;
  away?: Away | null;
  snoozeUntil?: number | null;
  dnd?: DoNotDisturb | null;
  // Only on your own user: when you finished or skipped the first-run tour.
  tourCompletedAt?: number | null;
}

export interface ExtraEmails {
  primary: string;
  emails: { id: Id; email: string; addedAt: number }[];
}

export type NotificationLevel = 'all' | 'threads' | 'messages' | 'privateMessagesAndDirectMentions' | 'directMentions' | 'privateMessages' | 'none';

export interface NotificationSettings {
  desktop: NotificationLevel;
  mobile: NotificationLevel;
  email: NotificationLevel;
  mobileDelay: number;
}

export type InboxGroupBy = 'date' | 'channel' | 'reason' | 'priority';
export type InboxBucket = 'needs_you' | 'worth_reading' | 'skim' | 'low';
export type InboxReason = 'approval' | 'reminder' | 'assigned' | 'mention' | 'direct' | 'your_thread' | 'participant' | 'channel';
export type InboxSignal = 'approval' | 'reminder' | 'assigned' | 'open_mention' | 'question' | 'direct' | 'your_thread' | 'participant' | 'favorite' | 'busy' | 'channel'
  | 'automated' | 'muted' | 'read';
export type InboxAiReason = 'asks_you' | 'decision' | 'relevant' | 'fyi' | 'routine' | 'automated' | 'social' | 'resolved';

// Why a thread is in the inbox, its priority bucket and why, and whether it has gone quiet (GET /workspaces/:ws/inbox).
export interface InboxTriage {
  reason: InboxReason;
  bucket: InboxBucket;
  signals: InboxSignal[];
  why: string;
  quiet: boolean;
  source: 'rules' | 'model';
  ai?: InboxAiReason;
}

export interface InboxSettings {
  groupBy: InboxGroupBy;
  quietDays: number;
}

export interface DoNotDisturb {
  daily: { start: string; end: string } | null;
  offDays: number[];
}

export interface SystemMessage {
  type: string;
  initiator?: Id | null;
  initiatorId?: Id | null;
  initiatorName?: string;
  userId?: Id | null;
  userName?: string;
  channelId?: Id | null;
  channelName?: string;
  oldTitle?: string;
  newTitle?: string;
  targetThreadId?: Id | null;
  targetThreadTitle?: string;
  integrationName?: string;
  [key: string]: unknown;
}

export type AwayType = 'vacation' | 'parental' | 'sickleave' | 'other';

export interface Away {
  type: AwayType;
  from?: number | null;
  to?: number | null;
}

export type Role = 'ADMIN' | 'USER' | 'GUEST';

export interface Workspace {
  id: Id;
  name: string;
  avatarUrl?: string | null;
  preventInviting?: boolean;
  preventGuests?: boolean;
  preventIntegrations?: boolean;
  // Off: posts show no link preview cards and the server stops fetching them. Missing means on.
  linkPreviews?: boolean;
  // AI for the whole workspace, off until an admin turns it on. Missing on servers from before the switch.
  aiEnabled?: boolean;
  defaultChannelId?: Id | null;
  role?: Role;
  readOnly?: boolean;
  // A palette key (lib/accent.ts); older servers leave it out, which reads as blue.
  accent?: string;
}

// Where the server's AI requests go (GET /workspaces/:ws/ai, admins only).
export interface AiProvider {
  kind: 'anthropic' | 'openai-compatible';
  host: string;
  model: string;
}

export type BillingStatus = 'trialing' | 'active' | 'past_due' | 'canceled' | 'unpaid' | 'incomplete' | 'comp';

export interface BillingInfo {
  enabled: true;
  status: BillingStatus;
  trialEndsAt: number | null;
  currentPeriodEnd: number | null;
  seats: number;
  billableMembers: number;
  readOnly: boolean;
  hasSubscription: boolean;
  readOnlyAt?: number | null;
}

export interface WorkspaceUser extends User {
  role: Role;
  joinedAt?: number;
  // Imported, and waiting for an import or sync to say they're still on the team. Admins only.
  importUnconfirmed?: boolean;
}

export interface Group {
  id: Id;
  workspaceId: Id;
  name: string;
  description?: string;
  userIds: Id[];
}

export type ChannelSymbol = { kind: 'icon'; name: string } | { kind: 'emoji'; emoji: string };

export type ChannelNotify = 'all' | 'mentions' | 'none';

export interface Channel {
  id: Id;
  workspaceId: Id;
  name: string;
  description?: string;
  public: boolean;
  archived: boolean;
  color?: number | null;
  // Twist's icon number. Kept as data; nothing draws it.
  icon?: number | null;
  // The icon or emoji drawn in place of the #. Null draws the # (or the lock).
  symbol?: ChannelSymbol | null;
  // The admin-uploaded logo (a 192px copy), drawn in place of the symbol. Null when there is none.
  logoUrl?: string | null;
  isMember?: boolean;
  favorited?: boolean;
  mutedUntil?: number | null;
  autoReadDaily?: boolean;
  // An alerts channel: automated posts stay out of the Inbox unless they mention someone.
  alerts?: boolean;
  // The viewer's notification level there; null means the default, mentions.
  notify?: ChannelNotify | null;
  creator?: Id | null;
  memberIds?: Id[];
  defaultRecipients?: Id[];
  defaultGroups?: Id[];
  useDefaultRecipients?: boolean;
  createdAt: number;
}

export interface Attachment {
  fileId?: string;
  url: string;
  fileName: string;
  mime: string;
  size: number;
  width?: number;
  height?: number;
  title?: string;
  description?: string;
  image?: string;
}

// The card under a post for its first link. imageUrl is the page's own image: show it through imageSrc.
export interface LinkPreview {
  url: string;
  title: string;
  description: string | null;
  siteName: string;
  imageUrl: string | null;
}

export type Reactions = Record<string, Id[]>;

export interface Mask {
  name: string;
  avatarUrl?: string;
}

// Structured message parts (API-SPEC 3.12). content stays the Markdown fallback.
export type PartAccent = 'default' | 'info' | 'success' | 'warning' | 'danger';
export type ActionElement =
  | { type: 'button'; actionId: string; label: string; style?: 'default' | 'primary' | 'danger'; value?: string; confirm?: { title: string; text?: string; confirm?: string } }
  | { type: 'link_button'; label: string; url: string }
  | { type: 'select'; actionId: string; placeholder?: string; options: { label: string; value: string }[] };
export type Part =
  | { type: 'text'; markdown: string }
  | { type: 'tool_call'; id: string; name: string; title?: string; input?: unknown; status: 'pending' | 'running' | 'done' | 'error'; output?: unknown; durationMs?: number }
  | { type: 'citation'; id: string; title: string; url?: string; ref?: { type: string; id: Id | string }; quote?: string }
  | { type: 'card'; title: string; subtitle?: string; body?: string; fields?: { label: string; value: string }[]; imageFileId?: string; accent?: PartAccent }
  | { type: 'actions'; elements: ActionElement[] }
  | { type: 'approval'; approvalId: Id; title?: string }
  // text: the post's own words, shown above the poll.
  | { type: 'poll'; pollId: Id; question: string; options: string[]; text?: string };
export type InteractionTarget = 'thread' | 'comment' | 'message';
export interface BudgetLimits { units: number | null; posts: number | null }
export interface Budget { daily: BudgetLimits | null; monthly: BudgetLimits | null }
export interface BudgetBreach { subject: 'agent' | 'workspace'; period: 'day' | 'month'; measure: 'units' | 'posts'; limit: number; used: number; resetsAt: number }
export interface UsageLine { subject: 'agent' | 'workspace'; units: number; posts: number; limits: BudgetLimits | null; resetsAt: number }
export interface AgentUsage { agentId: Id; period: 'day' | 'month'; budget: Budget | null; agent: UsageLine; workspace: UsageLine; exhausted: BudgetBreach | null }
export interface WorkspaceBudget {
  workspaceId: Id;
  budget: Budget | null;
  usage: Record<'day' | 'month', { units: number; posts: number; resetsAt: number }>;
}
export interface Interaction {
  id: Id;
  targetType: InteractionTarget;
  targetId: Id;
  actionId: string;
  status: 'pending' | 'done' | 'error';
  message: string | null;
}

export interface Thread {
  parts?: Part[];
  // Set when the post is by someone you blocked: the server leaves its content out.
  blocked?: boolean;
  version?: number;
  id: Id;
  workspaceId: Id;
  channelId: Id;
  creator: Id;
  title: string;
  content: string;
  snippet?: string;
  snippetCreator?: Id;
  snippetAttachments?: FileRef[];
  postedAt: number;
  lastUpdatedAt: number;
  lastEditedAt?: number | null;
  pinned: boolean;
  pinnedAt?: number | null;
  closed: boolean;
  commentCount: number;
  lastObjIndex: number;
  attachments: Attachment[];
  linkPreview?: LinkPreview | null;
  reactions: Reactions;
  participants?: Id[];
  // Written by an assistant on the author's behalf, and the app it came through (API-SPEC 3.2).
  ai?: boolean;
  via?: string | null;
  mask?: Mask | null;
  lastReadObjIndex?: number;
  inInbox?: boolean;
  done?: boolean;
  starred?: boolean;
  mutedUntil?: number | null;
  // When a Remind me brought the thread back to the Inbox; cleared when it's marked done.
  reminderAt?: number | null;
  systemMessage?: SystemMessage | null;
  triage?: InboxTriage;
  // Follow-ups on the first post.
  followUps?: FollowUp[];
  // Inbox rows only: my open follow-ups in this thread, soonest due first.
  assignedFollowUps?: FollowUp[];
}

export interface Comment {
  parts?: Part[];
  // Set when the post is by someone you blocked: the server leaves its content out.
  blocked?: boolean;
  version?: number;
  id: Id;
  threadId: Id;
  channelId: Id;
  workspaceId: Id;
  creator: Id | null;
  content: string;
  postedAt: number;
  lastEditedAt?: number | null;
  objIndex: number;
  attachments: Attachment[];
  linkPreview?: LinkPreview | null;
  reactions: Reactions;
  // Written by an assistant on the author's behalf, and the app it came through (API-SPEC 3.2).
  ai?: boolean;
  via?: string | null;
  mask?: Mask | null;
  systemMessage?: SystemMessage | null;
  conclusion?: boolean;
  // The closing comment is the summary the model drafted, kept or edited by the person who closed the thread.
  summary?: boolean;
  deleted?: boolean;
  failed?: boolean;
  recipients?: Id[];
  followUps?: FollowUp[];
}

export interface Tombstone {
  id: Id;
  objIndex: number;
  deleted: true;
}

// A deleted comment keeps who posted it and when, for the placeholder in the thread.
export interface CommentTombstone extends Tombstone {
  creator?: Id | null;
  postedAt?: number;
  mask?: Mask | null;
}

// Derived by the server from the member count: 1 is a note to yourself, 2 one-on-one, 3+ a group.
export type ConversationKind = 'direct' | 'group' | 'self';

export interface Conversation {
  id: Id;
  workspaceId: Id;
  title?: string | null;
  userIds: Id[];
  // Missing from older servers: use conversationKind() to read it.
  kind?: ConversationKind;
  lastActiveAt: number;
  lastObjIndex: number;
  lastReadObjIndex: number;
  archived?: boolean;
  mutedUntil?: number | null;
  private?: boolean;
  creator?: Id | null;
  createdAt?: number;
  unread?: boolean;
  snippet?: string;
  snippetCreator?: Id;
  snippetAttachments?: FileRef[];
}

export interface Message {
  parts?: Part[];
  // Set when the post is by someone you blocked: the server leaves its content out.
  blocked?: boolean;
  version?: number;
  id: Id;
  conversationId: Id;
  workspaceId: Id;
  creator: Id;
  content: string;
  postedAt: number;
  lastEditedAt?: number | null;
  objIndex: number;
  attachments: Attachment[];
  linkPreview?: LinkPreview | null;
  reactions: Reactions;
  // Written by an assistant on the author's behalf, and the app it came through (API-SPEC 3.2).
  ai?: boolean;
  via?: string | null;
  mask?: Mask | null;
  systemMessage?: SystemMessage | null;
  deleted?: boolean;
  followUps?: FollowUp[];
}

export interface MentionItem {
  id: Id;
  targetType: 'thread' | 'comment' | 'message';
  targetId: Id;
  threadId: Id | null;
  channelId: Id | null;
  conversationId: Id | null;
  title: string;
  snippet: string;
  snippetAttachments?: FileRef[];
  creator: Id;
  postedAt: number;
  createdAt: number;
}

export interface UnreadCounts {
  inbox: number;
  messages: number;
  channels: Record<string, number>;
}

export type InboxFilter = 'active' | 'done' | 'all';
export type NotifyAudience = 'participants' | 'channel' | 'thread';

export interface PostInput {
  content: string;
  attachments?: Attachment[];
  recipients?: Id[];
  groups?: Id[];
  notifyAudience?: NotifyAudience;
  threadAction?: 'close' | 'reopen';
  summary?: boolean;
  poll?: PollInput;
}

// A poll added from the composer. closesAt is epoch seconds; closesIn (seconds from sending) is
// used instead for a scheduled post, so "In 3 days" stays relative to when it goes out.
export interface PollInput {
  question: string;
  options: string[];
  multiple?: boolean;
  anonymous?: boolean;
  closesAt?: number | null;
  closesIn?: number;
  addToSummary?: boolean;
}

export interface PollOption {
  id: Id;
  label: string;
  count: number;
  // Absent on anonymous polls.
  voterIds?: Id[];
}

// GET /polls/:id. The realtime copy everyone gets has no myOptionIds; clients keep their own.
export interface Poll {
  object?: 'poll';
  id: Id;
  workspaceId: Id;
  targetType: 'thread' | 'comment' | 'message';
  targetId: Id;
  threadId: Id | null;
  conversationId: Id | null;
  creator: Id;
  question: string;
  multiple: boolean;
  anonymous: boolean;
  addToSummary: boolean;
  closesAt: number | null;
  closedAt: number | null;
  closed: boolean;
  options: PollOption[];
  voters: number;
  eligible: number;
  myOptionIds?: Id[];
  winners: Id[];
}

export interface NewThreadInput extends PostInput {
  title: string;
}

// Send later: a thread, comment or message waiting to be posted (GET /workspaces/:ws/scheduled-posts).
export type ScheduledKind = 'thread' | 'comment' | 'message';
export type ScheduledFailure = 'not_member' | 'thread_deleted' | 'channel_archived' | 'channel_deleted' | 'read_only' | 'agent_paused' | 'credential_revoked' | 'error';

export interface ScheduledPost {
  object?: 'scheduled_post';
  id: Id;
  workspaceId: Id;
  kind: ScheduledKind;
  channelId: Id | null;
  threadId: Id | null;
  conversationId: Id | null;
  title: string | null;
  content: string;
  attachments: Attachment[];
  poll?: PollInput | null;
  recipients: Id[] | null;
  groups: Id[] | null;
  notifyAudience: NotifyAudience | null;
  sendAt: number;
  status: 'scheduled' | 'sending' | 'failed';
  error: { code: ScheduledFailure | string; message: string } | null;
  createdAt: number;
  updatedAt: number;
}

export interface ScheduledInput extends PostInput {
  kind: ScheduledKind;
  channelId?: Id;
  threadId?: Id;
  conversationId?: Id;
  title?: string;
  sendAt: number;
}

export type ScheduledPatch = Partial<Pick<ScheduledInput, 'title' | 'content' | 'attachments' | 'sendAt'>> & {
  recipients?: Id[] | null;
  groups?: Id[] | null;
  notifyAudience?: NotifyAudience | null;
};

// Saved as a Later list (GET /workspaces/:ws/saved): a thread, comment or message, with its state,
// due date and reminder. The post comes embedded: a comment with its thread, a message with its conversation.
export type SavedTargetType = 'thread' | 'comment' | 'message';
export type SavedState = 'open' | 'completed';

export interface SavedItem {
  object?: 'saved_item';
  targetType: SavedTargetType;
  targetId: Id;
  threadId: Id | null;
  conversationId: Id | null;
  state: SavedState;
  dueAt: number | null;
  remindAt: number | null;
  remindedAt?: number | null;
  savedAt: number;
  completedAt: number | null;
  thread?: Thread;
  comment?: Comment;
  message?: Message;
  conversation?: Conversation;
}

export interface SavedPatch {
  state?: SavedState;
  dueAt?: number | null;
  remindAt?: number | null;
}

// Thread templates and recurring threads (GET /channels/:id/templates, /channels/:id/recurring-threads).
export interface ThreadTemplate {
  object?: 'thread_template';
  id: Id;
  workspaceId: Id;
  channelId: Id;
  name: string;
  title: string;
  content: string;
  recipients: Id[] | null;
  groups: Id[] | null;
  notifyAudience: NotifyAudience | null;
  createdBy: Id | null;
  createdAt: number;
  updatedAt: number;
}

export interface TemplateInput {
  name: string;
  title?: string;
  content?: string;
  recipients?: Id[];
  groups?: Id[];
  notifyAudience?: NotifyAudience;
}

// 1 is Monday, 7 is Sunday.
export interface RecurrenceRule {
  freq: 'weekly' | 'monthly';
  interval: number;
  weekdays?: number[];
  monthDay?: number;
  nth?: 1 | 2 | 3 | 4 | -1;
  weekday?: number;
  time: string;
}

export type RecurringPauseReason = 'manual' | 'not_member' | 'archived' | 'read_only' | 'author_removed' | 'agent_paused' | 'credential_revoked';

export interface RecurringThread {
  object?: 'recurring_thread';
  id: Id;
  workspaceId: Id;
  channelId: Id;
  templateId: Id | null;
  authorId: Id;
  title: string;
  content: string;
  recipients: Id[] | null;
  groups: Id[] | null;
  notifyAudience: NotifyAudience | null;
  rule: RecurrenceRule;
  timezone: string;
  startsAt: number;
  nextAt: number | null;
  paused: boolean;
  pausedReason: RecurringPauseReason | null;
  lastPostedAt: number | null;
  lastThreadId: Id | null;
  createdAt: number;
  updatedAt: number;
}

export interface RecurringInput {
  title: string;
  content?: string;
  recipients?: Id[];
  groups?: Id[];
  notifyAudience?: NotifyAudience;
  rule: RecurrenceRule;
  startsAt: number;
  timezone?: string;
  templateId?: Id;
}

export type RecurringPatch = Partial<Omit<RecurringInput, 'templateId'>> & { paused?: boolean };

export type ReactionTarget = 'thread' | 'comment' | 'message';

export interface MeResponse {
  user: User;
  workspaces: Workspace[];
  capabilities?: { butler?: boolean; summaries?: boolean };
}

export interface RealtimeEvent<T = unknown> {
  type: string;
  workspaceId?: Id;
  data: T;
}

export type CredentialResource = 'api' | 'mcp';

// What a password reset or change ended besides sessions and personal tokens (SEC12).
export interface PasswordResetResult {
  ok: true;
  agentKeysRevoked?: number;
  webhookEndpointsDisabled?: number;
  loginsDisconnected?: number;
}

export interface Credential {
  object: 'credential';
  id: Id;
  kind: 'pat' | 'agk' | 'oat' | 'ort' | 'whk';
  name: string;
  scopes: string[];
  channelIds: Id[] | null;
  workspaceId: Id | null;
  resources: CredentialResource[];
  legacy: boolean;
  apiVersion: string;
  createdAt: number;
  expiresAt: number | null;
  lastUsedAt: number | null;
  revokedAt?: number | null;
}

export interface NewCredentialInput {
  name: string;
  scopes: string[];
  resources?: CredentialResource[];
  workspaceId?: Id | null;
  channelIds?: Id[] | null;
  expiresInDays?: number | null;
}

export interface AccountDeletion {
  blockedBy: { id: Id; name: string }[];
  willDelete: { id: Id; name: string }[];
}

export interface Session {
  id: string;
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
  userAgent: string | null;
  current: boolean;
}

export interface Invite {
  id: Id;
  workspaceId: Id;
  email: string;
  role: Role;
  invitedBy: Id | null;
  createdAt: number;
  expiresAt: number;
  channelIds?: Id[];
}

export interface InvitePreview {
  workspace: { id: Id; name: string };
  email: string;
  role: Role;
  invitedBy: { id: Id; name: string } | null;
  expiresAt: number;
  accountExists: boolean;
  claimsImportedAccount?: boolean;
  importUnconfirmed?: boolean;
}

export interface IncomingWebhook {
  id: Id;
  name: string;
  channelId: Id | null;
  conversationId: Id | null;
  avatarUrl: string | null;
  createdAt: number;
}

export const WEBHOOK_EVENTS = ['thread.created', 'comment.created', 'message.created'] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];

export interface WebhookEndpoint {
  object: 'webhook_endpoint';
  id: Id;
  workspaceId: Id;
  ownerId: Id;
  url: string;
  types: string[];
  description: string;
  status: 'enabled' | 'disabled';
  disabledReason: string | null;
  kind: 'owned' | 'workspace' | 'legacy' | 'twist';
  channelIds: Id[] | null;
  conversationIds: Id[] | null;
  payload: 'thin' | 'full';
  filter: { channelId: Id | null; threadId: Id | null; conversationId: Id | null } | null;
  createdAt: number;
  updatedAt: number;
}

export interface WebhookDelivery {
  object: 'webhook_delivery';
  id: Id;
  endpointId: Id;
  eventId: string;
  eventType: string;
  status: 'pending' | 'delivered' | 'failed' | 'dropped';
  attempt: number;
  nextAttemptAt: number | null;
  lastStatus: number | null;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
}

export type ImportCount = number | { source: number; applied: number; deleted: number; skipped: number; total?: number };

export interface ImportProgress {
  scope?: 'workspace' | 'conversations';
  phase?: 'export' | 'load' | 'done' | 'incomplete';
  step?: string;
  done?: number;
  total?: number;
  counts?: Record<string, ImportCount>;
  attachments?: { local: number; remote: number; linkPreviews?: number };
  unlinkedUsers?: number;
  incomplete?: string[];
  notListed?: { threads: number; conversations: number };
}

export interface ImportJob {
  id: Id;
  workspaceId: Id;
  status: 'queued' | 'running' | 'done' | 'incomplete' | 'failed';
  progress: ImportProgress;
  error: string | null;
  createdAt: number;
  finishedAt: number | null;
}

export interface SearchResult {
  kind: 'thread' | 'comment' | 'message';
  id: Id;
  threadId?: Id;
  conversationId?: Id;
  channelId?: Id;
  title: string;
  snippet: string;
  postedAt: number;
  creator: Id | null;
}

export interface SearchParams {
  q: string;
  channelId?: Id;
  conversationId?: Id;
  authorId?: Id;
  kinds?: string;
  title?: string;
  toId?: Id;
  after?: number;
  before?: number;
  sort?: 'newest';
  offset?: number;
  limit?: number;
}

export interface Agent {
  object: 'agent';
  id: Id;
  workspaceId: Id;
  ownerId: Id | null;
  name: string;
  shortName: string;
  avatarUrl: string | null;
  description: string;
  modelLabel: string;
  homepageUrl: string | null;
  mentionPolicy: 'anyone' | 'members' | 'owner';
  status: 'active' | 'paused';
  visibility: 'guest' | 'member' | 'admin';
  createdAt: number;
  lastActiveAt: number | null;
  user: User;
}

export interface NewAgentInput {
  name: string;
  description?: string;
  modelLabel?: string;
  ownerId?: Id;
  avatarFileId?: string;
  channelIds?: Id[];
}

export interface AgentPatch {
  name?: string;
  description?: string;
  modelLabel?: string;
  ownerId?: Id;
  avatarFileId?: string | null;
  status?: 'active' | 'paused';
  budget?: Budget | null;
}

export type RunStatus = 'pending' | 'working' | 'awaiting_input' | 'completed' | 'failed' | 'cancelled' | 'stale';

export interface RunPlanStep {
  title: string;
  status: 'pending' | 'in_progress' | 'done' | 'failed';
}

// One unit of agent work (API-SPEC 3.12). People who can see its thread or conversation get its
// status text and plan; generation and lease are for the agent and whoever manages it.
export interface Run {
  object: 'run';
  id: Id;
  agentId: Id;
  workspaceId: Id;
  trigger: string;
  source: { type: string; id: Id } | null;
  threadId: Id | null;
  conversationId: Id | null;
  channelId: Id | null;
  status: RunStatus;
  statusText: string;
  plan: RunPlanStep[] | null;
  cancelRequested: boolean;
  chainDepth: number;
  createdAt: number;
  claimedAt: number | null;
  finishedAt: number | null;
  updatedAt: number;
  generation?: number;
  leaseUntil?: number | null;
}

export interface NewAgentKeyInput {
  name: string;
  scopes: string[];
  resources?: CredentialResource[];
  expiresInDays?: number;
}

export type ApprovalStatus = 'pending' | 'approved' | 'denied' | 'expired' | 'cancelled' | 'executing' | 'executed' | 'failed';

export interface Approvers {
  users: Id[];
  groups: Id[];
  admins: boolean;
}

// A gated approval stores the exact call it will run; a custom one stores the agent's own command JSON.
export interface GatedCommand {
  operationId: string;
  method: string;
  params: Record<string, unknown> | null;
  query: Record<string, unknown> | null;
  body: { title?: string; content?: string; attachments?: unknown[]; [key: string]: unknown } | null;
  target: { type?: string; id?: Id; workspaceId?: Id | null; channelId?: Id | null; conversationId?: Id | null };
  from?: { channelId: Id };
  // What a call that posts a template, recurring thread or scheduled post would say.
  post?: { title: string | null; content: string; attachments: unknown[]; poll?: PollInput };
}

export interface Approval {
  object: 'approval';
  id: Id;
  workspaceId: Id;
  kind: 'gated' | 'custom';
  // Deletes and invites: decided from the card, never with one tap on a notification.
  highImpact?: boolean;
  status: ApprovalStatus;
  title: string;
  body: string | null;
  command: unknown;
  commandHash: string;
  requestedBy: Id;
  approvers: Approvers;
  approverRules?: Approvers[];
  threadId: Id | null;
  channelId: Id | null;
  conversationId: Id | null;
  createdAt: number;
  expiresAt: number;
  decidedBy: Id | null;
  decidedAt: number | null;
  note: string | null;
  result: unknown;
}

export type ApprovalPolicyKind = 'agent_post' | 'agent_delete' | 'agent_move' | 'agent_channel' | 'agent_invite';

export interface ApprovalPolicy {
  object: 'approval_policy';
  id: Id;
  workspaceId: Id;
  kind: ApprovalPolicyKind;
  channelId: Id | null;
  conversationId: Id | null;
  approvers: Approvers;
  createdBy: Id | null;
  createdAt: number;
}

export interface BlockedUser {
  userId: Id;
  name: string;
  blockedAt: number;
}

export type ReportTarget = 'thread' | 'comment' | 'message' | 'user';
export type ReportReason = 'spam' | 'harassment' | 'inappropriate' | 'other';

export interface Report {
  id: Id;
  targetType: ReportTarget;
  targetId: Id;
  reason: ReportReason;
  note: string;
  excerpt: string;
  reporter: { id: Id; name: string };
  author: { id: Id; name: string } | null;
  threadId: Id | null;
  channelId: Id | null;
  conversationId: Id | null;
  createdAt: number;
  resolvedAt: number | null;
  resolvedBy: Id | null;
}

// Follow-ups (POST /follow-ups): one person asked to do something about a post, with an optional due
// day in their own time zone. overdue and dueToday come from the server, in the assignee's zone.
export type FollowUpTargetType = 'thread' | 'comment' | 'message';

export interface FollowUp {
  object?: 'follow_up';
  id: Id;
  workspaceId: Id;
  targetType: FollowUpTargetType;
  targetId: Id;
  threadId: Id | null;
  conversationId: Id | null;
  assigneeId: Id;
  creatorId: Id;
  note: string;
  dueOn: string | null;
  state: 'open' | 'done';
  overdue: boolean;
  dueToday: boolean;
  source: 'person' | 'suggestion';
  assigneeAccess: 'ok' | 'no_access' | 'left';
  createdAt: number;
  completedAt: number | null;
  completedBy: Id | null;
  // On list, read and event payloads: what a row shows about the post.
  post?: { snippet: string; creator: Id | null; threadTitle: string | null; channelId: Id | null } | null;
}

export interface FollowUpInput {
  targetType: FollowUpTargetType;
  targetId: Id;
  assigneeId: Id;
  dueOn?: string | null;
  note?: string;
  // 'suggestion': the person is creating it from an AI suggestion.
  source?: 'person' | 'suggestion';
}

// POST /follow-up-suggestions: one of threadId or conversationId; from* narrows to that post and later.
export interface FollowUpSuggestionInput {
  threadId?: Id;
  conversationId?: Id;
  fromCommentId?: Id;
  fromMessageId?: Id;
}

export interface FollowUpSuggestion {
  text: string;
  assigneeId: Id | null;
  dueDate: string | null;
  source: { type: FollowUpTargetType; id: Id };
  quote: string;
}

export type FollowUpPatch = Partial<Pick<FollowUp, 'state' | 'dueOn' | 'assigneeId' | 'note'>>;