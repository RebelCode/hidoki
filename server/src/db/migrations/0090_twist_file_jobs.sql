-- Posts the Twist sync brought over with Twist uploads still on files.twist.com. The sync's file
-- copier (sync/twist/files.ts) copies them into this server and points the post at the copies; a row
-- stays until that's done, or until the copier gives up on it. seq moves when the pull queues the post
-- again, so a copy that raced an edit doesn't clear the newer request.
CREATE TABLE IF NOT EXISTS twist_file_jobs (
  workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  local_id INTEGER NOT NULL,
  seq INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_at INTEGER NOT NULL,
  last_error TEXT,
  -- JSON list of files.twist.com URLs the copier stopped trying for this post (gone, too large).
  skipped TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, kind, local_id)
);
CREATE INDEX IF NOT EXISTS twist_file_jobs_due ON twist_file_jobs(next_at);

-- The files.twist.com URL each stored copy of a Twist upload was made from. A post edited here goes
-- back to Twist with the original link in place of the copy's, and a second post with the same upload
-- gets a hard link to a stored copy instead of a second download. Written when a copy is stored (sync
-- copier or backfill-twist-files); a copy made before this table existed is recorded when the sync
-- next reads its post from Twist.
CREATE TABLE IF NOT EXISTS twist_file_copies (
  file_id TEXT PRIMARY KEY REFERENCES files(id) ON DELETE CASCADE,
  workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  url TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS twist_file_copies_url ON twist_file_copies(workspace_id, url);

-- Bytes the sync's copier downloaded per workspace per UTC day (day = unix seconds / 86400), held
-- against HIDOKI_TWIST_FILE_COPY_DAILY_MB.
CREATE TABLE IF NOT EXISTS twist_file_bytes (
  workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  day INTEGER NOT NULL,
  bytes INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (workspace_id, day)
);
