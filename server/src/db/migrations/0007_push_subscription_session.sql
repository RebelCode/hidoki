ALTER TABLE push_subscriptions ADD COLUMN session_token_hash TEXT REFERENCES sessions(token_hash) ON DELETE CASCADE;
CREATE INDEX push_subscriptions_session ON push_subscriptions(session_token_hash);
