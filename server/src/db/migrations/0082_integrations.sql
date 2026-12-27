-- GitHub and Notion, connected per workspace by an admin. The token is sealed with HIDOKI_SECRET_KEY
-- (stored-secrets.ts) and never leaves the server; account is what the provider calls the token's
-- owner, shown to admins so they can tell which account is connected.
CREATE TABLE IF NOT EXISTS integration_connections (
  workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  provider TEXT NOT NULL CHECK (provider IN ('github', 'notion')),
  token_enc TEXT NOT NULL,
  account TEXT NOT NULL DEFAULT '',
  created_by INTEGER,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, provider)
);

-- An issue made from a thread. state is the last one GitHub reported; checked_at says when.
CREATE TABLE IF NOT EXISTS github_issue_links (
  id INTEGER PRIMARY KEY,
  workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  thread_id INTEGER NOT NULL,
  comment_id INTEGER,
  repo TEXT NOT NULL,
  number INTEGER NOT NULL,
  url TEXT NOT NULL,
  title TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('open', 'closed')),
  state_reason TEXT,
  checked_at INTEGER NOT NULL,
  created_by INTEGER,
  created_at INTEGER NOT NULL,
  UNIQUE (thread_id, repo, number)
);
CREATE INDEX IF NOT EXISTS github_issue_links_thread ON github_issue_links(thread_id);

-- Where "Save to Notion" writes for each channel: a page (the notes go under it) or a data source
-- (the notes become a row). title_property is the data source's title column.
CREATE TABLE IF NOT EXISTS channel_notion_destinations (
  channel_id INTEGER PRIMARY KEY,
  workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  kind TEXT NOT NULL CHECK (kind IN ('page', 'data_source')),
  target_id TEXT NOT NULL,
  title TEXT NOT NULL,
  title_property TEXT,
  set_by INTEGER,
  set_at INTEGER NOT NULL
);

-- The Notion pages saved from each thread, newest last.
CREATE TABLE IF NOT EXISTS thread_notion_pages (
  id INTEGER PRIMARY KEY,
  workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  thread_id INTEGER NOT NULL,
  page_id TEXT NOT NULL,
  url TEXT NOT NULL,
  saved_by INTEGER,
  saved_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS thread_notion_pages_thread ON thread_notion_pages(thread_id);

CREATE TRIGGER IF NOT EXISTS github_issue_links_thread_gone AFTER DELETE ON threads BEGIN
  DELETE FROM github_issue_links WHERE thread_id = OLD.id;
  DELETE FROM thread_notion_pages WHERE thread_id = OLD.id;
END;
CREATE TRIGGER IF NOT EXISTS channel_notion_destinations_channel_gone AFTER DELETE ON channels BEGIN
  DELETE FROM channel_notion_destinations WHERE channel_id = OLD.id;
END;
