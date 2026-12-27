-- Sign in with Google and Apple. A login ties an account to the provider's subject id, so it keeps
-- working when either side's email changes later.
CREATE TABLE IF NOT EXISTS user_logins (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  provider TEXT NOT NULL,
  subject TEXT NOT NULL,
  email TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER,
  UNIQUE (provider, subject),
  UNIQUE (user_id, provider)
);

-- One row per sign-in attempt in flight, keyed by the hash of its state. browser_hash ties it to
-- the browser that started it, so a callback link can't sign someone else in. Rows last ten minutes.
CREATE TABLE IF NOT EXISTS sign_in_attempts (
  state_hash TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  browser_hash TEXT NOT NULL,
  nonce TEXT NOT NULL,
  code_verifier TEXT NOT NULL,
  user_id INTEGER REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  invite_token TEXT,
  next_path TEXT,
  from_path TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sign_in_attempts_created ON sign_in_attempts(created_at);
