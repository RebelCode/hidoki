-- Idempotency-Key results (API-SPEC 3.5), kept 24 hours. credential is 'c:<credentials.id>' for
-- stored credentials, or a digest of the token hash for sessions, which have no credentials row.
-- The row is written in the same transaction as the mutation; response follows once the handler returns.
CREATE TABLE IF NOT EXISTS idempotency_keys (
  credential TEXT NOT NULL,
  key TEXT NOT NULL,
  credential_id INTEGER REFERENCES credentials(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  operation_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  target TEXT,
  status TEXT NOT NULL CHECK (status IN ('committed', 'completed')),
  response TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (credential, key)
);
CREATE INDEX IF NOT EXISTS idempotency_keys_created ON idempotency_keys(created_at);
CREATE INDEX IF NOT EXISTS idempotency_keys_credential ON idempotency_keys(credential_id) WHERE credential_id IS NOT NULL;
