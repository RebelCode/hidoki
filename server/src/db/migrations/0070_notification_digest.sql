-- Notifications waiting for the hourly email digest (services/digest.ts). A row is queued when the
-- recipient's email level lets the notification through, and goes when the digest is sent or it
-- turns a week old.
CREATE TABLE IF NOT EXISTS notification_digest (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  thread_id INTEGER,
  conversation_id INTEGER,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  url TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS notification_digest_user ON notification_digest(user_id, created_at);
