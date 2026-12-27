-- The persisted event log (API-SPEC 3.10). AUTOINCREMENT, so a pruned and refilled log never
-- hands out a seq a client already holds. Rows carry ids only, never content. Idempotent, because
-- the 0033 migration test rewinds schema_version and replays every later migration.
CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  workspace_id INTEGER,
  type TEXT NOT NULL,
  object_type TEXT,
  object_id INTEGER,
  object_version INTEGER,
  channel_id INTEGER,
  thread_id INTEGER,
  conversation_id INTEGER,
  audience TEXT NOT NULL,
  actor_user_id INTEGER,
  credential_id INTEGER,
  run_id INTEGER,
  payload TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS events_workspace_seq ON events(workspace_id, seq);
CREATE INDEX IF NOT EXISTS events_object ON events(object_type, object_id);
CREATE INDEX IF NOT EXISTS events_thread ON events(thread_id) WHERE thread_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS events_channel ON events(channel_id) WHERE channel_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS events_created ON events(created_at);
CREATE INDEX IF NOT EXISTS events_member_added ON events(object_id, seq) WHERE type = 'member.added';

-- Membership changes enter the log in the same transaction as the change, whichever code path
-- makes it. The removed member hears about it once; the remaining viewers hear about it too.
CREATE TRIGGER IF NOT EXISTS events_channel_member_added AFTER INSERT ON channel_members BEGIN
  INSERT INTO events (id, workspace_id, type, object_type, object_id, channel_id, audience, payload, created_at)
  SELECT 'evt_' || lower(hex(randomblob(12))), c.workspace_id, 'member.added', 'member', NEW.user_id, NEW.channel_id,
    json_object('channel', NEW.channel_id, 'users', json_array(NEW.user_id)),
    json_object('object', json_object('object', 'member', 'id', NEW.user_id), 'userId', NEW.user_id, 'channelId', NEW.channel_id),
    CAST(strftime('%s', 'now') AS INTEGER)
  FROM channels c WHERE c.id = NEW.channel_id;
END;

CREATE TRIGGER IF NOT EXISTS events_channel_member_removed AFTER DELETE ON channel_members BEGIN
  INSERT INTO events (id, workspace_id, type, object_type, object_id, channel_id, audience, payload, created_at)
  SELECT 'evt_' || lower(hex(randomblob(12))), c.workspace_id, 'member.removed', 'member', OLD.user_id, OLD.channel_id,
    json_object('channel', OLD.channel_id, 'users', json_array(OLD.user_id)),
    json_object('object', json_object('object', 'member', 'id', OLD.user_id), 'userId', OLD.user_id, 'channelId', OLD.channel_id),
    CAST(strftime('%s', 'now') AS INTEGER)
  FROM channels c WHERE c.id = OLD.channel_id;
END;

CREATE TRIGGER IF NOT EXISTS events_conversation_member_added AFTER INSERT ON conversation_users BEGIN
  INSERT INTO events (id, workspace_id, type, object_type, object_id, conversation_id, audience, payload, created_at)
  SELECT 'evt_' || lower(hex(randomblob(12))), c.workspace_id, 'member.added', 'member', NEW.user_id, NEW.conversation_id,
    json_object('conversation', NEW.conversation_id, 'users', json_array(NEW.user_id)),
    json_object('object', json_object('object', 'member', 'id', NEW.user_id), 'userId', NEW.user_id, 'conversationId', NEW.conversation_id),
    CAST(strftime('%s', 'now') AS INTEGER)
  FROM conversations c WHERE c.id = NEW.conversation_id;
END;

CREATE TRIGGER IF NOT EXISTS events_conversation_member_removed AFTER DELETE ON conversation_users BEGIN
  INSERT INTO events (id, workspace_id, type, object_type, object_id, conversation_id, audience, payload, created_at)
  SELECT 'evt_' || lower(hex(randomblob(12))), c.workspace_id, 'member.removed', 'member', OLD.user_id, OLD.conversation_id,
    json_object('conversation', OLD.conversation_id, 'users', json_array(OLD.user_id)),
    json_object('object', json_object('object', 'member', 'id', OLD.user_id), 'userId', OLD.user_id, 'conversationId', OLD.conversation_id),
    CAST(strftime('%s', 'now') AS INTEGER)
  FROM conversations c WHERE c.id = OLD.conversation_id;
