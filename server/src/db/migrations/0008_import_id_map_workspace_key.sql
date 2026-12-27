DROP TRIGGER import_id_map_workspaces_deleted;
DROP TRIGGER import_id_map_users_deleted;
DROP TRIGGER import_id_map_groups_deleted;
DROP TRIGGER import_id_map_channels_deleted;
DROP TRIGGER import_id_map_threads_deleted;
DROP TRIGGER import_id_map_comments_deleted;
DROP TRIGGER import_id_map_conversations_deleted;
DROP TRIGGER import_id_map_conversation_messages_deleted;

CREATE TABLE import_id_map_next (
  source TEXT NOT NULL,
  workspace_id INTEGER NOT NULL,
  kind TEXT NOT NULL,
  source_id INTEGER NOT NULL,
  local_id INTEGER NOT NULL,
  created INTEGER NOT NULL DEFAULT 0,
  exporter INTEGER,
  PRIMARY KEY (source, workspace_id, kind, source_id)
) WITHOUT ROWID;

INSERT OR IGNORE INTO import_id_map_next (source, workspace_id, kind, source_id, local_id, created, exporter)
SELECT * FROM (
  SELECT m.source, coalesce(m.workspace_id, CASE m.kind
      WHEN 'workspace' THEN m.local_id
      WHEN 'group' THEN (SELECT workspace_id FROM groups WHERE id = m.local_id)
      WHEN 'channel' THEN (SELECT workspace_id FROM channels WHERE id = m.local_id)
      WHEN 'thread' THEN (SELECT workspace_id FROM threads WHERE id = m.local_id)
      WHEN 'comment' THEN (SELECT workspace_id FROM comments WHERE id = m.local_id)
      WHEN 'conversation' THEN (SELECT workspace_id FROM conversations WHERE id = m.local_id)
      WHEN 'message' THEN (SELECT workspace_id FROM conversation_messages WHERE id = m.local_id)
    END) AS ws, m.kind, m.source_id, m.local_id, m.created, m.exporter
  FROM import_id_map m WHERE m.kind != 'user'
) WHERE ws IS NOT NULL;

INSERT OR IGNORE INTO import_id_map_next (source, workspace_id, kind, source_id, local_id, created, exporter)
SELECT m.source, w.local_id, m.kind, m.source_id, m.local_id, m.created, m.exporter
FROM import_id_map m JOIN import_id_map w ON w.source = m.source AND w.kind = 'workspace'
WHERE m.kind = 'user';

DROP TABLE import_id_map;
ALTER TABLE import_id_map_next RENAME TO import_id_map;
CREATE UNIQUE INDEX import_id_map_local ON import_id_map(source, workspace_id, kind, local_id);
CREATE INDEX import_id_map_kind_local ON import_id_map(kind, local_id);

CREATE TRIGGER import_id_map_workspaces_deleted AFTER DELETE ON workspaces
BEGIN DELETE FROM import_id_map WHERE workspace_id = OLD.id; END;

CREATE TRIGGER import_id_map_users_deleted AFTER DELETE ON users
BEGIN DELETE FROM import_id_map WHERE kind = 'user' AND local_id = OLD.id; END;

CREATE TRIGGER import_id_map_groups_deleted AFTER DELETE ON groups
BEGIN DELETE FROM import_id_map WHERE kind = 'group' AND local_id = OLD.id; END;

CREATE TRIGGER import_id_map_channels_deleted AFTER DELETE ON channels
BEGIN DELETE FROM import_id_map WHERE kind = 'channel' AND local_id = OLD.id; END;

CREATE TRIGGER import_id_map_threads_deleted AFTER DELETE ON threads
BEGIN DELETE FROM import_id_map WHERE kind = 'thread' AND local_id = OLD.id; END;

CREATE TRIGGER import_id_map_comments_deleted AFTER DELETE ON comments
BEGIN DELETE FROM import_id_map WHERE kind = 'comment' AND local_id = OLD.id; END;

CREATE TRIGGER import_id_map_conversations_deleted AFTER DELETE ON conversations
BEGIN DELETE FROM import_id_map WHERE kind = 'conversation' AND local_id = OLD.id; END;

CREATE TRIGGER import_id_map_conversation_messages_deleted AFTER DELETE ON conversation_messages
BEGIN DELETE FROM import_id_map WHERE kind = 'message' AND local_id = OLD.id; END;
