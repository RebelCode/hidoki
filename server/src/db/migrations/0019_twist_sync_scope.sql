CREATE TABLE twist_sync_channels (
  workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  added_at INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, channel_id)
) WITHOUT ROWID;
ALTER TABLE twist_sync ADD COLUMN sync_dms INTEGER NOT NULL DEFAULT 0;
ALTER TABLE twist_sync ADD COLUMN hooks_token_enc TEXT;
ALTER TABLE twist_sends ADD COLUMN review_until INTEGER;

CREATE TABLE twist_holds (
  workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  local_id INTEGER NOT NULL,
  reason TEXT NOT NULL,
  decision TEXT,
  at INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, kind, local_id)
) WITHOUT ROWID;

CREATE TABLE twist_cooldowns (
  account TEXT PRIMARY KEY,
  until INTEGER NOT NULL
) WITHOUT ROWID;
