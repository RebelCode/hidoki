-- Thread templates and recurring threads. A template is a named title and body for one channel,
-- with the notify choice it was saved with. A recurring thread holds its own copy of the title
-- and body, so editing or deleting the template it came from never changes it. {date} stays in
-- the stored text and is filled in on each run. next_at is NULL while it's paused.
CREATE TABLE IF NOT EXISTS thread_templates (
  id INTEGER PRIMARY KEY,
  workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  name TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL DEFAULT '',
  recipients TEXT,
  groups TEXT,
  notify_audience TEXT,
  created_by INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS thread_templates_name ON thread_templates(channel_id, name COLLATE NOCASE);

CREATE TABLE IF NOT EXISTS recurring_threads (
  id INTEGER PRIMARY KEY,
  workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  template_id INTEGER,
  author_id INTEGER NOT NULL,
  title TEXT NOT NULL,
  content TEXT NOT NULL DEFAULT '',
  recipients TEXT,
  groups TEXT,
  notify_audience TEXT,
  rule TEXT NOT NULL,
  timezone TEXT NOT NULL,
  -- The first run, which also anchors "every 2 weeks" and "every 3 months".
  starts_at INTEGER NOT NULL,
  next_at INTEGER,
  paused_reason TEXT,
  last_posted_at INTEGER,
  last_thread_id INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS recurring_threads_due ON recurring_threads(next_at) WHERE next_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS recurring_threads_channel ON recurring_threads(channel_id);
CREATE INDEX IF NOT EXISTS recurring_threads_author ON recurring_threads(workspace_id, author_id);
