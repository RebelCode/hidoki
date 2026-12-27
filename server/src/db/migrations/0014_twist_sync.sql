ALTER TABLE import_id_map ADD COLUMN origin TEXT;
ALTER TABLE import_id_map ADD COLUMN local_hash TEXT;
ALTER TABLE import_id_map ADD COLUMN remote_hash TEXT;
ALTER TABLE import_id_map ADD COLUMN remote_edited_at INTEGER;
ALTER TABLE import_id_map ADD COLUMN remote_updated_at INTEGER;
ALTER TABLE import_id_map ADD COLUMN remote_index INTEGER;
ALTER TABLE import_id_map ADD COLUMN remote_reactions TEXT;

CREATE TABLE twist_sync (
  workspace_id INTEGER PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  enabled INTEGER NOT NULL DEFAULT 0,
  twist_workspace_id INTEGER,
  api_base TEXT,
  oauth_base TEXT,
  client_id TEXT,
  client_secret_enc TEXT,
  sync_token_enc TEXT,
  sync_twist_user_id INTEGER,
  fallback_prefix TEXT NOT NULL DEFAULT '{name} via {app}:',
  hook_secret TEXT,
  hooks_subscribed INTEGER NOT NULL DEFAULT 0,
  threads_cursor INTEGER,
  conversations_cursor INTEGER,
  cycles INTEGER NOT NULL DEFAULT 0,
  last_sweep_at INTEGER,
  last_run_at INTEGER,
  last_duration_ms INTEGER,
  last_calls INTEGER,
  last_lag_seconds INTEGER,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE twist_outbox (
  id INTEGER PRIMARY KEY,
  workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  local_id INTEGER NOT NULL,
  op TEXT NOT NULL,
  user_id INTEGER,
  payload TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_at INTEGER NOT NULL,
  sent_at INTEGER,
  twist_id INTEGER,
  error TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX twist_outbox_due ON twist_outbox(workspace_id, status, next_at, id);
CREATE INDEX twist_outbox_object ON twist_outbox(workspace_id, kind, local_id, status);

CREATE TABLE twist_sync_log (
  id INTEGER PRIMARY KEY,
  workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  at INTEGER NOT NULL,
  level TEXT NOT NULL,
  kind TEXT,
  local_id INTEGER,
  twist_id INTEGER,
  message TEXT NOT NULL
);
CREATE INDEX twist_sync_log_ws ON twist_sync_log(workspace_id, id);

CREATE TABLE twist_user_tokens (
  workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  twist_user_id INTEGER NOT NULL,
  access_token_enc TEXT NOT NULL,
  scope TEXT,
  state_cursor INTEGER,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, user_id)
) WITHOUT ROWID;

CREATE TABLE twist_user_state (
  workspace_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  kind TEXT NOT NULL,
  local_id INTEGER NOT NULL,
  state TEXT NOT NULL,
  PRIMARY KEY (workspace_id, user_id, kind, local_id)
) WITHOUT ROWID;

CREATE TABLE twist_oauth_states (
  state_hash TEXT PRIMARY KEY,
  workspace_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  created_at INTEGER NOT NULL
) WITHOUT ROWID;
