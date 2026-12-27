CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT
);

CREATE TABLE users (
  id INTEGER PRIMARY KEY,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name TEXT NOT NULL,
  short_name TEXT NOT NULL DEFAULT '',
  password_hash TEXT,
  avatar_file_id TEXT,
  timezone TEXT NOT NULL DEFAULT 'UTC',
  profession TEXT NOT NULL DEFAULT '',
  lang TEXT NOT NULL DEFAULT 'en',
  bot INTEGER NOT NULL DEFAULT 0,
  removed INTEGER NOT NULL DEFAULT 0,
  pending INTEGER NOT NULL DEFAULT 0,
  away_type TEXT,
  away_from INTEGER,
  away_to INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  user_agent TEXT NOT NULL DEFAULT ''
);
CREATE INDEX sessions_user ON sessions(user_id);

CREATE TABLE api_tokens (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER
);
CREATE INDEX api_tokens_user ON api_tokens(user_id);

CREATE TABLE password_resets (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  created_at INTEGER NOT NULL,
  used_at INTEGER
);
CREATE INDEX password_resets_user ON password_resets(user_id);

CREATE TABLE workspaces (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  creator INTEGER,
  created_at INTEGER NOT NULL,
  avatar_file_id TEXT,
  default_channel_id INTEGER
);

CREATE TABLE workspace_users (
  workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  role TEXT NOT NULL DEFAULT 'USER' CHECK (role IN ('ADMIN', 'USER', 'GUEST')),
  joined_at INTEGER NOT NULL,
  removed INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (workspace_id, user_id)
);
CREATE INDEX workspace_users_user ON workspace_users(user_id);

CREATE TABLE invites (
  id INTEGER PRIMARY KEY,
  workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  email TEXT NOT NULL COLLATE NOCASE,
  role TEXT NOT NULL DEFAULT 'USER' CHECK (role IN ('ADMIN', 'USER', 'GUEST')),
  token_hash TEXT NOT NULL UNIQUE,
  invited_by INTEGER,
  created_at INTEGER NOT NULL,
  accepted_at INTEGER,
  expires_at INTEGER NOT NULL
);
CREATE INDEX invites_workspace ON invites(workspace_id);

