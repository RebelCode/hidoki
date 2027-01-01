-- GitHub repositories whose webhook posts to a channel. user_id is the integration user it posts as;
-- created_by vouches for it. token_hash is of the token in the payload URL and secret is what GitHub
-- signs with, sealed. secret_holder is who was shown it, who can sign deliveries of their own, so it's
-- good only while they could post there too. repo_id comes with the first delivery, and from then on it's what has to match:
-- a repository keeps its id when it's renamed. repo_updated_at is GitHub's date for the repository in
-- the delivery repo was last taken from.
CREATE TABLE IF NOT EXISTS github_subscriptions (
  id INTEGER PRIMARY KEY,
  workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  repo TEXT NOT NULL,
  repo_id INTEGER,
  repo_updated_at INTEGER,
  events TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  secret TEXT NOT NULL,
  secret_holder INTEGER,
  user_id INTEGER NOT NULL,
  created_by INTEGER,
  paused INTEGER NOT NULL DEFAULT 0,
  last_delivery_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS github_subscriptions_workspace ON github_subscriptions(workspace_id);
CREATE INDEX IF NOT EXISTS github_subscriptions_channel ON github_subscriptions(channel_id);

-- The thread each pull request, issue ('#12'), release ('release:1') and failing build
-- ('build:<workflow id>:<branch>') has. For a build, thread_id is NULL while it passes, and last_run
-- is the newest run heard of.
CREATE TABLE IF NOT EXISTS github_items (
  subscription_id INTEGER NOT NULL REFERENCES github_subscriptions(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  item TEXT NOT NULL,
  thread_id INTEGER,
  last_run INTEGER,
  PRIMARY KEY (subscription_id, item)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS github_items_thread ON github_items(thread_id);

-- Deliveries dealt with, written with what they posted. digest is the SHA-256 of the body. Kept a year.
CREATE TABLE IF NOT EXISTS github_deliveries (
  subscription_id INTEGER NOT NULL REFERENCES github_subscriptions(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  delivery TEXT NOT NULL,
  digest TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  PRIMARY KEY (subscription_id, delivery),
  UNIQUE (subscription_id, digest)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS github_deliveries_received ON github_deliveries(received_at);

CREATE INDEX IF NOT EXISTS github_issue_links_number ON github_issue_links(workspace_id, number);

CREATE TRIGGER IF NOT EXISTS github_items_thread_gone AFTER DELETE ON threads BEGIN
  DELETE FROM github_items WHERE thread_id = OLD.id;
END;
