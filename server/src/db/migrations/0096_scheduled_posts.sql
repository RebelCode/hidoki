-- Send later: a thread, comment or message the author asked the server to post at send_at.
-- A row is deleted in the same transaction that posts it. A row that couldn't be posted stays as
-- 'failed' with a reason, until its author edits, sends or deletes it. ai and via_client_id keep
-- the author stamp of the credential that scheduled it, so the post is labelled the same way.
CREATE TABLE IF NOT EXISTS scheduled_posts (
  id INTEGER PRIMARY KEY,
  workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  kind TEXT NOT NULL CHECK (kind IN ('thread', 'comment', 'message')),
  channel_id INTEGER,
  thread_id INTEGER,
  conversation_id INTEGER,
  title TEXT,
  content TEXT NOT NULL DEFAULT '',
  attachments TEXT NOT NULL DEFAULT '[]',
  recipients TEXT,
  groups TEXT,
  notify_audience TEXT,
  parts TEXT,
  poll TEXT,
  send_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled', 'sending', 'failed')),
  error_code TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  ai INTEGER NOT NULL DEFAULT 0,
  via_client_id INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS scheduled_posts_due ON scheduled_posts(status, send_at);
CREATE INDEX IF NOT EXISTS scheduled_posts_user ON scheduled_posts(user_id, workspace_id, send_at);