CREATE TABLE groups (
  id INTEGER PRIMARY KEY,
  workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE INDEX groups_workspace ON groups(workspace_id);

CREATE TABLE group_members (
  group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  user_id INTEGER NOT NULL,
  PRIMARY KEY (group_id, user_id)
);
CREATE INDEX group_members_user ON group_members(user_id);

CREATE TABLE channels (
  id INTEGER PRIMARY KEY,
  workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  creator INTEGER,
  public INTEGER NOT NULL DEFAULT 1,
  archived INTEGER NOT NULL DEFAULT 0,
  color INTEGER,
  icon INTEGER,
  created_at INTEGER NOT NULL,
  default_recipients TEXT NOT NULL DEFAULT '[]',
  default_groups TEXT NOT NULL DEFAULT '[]',
  use_default_recipients INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX channels_workspace ON channels(workspace_id, archived);

CREATE TABLE channel_members (
  channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  user_id INTEGER NOT NULL,
  favorited INTEGER NOT NULL DEFAULT 0,
  muted_until INTEGER,
  joined_at INTEGER NOT NULL,
  PRIMARY KEY (channel_id, user_id)
);
CREATE INDEX channel_members_user ON channel_members(user_id);

CREATE TABLE threads (
  id INTEGER PRIMARY KEY,
  workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  creator INTEGER,
  title TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL DEFAULT '',
  posted_at INTEGER NOT NULL,
  last_updated_at INTEGER NOT NULL,
  last_edited_at INTEGER,
  pinned INTEGER NOT NULL DEFAULT 0,
  pinned_at INTEGER,
  closed INTEGER NOT NULL DEFAULT 0,
  comment_count INTEGER NOT NULL DEFAULT 0,
  last_obj_index INTEGER NOT NULL DEFAULT 0,
  deleted INTEGER NOT NULL DEFAULT 0,
  system_message TEXT,
  mask TEXT,
  attachments TEXT NOT NULL DEFAULT '[]',
  recipients TEXT NOT NULL DEFAULT '[]',
  groups TEXT NOT NULL DEFAULT '[]',
  actions TEXT NOT NULL DEFAULT '[]'
);
CREATE INDEX threads_channel ON threads(channel_id, deleted, last_updated_at DESC);
CREATE INDEX threads_workspace ON threads(workspace_id, last_updated_at DESC);
CREATE INDEX threads_pinned ON threads(channel_id, pinned_at DESC) WHERE pinned = 1;

CREATE TABLE comments (
  id INTEGER PRIMARY KEY,
  thread_id INTEGER NOT NULL REFERENCES threads(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  channel_id INTEGER NOT NULL,
  workspace_id INTEGER NOT NULL,
  creator INTEGER,
  content TEXT NOT NULL DEFAULT '',
  posted_at INTEGER NOT NULL,
  last_edited_at INTEGER,
  obj_index INTEGER NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0,
  deleted_by INTEGER,
  system_message TEXT,
  mask TEXT,
  attachments TEXT NOT NULL DEFAULT '[]',
  recipients TEXT NOT NULL DEFAULT '[]',
  groups TEXT NOT NULL DEFAULT '[]'
);
CREATE INDEX comments_thread ON comments(thread_id, obj_index);
CREATE INDEX comments_workspace ON comments(workspace_id, posted_at DESC);
CREATE INDEX comments_creator ON comments(creator, posted_at DESC);

CREATE TABLE thread_participants (
  thread_id INTEGER NOT NULL REFERENCES threads(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  user_id INTEGER NOT NULL,
  PRIMARY KEY (thread_id, user_id)
);
CREATE INDEX thread_participants_user ON thread_participants(user_id);

CREATE TABLE thread_user_state (
  thread_id INTEGER NOT NULL REFERENCES threads(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  user_id INTEGER NOT NULL,
  last_read_obj_index INTEGER NOT NULL DEFAULT -1,
  in_inbox INTEGER NOT NULL DEFAULT 0,
  done INTEGER NOT NULL DEFAULT 0,
  starred INTEGER NOT NULL DEFAULT 0,
  muted_until INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (thread_id, user_id)
);
CREATE INDEX thread_user_state_inbox ON thread_user_state(user_id, in_inbox, done, updated_at DESC);
CREATE INDEX thread_user_state_starred ON thread_user_state(user_id, updated_at DESC) WHERE starred = 1;

CREATE TABLE conversations (
  id INTEGER PRIMARY KEY,
  workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  title TEXT,
  private INTEGER NOT NULL DEFAULT 1,
  creator INTEGER,
  created_at INTEGER NOT NULL,
  last_active_at INTEGER NOT NULL,
  last_obj_index INTEGER NOT NULL DEFAULT -1
);
CREATE INDEX conversations_workspace ON conversations(workspace_id, last_active_at DESC);

CREATE TABLE conversation_users (
  conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  user_id INTEGER NOT NULL,
  last_read_obj_index INTEGER NOT NULL DEFAULT -1,
  archived INTEGER NOT NULL DEFAULT 0,
  muted_until INTEGER,
  PRIMARY KEY (conversation_id, user_id)
);
CREATE INDEX conversation_users_user ON conversation_users(user_id, archived);

CREATE TABLE conversation_messages (
  id INTEGER PRIMARY KEY,
  conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  workspace_id INTEGER NOT NULL,
  creator INTEGER,
  content TEXT NOT NULL DEFAULT '',
  posted_at INTEGER NOT NULL,
  last_edited_at INTEGER,
  obj_index INTEGER NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0,
  system_message TEXT,
  mask TEXT,
  attachments TEXT NOT NULL DEFAULT '[]'
);
CREATE INDEX conversation_messages_conversation ON conversation_messages(conversation_id, obj_index);
CREATE INDEX conversation_messages_workspace ON conversation_messages(workspace_id, posted_at DESC);

CREATE TABLE reactions (
  target_type TEXT NOT NULL CHECK (target_type IN ('thread', 'comment', 'message')),
  target_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  emoji TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (target_type, target_id, user_id, emoji)
);

CREATE TABLE mentions (
  id INTEGER PRIMARY KEY,
  workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  user_id INTEGER NOT NULL,
  target_type TEXT NOT NULL CHECK (target_type IN ('thread', 'comment', 'message')),
  target_id INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX mentions_user ON mentions(user_id, workspace_id, created_at DESC);
CREATE INDEX mentions_target ON mentions(target_type, target_id);

CREATE TABLE files (
  id TEXT PRIMARY KEY,
  workspace_id INTEGER REFERENCES workspaces(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  uploader INTEGER,
  file_name TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  width INTEGER,
  height INTEGER,
  created_at INTEGER NOT NULL,
  path TEXT NOT NULL
);
CREATE INDEX files_workspace ON files(workspace_id);
CREATE INDEX files_sha256 ON files(sha256);

CREATE TABLE incoming_webhooks (
  id INTEGER PRIMARY KEY,
  workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  channel_id INTEGER REFERENCES channels(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  conversation_id INTEGER REFERENCES conversations(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  name TEXT NOT NULL,
  avatar_url TEXT,
  token_hash TEXT NOT NULL UNIQUE,
  created_by INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX incoming_webhooks_workspace ON incoming_webhooks(workspace_id);

CREATE TABLE outgoing_webhooks (
  id INTEGER PRIMARY KEY,
  workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  target_url TEXT NOT NULL,
  events TEXT NOT NULL DEFAULT '[]',
  secret TEXT NOT NULL,
  created_by INTEGER,
  created_at INTEGER NOT NULL,
  active INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX outgoing_webhooks_workspace ON outgoing_webhooks(workspace_id, active);

CREATE TABLE push_subscriptions (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  kind TEXT NOT NULL CHECK (kind IN ('webpush', 'relay')),
  endpoint TEXT NOT NULL UNIQUE,
  keys TEXT NOT NULL DEFAULT '{}',
  platform TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX push_subscriptions_user ON push_subscriptions(user_id);

CREATE VIRTUAL TABLE search USING fts5(
  kind UNINDEXED,
  ref_id UNINDEXED,
  workspace_id UNINDEXED,
  scope_id UNINDEXED,
  title,
  body,
  tokenize = 'unicode61 remove_diacritics 2',
  prefix = '2 3'
);

CREATE TABLE import_jobs (
  id INTEGER PRIMARY KEY,
  workspace_id INTEGER,
  source TEXT NOT NULL CHECK (source IN ('twist')),
  status TEXT NOT NULL DEFAULT 'queued',
  progress TEXT NOT NULL DEFAULT '{}',
  error TEXT,
  created_by INTEGER,
  created_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE INDEX import_jobs_workspace ON import_jobs(workspace_id, created_at DESC);
