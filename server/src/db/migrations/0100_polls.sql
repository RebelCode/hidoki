-- Polls on threads, comments and messages. The post carries a { type: 'poll', pollId } part, and the
-- poll is created in the same write as the post. Anonymous polls still store user_id on each vote,
-- so a person can change their vote and can't vote twice, but the API never returns it.
CREATE TABLE IF NOT EXISTS polls (
  id INTEGER PRIMARY KEY,
  workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  target_type TEXT NOT NULL CHECK (target_type IN ('thread', 'comment', 'message')),
  target_id INTEGER NOT NULL,
  thread_id INTEGER,
  conversation_id INTEGER,
  creator INTEGER NOT NULL,
  question TEXT NOT NULL,
  multiple INTEGER NOT NULL DEFAULT 0,
  anonymous INTEGER NOT NULL DEFAULT 0,
  add_to_summary INTEGER NOT NULL DEFAULT 1,
  closes_at INTEGER,
  closed_at INTEGER,
  closed_by INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS polls_target ON polls(target_type, target_id);
CREATE INDEX IF NOT EXISTS polls_thread ON polls(thread_id) WHERE thread_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS polls_closing ON polls(closes_at) WHERE closed_at IS NULL AND closes_at IS NOT NULL;
CREATE TABLE IF NOT EXISTS poll_options (
  id INTEGER PRIMARY KEY,
  poll_id INTEGER NOT NULL REFERENCES polls(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  position INTEGER NOT NULL,
  label TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS poll_options_poll ON poll_options(poll_id, position);
CREATE TABLE IF NOT EXISTS poll_votes (
  poll_id INTEGER NOT NULL REFERENCES polls(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  option_id INTEGER NOT NULL REFERENCES poll_options(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  user_id INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (poll_id, option_id, user_id)
);
CREATE INDEX IF NOT EXISTS poll_votes_user ON poll_votes(user_id);
