-- WordPress.org plugins whose new support topics and reviews go to channels. wporg_plugins has one row
-- per plugin, however many workspaces follow it, because each is read once for all of them.
-- validators holds the ETag and Last-Modified of each feed; failing_since is when the current run of
-- failed checks began, NULL while they work.
CREATE TABLE IF NOT EXISTS wporg_plugins (
  slug TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  validators TEXT NOT NULL DEFAULT '{}',
  next_at INTEGER NOT NULL,
  checked_at INTEGER NOT NULL,
  failures INTEGER NOT NULL DEFAULT 0,
  failing_since INTEGER,
  error TEXT CHECK (error IN ('gone', 'unreachable'))
);
CREATE INDEX IF NOT EXISTS wporg_plugins_due ON wporg_plugins(next_at);

-- user_id is the integration user it posts as; created_by vouches for it. Only what WordPress.org dates
-- after topics_since or reviews_since is posted. NULL means the next check only marks where to start.
CREATE TABLE IF NOT EXISTS wporg_subscriptions (
  id INTEGER PRIMARY KEY,
  workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  slug TEXT NOT NULL,
  topics INTEGER NOT NULL,
  reviews INTEGER NOT NULL,
  topics_since INTEGER,
  reviews_since INTEGER,
  user_id INTEGER NOT NULL,
  created_by INTEGER,
  paused INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (channel_id, slug)
);
CREATE INDEX IF NOT EXISTS wporg_subscriptions_workspace ON wporg_subscriptions(workspace_id);
CREATE INDEX IF NOT EXISTS wporg_subscriptions_slug ON wporg_subscriptions(slug);

-- What each subscription has dealt with, written with its thread. thread_id is NULL for a topic that
-- was only counted in a burst.
CREATE TABLE IF NOT EXISTS wporg_posts (
  subscription_id INTEGER NOT NULL REFERENCES wporg_subscriptions(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  topic TEXT NOT NULL,
  thread_id INTEGER,
  published_at INTEGER NOT NULL,
  PRIMARY KEY (subscription_id, topic)
) WITHOUT ROWID;
