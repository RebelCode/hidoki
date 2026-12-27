ALTER TABLE import_id_map ADD COLUMN workspace_id INTEGER;
ALTER TABLE import_id_map ADD COLUMN exporter INTEGER;
CREATE INDEX import_id_map_kind_local ON import_id_map(kind, local_id);

CREATE TRIGGER import_id_map_workspaces_deleted AFTER DELETE ON workspaces
BEGIN DELETE FROM import_id_map WHERE kind = 'workspace' AND local_id = OLD.id; END;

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
