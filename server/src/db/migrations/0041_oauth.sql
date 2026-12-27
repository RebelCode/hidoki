-- OAuth 2.1 act-as-me (API-SPEC 3.2, P11). Every statement is idempotent, because the 0033
-- migration test rewinds schema_version and replays every later migration.

-- Apps that may ask a person for a grant. 'metadata' rows are Client ID Metadata Documents fetched
-- from their https client_id and cached; 'registered' rows are pre-registered by a workspace admin.
CREATE TABLE IF NOT EXISTS oauth_clients (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  client_id TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL CHECK (kind IN ('metadata', 'registered')),
  workspace_id INTEGER REFERENCES workspaces(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  name TEXT NOT NULL,
  client_uri TEXT,
  logo_uri TEXT,
  redirect_uris TEXT NOT NULL,
  created_by INTEGER,
  created_at INTEGER NOT NULL,
  fetched_at INTEGER,
  disabled_at INTEGER
);

-- One row per consent. actor is the user the tokens act as: the person themself in Phase 1.
-- Revoking a grant revokes every credential carrying its grant_id.
CREATE TABLE IF NOT EXISTS oauth_grants (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  client_id INTEGER NOT NULL REFERENCES oauth_clients(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  actor INTEGER NOT NULL,
  scopes TEXT NOT NULL,
  channel_ids TEXT,
  resource TEXT NOT NULL CHECK (resource IN ('api', 'mcp')),
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS oauth_grants_user ON oauth_grants(user_id) WHERE revoked_at IS NULL;

-- Single-use, 60-second authorization codes, bound to the client, the exact redirect URI, the PKCE
-- challenge, the resource and the grant. Only the hash is stored. A used code stays a day so a
-- second redemption is recognised and revokes what the first one issued.
CREATE TABLE IF NOT EXISTS oauth_codes (
  code_hash TEXT PRIMARY KEY,
  client_id INTEGER NOT NULL REFERENCES oauth_clients(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  grant_id INTEGER NOT NULL REFERENCES oauth_grants(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  resource TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);
CREATE INDEX IF NOT EXISTS oauth_codes_created ON oauth_codes(created_at);

CREATE INDEX IF NOT EXISTS credentials_grant ON credentials(grant_id) WHERE grant_id IS NOT NULL;
