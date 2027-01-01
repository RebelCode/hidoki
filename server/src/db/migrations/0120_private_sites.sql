-- Sites that need a sign-in, connected per workspace by an admin so links to them get a preview.
-- origin is scheme, host and port only. The token is sealed with HIDOKI_SECRET_KEY
-- (stored-secrets.ts), bound to the workspace and the origin, and only ever sent to that origin.
CREATE TABLE IF NOT EXISTS private_sites (
  id INTEGER PRIMARY KEY,
  workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  name TEXT NOT NULL,
  origin TEXT NOT NULL,
  token_enc TEXT NOT NULL,
  created_by INTEGER,
  created_at INTEGER NOT NULL,
  UNIQUE (workspace_id, origin)
);
