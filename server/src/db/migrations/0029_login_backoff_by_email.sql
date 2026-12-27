DROP TABLE login_backoff;
CREATE TABLE login_backoff (
  email_hash TEXT PRIMARY KEY,
  failed_count INTEGER NOT NULL,
  not_before INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX login_backoff_updated ON login_backoff(updated_at);
