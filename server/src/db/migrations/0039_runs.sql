-- Agent runs (API-SPEC 3.12, P9). One row per unit of agent work, created by dispatch. trigger_key
-- is derived from the triggering post, so a retried write or a replayed event never makes a second
-- run. Idempotent, because the migration tests rewind and replay it.
CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  trigger TEXT NOT NULL CHECK (trigger IN ('mention', 'dm', 'thread', 'approval')),
  trigger_key TEXT NOT NULL UNIQUE,
  triggered_by INTEGER,
  source_type TEXT,
  source_id INTEGER,
  thread_id INTEGER,
  channel_id INTEGER,
  conversation_id INTEGER,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'working', 'awaiting_input', 'completed', 'failed', 'cancelled', 'stale')),
  status_text TEXT NOT NULL DEFAULT '',
  plan TEXT,
  generation INTEGER NOT NULL DEFAULT 0,
  lease_until INTEGER,
  lease_expiries INTEGER NOT NULL DEFAULT 0,
  cancel_requested_at INTEGER,
  cancel_requested_by INTEGER,
  chain_depth INTEGER NOT NULL DEFAULT 0,
  parent_run_id INTEGER,
  created_at INTEGER NOT NULL,
  claimed_at INTEGER,
  finished_at INTEGER,
  updated_at INTEGER NOT NULL,
  usage TEXT
);
-- One active run per agent per thread and per conversation. A run that's been asked to stop no
-- longer counts, so the next mention can start a fresh one while the old one winds down.
CREATE UNIQUE INDEX IF NOT EXISTS runs_active_thread ON runs(agent_id, thread_id)
  WHERE thread_id IS NOT NULL AND status IN ('pending', 'working', 'awaiting_input') AND cancel_requested_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS runs_active_conversation ON runs(agent_id, conversation_id)
  WHERE conversation_id IS NOT NULL AND status IN ('pending', 'working', 'awaiting_input') AND cancel_requested_at IS NULL;
CREATE INDEX IF NOT EXISTS runs_agent ON runs(agent_id, id);
CREATE INDEX IF NOT EXISTS runs_thread ON runs(thread_id, created_at) WHERE thread_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS runs_conversation ON runs(conversation_id, created_at) WHERE conversation_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS runs_open ON runs(status, lease_until) WHERE status IN ('pending', 'working', 'awaiting_input');

-- Every trigger dispatch has looked at, keyed like runs.trigger_key: it started a run, joined an
-- active one as input, or was refused (with the note posted once). Processing a post twice is a no-op.
CREATE TABLE IF NOT EXISTS run_triggers (
  key TEXT PRIMARY KEY,
  outcome TEXT NOT NULL CHECK (outcome IN ('run', 'input', 'refused')),
  run_id INTEGER,
  reason TEXT,
  created_at INTEGER NOT NULL
);
