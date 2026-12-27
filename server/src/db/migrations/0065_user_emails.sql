-- Extra email addresses on an account (Twist's Manage email), and the confirmation links that add them.
CREATE TABLE IF NOT EXISTS user_emails (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  added_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS user_emails_user ON user_emails(user_id);

CREATE TABLE IF NOT EXISTS email_additions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  email TEXT NOT NULL COLLATE NOCASE,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS email_additions_user ON email_additions(user_id);
