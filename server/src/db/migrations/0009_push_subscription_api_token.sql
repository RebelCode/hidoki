ALTER TABLE push_subscriptions ADD COLUMN api_token_id INTEGER REFERENCES api_tokens(id) ON DELETE CASCADE;
CREATE INDEX push_subscriptions_api_token ON push_subscriptions(api_token_id);
