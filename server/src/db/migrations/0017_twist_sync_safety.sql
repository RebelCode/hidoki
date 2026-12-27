ALTER TABLE import_id_map ADD COLUMN suspended TEXT;
ALTER TABLE import_id_map ADD COLUMN suspended_at INTEGER;
ALTER TABLE twist_sync ADD COLUMN generation INTEGER NOT NULL DEFAULT 0;
ALTER TABLE twist_sync ADD COLUMN cooldown_until INTEGER;
ALTER TABLE twist_outbox ADD COLUMN lease_until INTEGER;
ALTER TABLE twist_user_tokens ADD COLUMN status TEXT NOT NULL DEFAULT 'ok';
ALTER TABLE twist_user_tokens ADD COLUMN last_error TEXT;
ALTER TABLE twist_user_tokens ADD COLUMN refresh_token_enc TEXT;
ALTER TABLE twist_user_tokens ADD COLUMN expires_at INTEGER;
ALTER TABLE twist_user_tokens ADD COLUMN cooldown_until INTEGER;
ALTER TABLE twist_oauth_states ADD COLUMN session_hash TEXT;

CREATE TABLE twist_sends (
  id INTEGER PRIMARY KEY,
  workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  outbox_id INTEGER NOT NULL,
  correlation TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,
  local_id INTEGER NOT NULL,
  endpoint TEXT NOT NULL,
  container_id INTEGER NOT NULL,
  actor_twist_id INTEGER,
  title TEXT,
  content TEXT NOT NULL,
  status TEXT NOT NULL,
  twist_id INTEGER,
  candidates TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  resolved_at INTEGER,
  resolved_by INTEGER
);
CREATE INDEX twist_sends_status ON twist_sends(workspace_id, status, kind, container_id);
CREATE INDEX twist_sends_outbox ON twist_sends(outbox_id);
