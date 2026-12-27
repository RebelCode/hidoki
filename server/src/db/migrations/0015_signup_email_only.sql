DROP TABLE signups;
CREATE TABLE signups (
  token_hash TEXT PRIMARY KEY,
  email TEXT NOT NULL COLLATE NOCASE,
  created_at INTEGER NOT NULL
);
CREATE INDEX signups_email ON signups(email);
