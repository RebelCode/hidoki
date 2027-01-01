-- A person may connect an app to every workspace they're in, which a null workspace_id means here as
-- it does on credentials. SQLite can't drop a NOT NULL, and rebuilding the table would delete the
-- codes that reference it, so the column is swapped for a nullable one.
ALTER TABLE oauth_grants RENAME COLUMN workspace_id TO bound_workspace_id;
ALTER TABLE oauth_grants ADD COLUMN workspace_id INTEGER REFERENCES workspaces(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED;
UPDATE oauth_grants SET workspace_id = bound_workspace_id;
ALTER TABLE oauth_grants DROP COLUMN bound_workspace_id;
