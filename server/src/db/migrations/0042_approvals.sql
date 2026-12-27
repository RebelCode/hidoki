-- Approvals (API-SPEC 3.12, P12). A policy gates agents posting in one channel or conversation; an
-- approval holds the exact command a person decides on, and the server runs it once.
-- AUTOINCREMENT: an approval records the policy that gated it, and a policy deleted and made again
-- must not come back under the same id.
CREATE TABLE IF NOT EXISTS approval_policies (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  kind TEXT NOT NULL DEFAULT 'agent_post' CHECK (kind IN ('agent_post')),
  channel_id INTEGER REFERENCES channels(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  conversation_id INTEGER REFERENCES conversations(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  approvers TEXT NOT NULL DEFAULT '{"admins":true}',
  created_by INTEGER,
  created_at INTEGER NOT NULL,
  CHECK ((channel_id IS NULL) != (conversation_id IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS approval_policies_channel ON approval_policies(kind, channel_id) WHERE channel_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS approval_policies_conversation ON approval_policies(kind, conversation_id) WHERE conversation_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS approval_policies_workspace ON approval_policies(workspace_id);

-- command is the exact JSON decided on, immutable once written; command_hash is what the card showed.
CREATE TABLE IF NOT EXISTS approvals (
  id INTEGER PRIMARY KEY,
  workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  requested_by INTEGER NOT NULL,
  credential_id INTEGER,
  run_id INTEGER,
  run_generation INTEGER,
  delegation TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('gated', 'custom')),
  policy_id INTEGER,
  operation_id TEXT,
  api_version TEXT,
  title TEXT NOT NULL,
  body TEXT,
  command TEXT NOT NULL,
  command_hash TEXT NOT NULL,
  approvers TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'denied', 'expired', 'cancelled', 'executing', 'executed', 'failed')),
  decided_by INTEGER,
  decided_at INTEGER,
  decided_session TEXT,
  note TEXT,
  expires_at INTEGER NOT NULL,
  thread_id INTEGER,
  channel_id INTEGER,
  conversation_id INTEGER,
  result TEXT,
  executing_at INTEGER,
  finished_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS approvals_workspace ON approvals(workspace_id, id);
CREATE INDEX IF NOT EXISTS approvals_pending ON approvals(workspace_id, expires_at) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS approvals_thread ON approvals(thread_id) WHERE thread_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS approvals_conversation ON approvals(conversation_id) WHERE conversation_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS approvals_requester ON approvals(requested_by);