END;

CREATE TRIGGER IF NOT EXISTS events_workspace_member_added AFTER INSERT ON workspace_users WHEN NEW.removed = 0 BEGIN
  INSERT INTO events (id, workspace_id, type, object_type, object_id, audience, payload, created_at)
  VALUES ('evt_' || lower(hex(randomblob(12))), NEW.workspace_id, 'member.added', 'member', NEW.user_id,
    json_object('workspace', NEW.workspace_id, 'users', json_array(NEW.user_id)),
    json_object('object', json_object('object', 'member', 'id', NEW.user_id), 'userId', NEW.user_id),
    CAST(strftime('%s', 'now') AS INTEGER));
END;

CREATE TRIGGER IF NOT EXISTS events_workspace_member_changed AFTER UPDATE OF removed ON workspace_users WHEN NEW.removed != OLD.removed BEGIN
  INSERT INTO events (id, workspace_id, type, object_type, object_id, audience, payload, created_at)
  VALUES ('evt_' || lower(hex(randomblob(12))), NEW.workspace_id, CASE NEW.removed WHEN 0 THEN 'member.added' ELSE 'member.removed' END,
    'member', NEW.user_id,
    json_object('workspace', NEW.workspace_id, 'users', json_array(NEW.user_id)),
    json_object('object', json_object('object', 'member', 'id', NEW.user_id), 'userId', NEW.user_id),
    CAST(strftime('%s', 'now') AS INTEGER));
END;

-- Deleting an object scrubs it from the log in the same transaction: earlier events keep their
-- ids and lose their payload. The object's own *.deleted event keeps its ids.
CREATE TRIGGER IF NOT EXISTS events_scrub_comment AFTER UPDATE OF deleted ON comments WHEN NEW.deleted = 1 AND OLD.deleted = 0 BEGIN
  UPDATE events SET payload = NULL WHERE object_type = 'comment' AND object_id = NEW.id AND type != 'comment.deleted';
END;
CREATE TRIGGER IF NOT EXISTS events_scrub_comment_row AFTER DELETE ON comments BEGIN
  UPDATE events SET payload = NULL WHERE object_type = 'comment' AND object_id = OLD.id AND type != 'comment.deleted';
END;
CREATE TRIGGER IF NOT EXISTS events_scrub_thread AFTER UPDATE OF deleted ON threads WHEN NEW.deleted = 1 AND OLD.deleted = 0 BEGIN
  UPDATE events SET payload = NULL WHERE thread_id = NEW.id AND type != 'thread.deleted';
END;
CREATE TRIGGER IF NOT EXISTS events_scrub_thread_row AFTER DELETE ON threads BEGIN
  UPDATE events SET payload = NULL WHERE thread_id = OLD.id AND type != 'thread.deleted';
END;
CREATE TRIGGER IF NOT EXISTS events_scrub_message AFTER UPDATE OF deleted ON conversation_messages WHEN NEW.deleted = 1 AND OLD.deleted = 0 BEGIN
  UPDATE events SET payload = NULL WHERE object_type = 'message' AND object_id = NEW.id AND type != 'message.deleted';
END;
CREATE TRIGGER IF NOT EXISTS events_scrub_message_row AFTER DELETE ON conversation_messages BEGIN
  UPDATE events SET payload = NULL WHERE object_type = 'message' AND object_id = OLD.id AND type != 'message.deleted';
END;
CREATE TRIGGER IF NOT EXISTS events_scrub_channel AFTER DELETE ON channels BEGIN
  UPDATE events SET payload = NULL WHERE channel_id = OLD.id AND type NOT IN ('channel.deleted', 'thread.deleted');
END;
CREATE TRIGGER IF NOT EXISTS events_scrub_conversation AFTER DELETE ON conversations BEGIN
  UPDATE events SET payload = NULL WHERE conversation_id = OLD.id AND type != 'conversation.deleted';
END;
CREATE TRIGGER IF NOT EXISTS events_drop_workspace AFTER DELETE ON workspaces BEGIN
  DELETE FROM events WHERE workspace_id = OLD.id;
END;
