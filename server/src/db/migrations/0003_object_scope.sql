DROP INDEX comments_thread;
CREATE UNIQUE INDEX comments_thread ON comments(thread_id, obj_index);
DROP INDEX conversation_messages_conversation;
CREATE UNIQUE INDEX conversation_messages_conversation ON conversation_messages(conversation_id, obj_index);

CREATE TRIGGER threads_scope_insert BEFORE INSERT ON threads
WHEN NOT EXISTS (SELECT 1 FROM channels WHERE id = NEW.channel_id AND workspace_id = NEW.workspace_id)
BEGIN SELECT RAISE(ABORT, 'thread workspace_id must match its channel'); END;

CREATE TRIGGER threads_scope_update BEFORE UPDATE OF channel_id, workspace_id ON threads
WHEN NOT EXISTS (SELECT 1 FROM channels WHERE id = NEW.channel_id AND workspace_id = NEW.workspace_id)
BEGIN SELECT RAISE(ABORT, 'thread workspace_id must match its channel'); END;

CREATE TRIGGER comments_scope_insert BEFORE INSERT ON comments
WHEN NOT EXISTS (SELECT 1 FROM threads WHERE id = NEW.thread_id AND channel_id = NEW.channel_id AND workspace_id = NEW.workspace_id)
BEGIN SELECT RAISE(ABORT, 'comment channel_id and workspace_id must match its thread'); END;

CREATE TRIGGER comments_scope_update BEFORE UPDATE OF thread_id, channel_id, workspace_id ON comments
WHEN NOT EXISTS (SELECT 1 FROM threads WHERE id = NEW.thread_id AND channel_id = NEW.channel_id AND workspace_id = NEW.workspace_id)
BEGIN SELECT RAISE(ABORT, 'comment channel_id and workspace_id must match its thread'); END;

CREATE TRIGGER messages_scope_insert BEFORE INSERT ON conversation_messages
WHEN NOT EXISTS (SELECT 1 FROM conversations WHERE id = NEW.conversation_id AND workspace_id = NEW.workspace_id)
BEGIN SELECT RAISE(ABORT, 'message workspace_id must match its conversation'); END;

CREATE TRIGGER messages_scope_update BEFORE UPDATE OF conversation_id, workspace_id ON conversation_messages
WHEN NOT EXISTS (SELECT 1 FROM conversations WHERE id = NEW.conversation_id AND workspace_id = NEW.workspace_id)
BEGIN SELECT RAISE(ABORT, 'message workspace_id must match its conversation'); END;
