CREATE TABLE push_subscriptions_next (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  kind TEXT NOT NULL CHECK (kind IN ('webpush', 'relay')),
  endpoint TEXT NOT NULL,
  keys TEXT NOT NULL DEFAULT '{}',
  platform TEXT,
  created_at INTEGER NOT NULL,
  session_token_hash TEXT REFERENCES sessions(token_hash) ON DELETE CASCADE,
  api_token_id INTEGER REFERENCES api_tokens(id) ON DELETE CASCADE,
  UNIQUE (user_id, endpoint)
);
INSERT INTO push_subscriptions_next (id, user_id, kind, endpoint, keys, platform, created_at, session_token_hash, api_token_id)
  SELECT id, user_id, kind, endpoint, keys, platform, created_at, session_token_hash, api_token_id FROM push_subscriptions;
DROP TABLE push_subscriptions;
ALTER TABLE push_subscriptions_next RENAME TO push_subscriptions;
CREATE INDEX push_subscriptions_user ON push_subscriptions(user_id);
CREATE INDEX push_subscriptions_session ON push_subscriptions(session_token_hash);
CREATE INDEX push_subscriptions_api_token ON push_subscriptions(api_token_id);
CREATE INDEX push_subscriptions_endpoint ON push_subscriptions(endpoint);
