CREATE TABLE signups (
  token_hash TEXT PRIMARY KEY,
  email TEXT NOT NULL COLLATE NOCASE,
  name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  workspace_name TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX signups_email ON signups(email);
