export type Role = 'ADMIN' | 'USER' | 'GUEST';

// bot stays for the Twist wire format: it's 1 for every kind except human.
export type UserKind = 'human' | 'agent' | 'integration';

export type UserRow = {
  id: number;
  email: string;
  name: string;
  short_name: string;
  password_hash: string | null;
  avatar_file_id: string | null;
  timezone: string;
  profession: string;
  about: string;
  contact: string;
  display_email: number;
  lang: string;
  lang_set: number;
  bot: number;
  kind: UserKind;
  // 1 for an agent user that is a plain app, like a website that posts here. It only changes the badge.
  app: number;
  removed: number;
  pending: number;
  claim_email: string | null;
  claim_legacy: number;
  away_type: string | null;
  away_from: number | null;
  away_to: number | null;
  snooze_until: number | null;
  dnd: string | null;
  tour_completed_at: number | null;
  created_at: number;
};

export type WorkspaceRow = {
  id: number;
  name: string;
  creator: number | null;
  created_at: number;
  avatar_file_id: string | null;
  default_channel_id: number | null;
  prevent_invites: number;
  prevent_guests: number;
  prevent_integrations: number;
  invite_link_token: string | null;
  billing_status: string | null;
  trial_ends_at: number | null;
  current_period_end: number | null;
  past_due_since: number | null;
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  stripe_item_id: string | null;
  billing_seats: number;
  billing_event_at: number;
  checkout_session_id: string | null;
  checkout_expires_at: number | null;
  // A palette key (services/accents.ts); NULL means Hidoki blue.
  accent: string | null;
  // 1 (the default) shows a preview card for the first link in each post.
  link_previews?: number;
  // 1 once an admin turned AI on (butler/workspace-ai.ts); 0 is the default.
  ai_enabled?: number;
};

export type ChannelRow = {
  id: number;
  workspace_id: number;
  name: string;
  description: string;
  creator: number | null;
  public: number;
  archived: number;
  color: number | null;
  icon: number | null;
  symbol: string | null;
  logo_file_id: string | null;
  created_at: number;
  default_recipients: string;
  default_groups: string;
  use_default_recipients: number;
  alerts: number;
  version: number;
};

export type GroupRow = {
  id: number;
  workspace_id: number;
  name: string;
  description: string;
  created_at: number;
  version: number;
};

export type InviteRow = {
  id: number;
  workspace_id: number;
  email: string;
  role: Role;
  token_hash: string;
  invited_by: number | null;
  created_at: number;
  accepted_at: number | null;
  expires_at: number;
  channel_ids: string;
  // Its place in the workspace's order of invites and member decisions when last sent (migration 112).
  sent_seq: number;
  // For one asked for through the team link, a hash of that link.
  link_hash: string | null;
};

export type FileRow = {
  id: string;
  workspace_id: number | null;
  uploader: number | null;
  file_name: string;
  mime: string;
  size: number;
  sha256: string;
  width: number | null;
  height: number | null;
  created_at: number;
  path: string;
};

export type MentionPolicy = 'anyone' | 'members' | 'owner';
export type AgentStatus = 'active' | 'paused';

export type AgentRow = {
  user_id: number;
  workspace_id: number;
  owner_id: number | null;
  description: string;
  model_label: string;
  homepage_url: string | null;
  delivery: string;
  mention_policy: MentionPolicy;
  status: AgentStatus;
  budget: string | null;
  created_by: number | null;
  created_at: number;
  // The OAuth app this agent was installed as, if it came from an install.
  client_id: number | null;
};

export type ScheduledPostKind = 'thread' | 'comment' | 'message';
export type ScheduledPostStatus = 'scheduled' | 'sending' | 'failed';

// A post waiting to be sent (migration 96). JSON columns hold the create input as given.
export type ScheduledPostRow = {
  id: number;
  workspace_id: number;
  user_id: number;
  kind: ScheduledPostKind;
  channel_id: number | null;
  thread_id: number | null;
  conversation_id: number | null;
  title: string | null;
  content: string;
  attachments: string;
  recipients: string | null;
  groups: string | null;
  notify_audience: string | null;
  parts: string | null;
  poll: string | null;
  send_at: number;
  status: ScheduledPostStatus;
  error_code: string | null;
  attempts: number;
  ai: number;
  via_client_id: number | null;
  // The agent key it was scheduled with (migration 104); null for a person's.
  credential_id: number | null;
  created_at: number;
  updated_at: number;
};

export type SavedTargetType = 'thread' | 'comment' | 'message';

// A saved item's Later details (migration 99). A thread is saved while it's starred; its row here
// only adds details. Comments and messages are saved while their row exists.
export type SavedItemRow = {
  user_id: number;
  workspace_id: number;
  target_type: SavedTargetType;
  target_id: number;
  thread_id: number | null;
  conversation_id: number | null;
  state: 'open' | 'completed';
  due_at: number | null;
  remind_at: number | null;
  reminded_at: number | null;
  created_at: number;
  completed_at: number | null;
};

// A poll on a thread, comment or message (migration 100).
export type PollRow = {
  id: number;
  workspace_id: number;
  target_type: 'thread' | 'comment' | 'message';
  target_id: number;
  thread_id: number | null;
  conversation_id: number | null;
  creator: number;
  question: string;
  multiple: number;
  anonymous: number;
  add_to_summary: number;
  closes_at: number | null;
  closed_at: number | null;
  closed_by: number | null;
  created_at: number;
};

// A channel's thread template (migration 101). recipients and groups are JSON id lists.
export type ThreadTemplateRow = {
  id: number;
  workspace_id: number;
  channel_id: number;
  name: string;
  title: string;
  content: string;
  recipients: string | null;
  groups: string | null;
  notify_audience: string | null;
  created_by: number | null;
  created_at: number;
  updated_at: number;
};

export type RecurringPauseReason = 'manual' | 'not_member' | 'archived' | 'read_only' | 'author_removed' | 'agent_paused' | 'credential_revoked';

// A thread posted on a schedule (migration 101). rule is JSON (services/recurrence.ts).
export type RecurringThreadRow = {
  id: number;
  workspace_id: number;
  channel_id: number;
  template_id: number | null;
  author_id: number;
  title: string;
  content: string;
  recipients: string | null;
  groups: string | null;
  notify_audience: string | null;
  rule: string;
  timezone: string;
  starts_at: number;
  next_at: number | null;
  retry_at: number | null;
  paused_reason: RecurringPauseReason | null;
  last_posted_at: number | null;
  last_thread_id: number | null;
  // Whether AI wrote it, and through which app (migration 105), for the threads it posts.
  ai: number;
  via_client_id: number | null;
  // The agent key it was set up with (migration 104); null for a person's.
  credential_id: number | null;
  created_at: number;
  updated_at: number;
};

export type FollowUpTargetType = 'thread' | 'comment' | 'message';

// A follow-up on a post (migration 102). thread_id is set for a thread's first post and its
// comments, conversation_id for a message. due_on is 'YYYY-MM-DD' in the assignee's time zone.
export type FollowUpRow = {
  id: number;
  workspace_id: number;
  target_type: FollowUpTargetType;
  target_id: number;
  thread_id: number | null;
  conversation_id: number | null;
  assignee_id: number;
  creator_id: number;
  note: string;
  due_on: string | null;
  state: 'open' | 'done';
  surfaced_on: string | null;
  source: 'person' | 'suggestion';
  created_at: number;
  completed_at: number | null;
  completed_by: number | null;
};
