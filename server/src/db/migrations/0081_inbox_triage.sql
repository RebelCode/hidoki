-- How each person views their inbox in a workspace: the grouping they picked, and after how many
-- days a read thread with nothing new steps aside into Quiet (0 keeps everything in the list). No row
-- means the defaults in services/inbox-triage.ts.
CREATE TABLE IF NOT EXISTS inbox_settings (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  group_by TEXT NOT NULL DEFAULT 'date',
  quiet_days INTEGER NOT NULL DEFAULT 3,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, workspace_id)
);

-- The butler model's sorting of one inbox thread for one person, valid while the thread is still at
-- the version it read (its last_obj_index). The fixed rules run on every read; this only refines them.
CREATE TABLE IF NOT EXISTS inbox_triage (
  user_id INTEGER NOT NULL,
  thread_id INTEGER NOT NULL REFERENCES threads(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  version INTEGER NOT NULL,
  bucket TEXT NOT NULL,
  reason TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, thread_id)
);
