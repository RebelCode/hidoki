-- Avatar copies are built only for files a user or workspace shows as its avatar, and the file route
-- asks that on every request.
CREATE INDEX IF NOT EXISTS idx_users_avatar_file ON users(avatar_file_id) WHERE avatar_file_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_workspaces_avatar_file ON workspaces(avatar_file_id) WHERE avatar_file_id IS NOT NULL;
