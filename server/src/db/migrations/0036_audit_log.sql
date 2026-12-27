-- One row per mutation, written in the same transaction as the write (API-SPEC 3.12, audit log).
-- IF NOT EXISTS keeps a re-run harmless (tests rewind schema_version past it).
-- No foreign keys: a row outlives the user, credential or object it names, and holds ids only.
CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id INTEGER,
  at INTEGER NOT NULL,
  actor_user_id INTEGER,
  actor_kind TEXT NOT NULL,
  credential_id INTEGER,
  app_id INTEGER,
  grant_id INTEGER,
  run_id INTEGER,
  approval_id INTEGER,
  request_id TEXT NOT NULL,
  idempotency_key TEXT,
  ip TEXT,
  user_agent TEXT,
  operation_id TEXT NOT NULL,
  target_type TEXT,
  target_id INTEGER,
  status TEXT NOT NULL DEFAULT 'ok',
  changed_fields TEXT
);
CREATE INDEX IF NOT EXISTS audit_log_workspace ON audit_log(workspace_id, id);
CREATE INDEX IF NOT EXISTS audit_log_actor ON audit_log(workspace_id, actor_user_id, id);
CREATE INDEX IF NOT EXISTS audit_log_operation ON audit_log(workspace_id, operation_id, id);
CREATE INDEX IF NOT EXISTS audit_log_target ON audit_log(workspace_id, target_type, target_id, id);
CREATE INDEX IF NOT EXISTS audit_log_at ON audit_log(at);

-- Append-only: the retention prune deletes, nothing updates.
CREATE TRIGGER IF NOT EXISTS audit_log_append_only BEFORE UPDATE ON audit_log BEGIN
  SELECT RAISE(ABORT, 'audit_log is append-only');
END;
