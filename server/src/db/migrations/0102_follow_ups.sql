-- Follow-ups: a person asks someone (or themselves) to do something about a thread's first post,
-- a comment or a message, with an optional due day. Hidoki tracks them itself, with plain rules:
-- no task app and no AI. due_on is a calendar day in the assignee's time zone; surfaced_on is the
-- last local day the due sweep brought it back, so the sweep runs once per follow-up (like
-- channel_members.auto_read_day). source 'suggestion' is kept for follow-ups a person created from
-- an AI suggestion: a person still asks for each one.
CREATE TABLE IF NOT EXISTS follow_ups (
  id INTEGER PRIMARY KEY,
  workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  target_type TEXT NOT NULL CHECK (target_type IN ('thread', 'comment', 'message')),
  target_id INTEGER NOT NULL,
  thread_id INTEGER,
  conversation_id INTEGER,
  assignee_id INTEGER NOT NULL,
  creator_id INTEGER NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  due_on TEXT,
  state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'done')),
  surfaced_on TEXT,
  source TEXT NOT NULL DEFAULT 'person' CHECK (source IN ('person', 'suggestion')),
  created_at INTEGER NOT NULL,
  completed_at INTEGER,
  completed_by INTEGER
);
CREATE INDEX IF NOT EXISTS follow_ups_assignee ON follow_ups(assignee_id, workspace_id, state, due_on);
CREATE INDEX IF NOT EXISTS follow_ups_creator ON follow_ups(creator_id, workspace_id, state);
CREATE INDEX IF NOT EXISTS follow_ups_target ON follow_ups(target_type, target_id);
CREATE INDEX IF NOT EXISTS follow_ups_thread ON follow_ups(thread_id) WHERE state = 'open';
CREATE INDEX IF NOT EXISTS follow_ups_due ON follow_ups(due_on) WHERE state = 'open' AND due_on IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS follow_ups_one_open ON follow_ups(target_type, target_id, assignee_id) WHERE state = 'open';
