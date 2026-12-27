CREATE TABLE credentials (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN ('pat', 'agk', 'oat', 'ort', 'whk')),
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  workspace_id INTEGER REFERENCES workspaces(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  client_id INTEGER,
  grant_id INTEGER,
  name TEXT NOT NULL DEFAULT '',
  token_hash TEXT NOT NULL UNIQUE,
  scopes TEXT NOT NULL DEFAULT '',
  channel_ids TEXT,
  resource TEXT NOT NULL DEFAULT 'api',
  legacy INTEGER NOT NULL DEFAULT 0,
  api_version TEXT NOT NULL,
  created_by INTEGER,
  created_at INTEGER NOT NULL,
  expires_at INTEGER,
  last_used_at INTEGER,
  last_used_ip TEXT,
  revoked_at INTEGER,
  family_id INTEGER
);
CREATE INDEX credentials_user ON credentials(user_id);
CREATE INDEX credentials_family ON credentials(family_id) WHERE family_id IS NOT NULL;

-- Each token keeps its api_tokens id, so a script that saved it can still revoke it at /me/tokens/:id.
INSERT INTO credentials (id, kind, user_id, name, token_hash, scopes, resource, legacy, api_version, created_by, created_at, last_used_at)
  SELECT id, 'pat', user_id, name, token_hash, '*', 'api', 1, 'legacy', user_id, created_at, last_used_at FROM api_tokens ORDER BY id;

-- /me/tokens, sign-out-everywhere and password reset still write api_tokens until P2 moves them;
-- these keep the legacy credential rows in step, so a deleted token stops resolving at once.
CREATE TRIGGER api_tokens_credentials_insert AFTER INSERT ON api_tokens BEGIN
  INSERT INTO credentials (kind, user_id, name, token_hash, scopes, resource, legacy, api_version, created_by, created_at, last_used_at)
  VALUES ('pat', NEW.user_id, NEW.name, NEW.token_hash, '*', 'api', 1, 'legacy', NEW.user_id, NEW.created_at, NEW.last_used_at);
END;

CREATE TRIGGER api_tokens_credentials_delete AFTER DELETE ON api_tokens BEGIN
  DELETE FROM credentials WHERE token_hash = OLD.token_hash AND legacy = 1;
END;
