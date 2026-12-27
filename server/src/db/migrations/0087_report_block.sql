-- App Store guideline 1.2: people can block each other and report posts or people to the workspace's admins.
-- A block hides the blocked person's posts from the blocker only; it is never shown to the blocked person.
CREATE TABLE IF NOT EXISTS user_blocks (
  blocker_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  blocked_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (blocker_id, blocked_id),
  CHECK (blocker_id <> blocked_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS user_blocks_blocked ON user_blocks (blocked_id);

CREATE TABLE IF NOT EXISTS content_reports (
  id INTEGER PRIMARY KEY,
  workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  reporter_id INTEGER NOT NULL REFERENCES users(id) DEFERRABLE INITIALLY DEFERRED,
  target_type TEXT NOT NULL CHECK (target_type IN ('thread', 'comment', 'message', 'user')),
  target_id INTEGER NOT NULL,
  reason TEXT NOT NULL CHECK (reason IN ('spam', 'harassment', 'inappropriate', 'other')),
  note TEXT NOT NULL DEFAULT '',
  -- The reported text as it was when reported, so deleting or editing it doesn't remove the evidence.
  snapshot TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  resolved_at INTEGER,
  resolved_by INTEGER REFERENCES users(id) DEFERRABLE INITIALLY DEFERRED
);
CREATE INDEX IF NOT EXISTS content_reports_workspace ON content_reports (workspace_id, resolved_at, id);
