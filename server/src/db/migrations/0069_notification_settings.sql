-- Notification levels per surface and the mobile delay, one row per person and workspace (Twist's
-- notification settings are per team). No row means the defaults in services/notification-settings.ts.
CREATE TABLE IF NOT EXISTS notification_settings (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  desktop TEXT NOT NULL DEFAULT 'all',
  mobile TEXT NOT NULL DEFAULT 'all',
  email TEXT NOT NULL DEFAULT 'none',
  mobile_delay INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, workspace_id)
);
